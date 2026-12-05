import * as fs from 'fs';
import type { MediaFile, MediaGroup, PersonRecord, ScanSnapshot, ScanSnapshotDetail, AudioRecord } from '../shared/types';
import {
  getScanSnapshot, replaceCurrentData,
  getAllScanSnapshots, insertScanSnapshot, deleteScanSnapshots, setActiveSnapshot,
  getPersonRecordsBySnapshotIds, insertImportedPersonRecords, getAllPersonRecords,
  updateSnapshotPayload, setSnapshotMergeInfo, getAllFiles,
  getAudioRecordsByPaths, upsertAudioRecord, linkAudioRecordsToSnapshot,
} from './db';
import { computeGroupsForFiles, contentSimilarityScore } from './grouping';

class UnionFind {
  parent: number[];
  constructor(n: number) { this.parent = Array.from({ length: n }, (_, i) => i); }
  find(x: number): number {
    if (this.parent[x] !== x) this.parent[x] = this.find(this.parent[x]);
    return this.parent[x];
  }
  union(a: number, b: number): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

interface PersonSource {
  group: MediaGroup;
  embedding: number[];
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function averageEmbedding(vectors: number[][]): number[] {
  const valid = vectors.filter(v => v.length);
  if (!valid.length) return [];
  const len = valid[0].length;
  const out = new Array(len).fill(0);
  for (const v of valid) for (let i = 0; i < len; i++) out[i] += v[i];
  return out.map(x => x / valid.length);
}

/** 多条扫描记录里同一个人可能拆成多个组：共享成员或身份向量相近都合并 */
function unionPersonGroups(sources: PersonSource[]): MediaGroup[] {
  if (!sources.length) return [];
  const uf = new UnionFind(sources.length);
  const owner = new Map<number, number>();
  sources.forEach((s, i) => {
    for (const id of s.group.members) {
      if (owner.has(id)) uf.union(i, owner.get(id)!);
      else owner.set(id, i);
    }
  });
  // 不同文件夹里的同一个人不会共享文件，用身份向量再合并一次
  for (let i = 0; i < sources.length; i++) {
    for (let j = i + 1; j < sources.length; j++) {
      if (cosineSimilarity(sources[i].embedding, sources[j].embedding) >= 0.35) uf.union(i, j);
    }
  }
  const buckets = new Map<number, MediaGroup[]>();
  sources.forEach((s, i) => {
    const root = uf.find(i);
    if (!buckets.has(root)) buckets.set(root, []);
    buckets.get(root)!.push(s.group);
  });
  return Array.from(buckets.values()).map((bucket, idx) => {
    const members = Array.from(new Set(bucket.flatMap(g => g.members)));
    const score = Math.round(bucket.reduce((s, g) => s + g.score, 0) / bucket.length);
    return {
      id: 0,
      kind: 'person' as const,
      label: `人物 ${idx + 1}`,
      score,
      members,
      representativeId: members[0],
      createdAt: Date.now(),
    };
  });
}

function unionPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const p of paths || []) {
    if (!p) continue;
    const key = p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(p);
  }
  return result;
}

interface MergedSnapshotData {
  files: MediaFile[];
  groups: MediaGroup[];
  personGroups: MediaGroup[];
  personRecords: PersonRecord[];
  roots: string[];
  note: string;
  ignoredRoots: string[];
  names: string[];
}

/**
 * 纯数据版合并：按路径去重、重算相似分组、合并人物分组与人物数据库记录。
 * 不读写当前文件/分组表，供永久合并和“重新扫描后同步合并记录”共用。
 */
export function buildMergedSnapshotDataFromDetails(
  snaps: ScanSnapshotDetail[],
  personDbBySnapshot: Map<number, PersonRecord[]> = new Map(),
  keepOriginals = false,
): MergedSnapshotData {
  if (!snaps.length) {
    return { files: [], groups: [], personGroups: [], personRecords: [], roots: [], note: '', ignoredRoots: [], names: [] };
  }

  // 同一个路径在多份记录里出现时，以创建时间最新的版本为准
  const ordered = [...snaps].sort((a, b) => a.createdAt - b.createdAt);
  const byPath = new Map<string, MediaFile>();
  for (const snap of ordered) {
    for (const f of snap.files) byPath.set(f.path, f);
  }
  const files = Array.from(byPath.values()).map((f, i) => ({ ...f, id: i + 1 }));
  const newIdByPath = new Map(files.map(f => [f.path, f.id]));

  // 基于合并后的全量文件重算内容分组，不碰当前数据库
  const contentGroups = computeGroupsForFiles(files, { phashThreshold: 10, minGroupSize: 2 });

  const personSources: PersonSource[] = [];
  const personRecords: PersonRecord[] = [];
  for (const snap of snaps) {
    const remap = new Map<number, number>();
    for (const f of snap.files) {
      const nid = newIdByPath.get(f.path);
      if (nid) remap.set(f.id, nid);
    }
    // 以 person_records 表为准，缺数据时回退到快照 payload
    const dbForSnap = personDbBySnapshot.get(snap.id) ?? [];
    const sourcePersons = dbForSnap.length ? dbForSnap : snap.personRecords;
    const embedByOldId = new Map<number, number[]>();
    for (const p of sourcePersons) {
      if (!embedByOldId.has(p.fileId) || p.detectType === 'face') embedByOldId.set(p.fileId, p.embedding);
    }
    for (const g of snap.personGroups) {
      const members = Array.from(new Set(
        g.members.map(id => remap.get(id)).filter((x): x is number => !!x),
      ));
      if (members.length < 2) continue;
      const vectors = g.members
        .map(id => embedByOldId.get(id))
        .filter((v): v is number[] => !!v);
      personSources.push({
        group: {
          id: 0, kind: 'person', label: g.label, score: g.score,
          members,
          representativeId: remap.get(g.representativeId) ?? members[0],
          createdAt: Date.now(),
        },
        embedding: averageEmbedding(vectors),
      });
    }
    for (const p of sourcePersons) {
      const fileId = remap.get(p.fileId);
      if (!fileId) continue;
      personRecords.push({ ...p, id: 0, fileId, snapshotId: 0 });
    }
  }
  const mergedPersons = unionPersonGroups(personSources);
  personRecords.forEach((p, i) => { p.id = i + 1; });

  const groups = [...contentGroups.filter(g => g.kind !== 'person'), ...mergedPersons];
  groups.forEach((g, i) => { g.id = i + 1; });

  const oldNotes = snaps.map(s => s.note).filter(Boolean);
  return {
    files,
    groups,
    personGroups: mergedPersons,
    personRecords,
    roots: unionPaths(snaps.flatMap(s => s.roots)),
    note: `${keepOriginals ? '合并结果（原记录保留）自' : '合并自'}：${snaps.map(s => s.name).join('、')}${oldNotes.length ? `\n原备注：${oldNotes.join('；')}` : ''}`,
    ignoredRoots: unionPaths(snaps.flatMap(s => s.ignoredRoots)),
    names: snaps.map(s => s.name),
  };
}

/** 按记录 ID 合并：读取快照明细与绑定的人物数据库后交给纯数据版 */
function buildMergedSnapshotData(ids: number[], keepOriginals = false): MergedSnapshotData {
  const snaps = ids
    .map(id => getScanSnapshot(id))
    .filter((s): s is NonNullable<ReturnType<typeof getScanSnapshot>> => !!s);
  const dbPersons = getPersonRecordsBySnapshotIds(snaps.map(s => s.id));
  const bySnapshot = new Map<number, PersonRecord[]>();
  for (const s of snaps) bySnapshot.set(s.id, dbPersons.filter(p => (p.snapshotId ?? 0) === s.id));
  return buildMergedSnapshotDataFromDetails(snaps, bySnapshot, keepOriginals);
}

/** 合并多条扫描记录用于临时查看，不删除原记录 */
export function mergeScanSnapshots(ids: number[], mode: 'groups' | 'person'): { files: MediaFile[]; groups: MediaGroup[]; roots: string[] } {
  const data = buildMergedSnapshotData(ids);
  replaceCurrentData(data.files, data.groups, data.personRecords);
  return {
    files: data.files,
    groups: mode === 'person' ? data.personGroups : data.groups.filter(g => g.kind !== 'person'),
    roots: data.roots,
  };
}

export interface MergeScanSnapshotsResult {
  snapshot: ScanSnapshot;
  snapshots: ScanSnapshot[];
  /** 本次保留下来的原记录数量（删除式合并为 0） */
  keptOriginals: number;
}

function defaultMergedName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `合并记录_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/**
 * 合并多条扫描记录并保存为一条新记录，同时把当前数据库更新为合并结果。
 * keepOriginals=false：删除原记录（原行为）。
 * keepOriginals=true：保留原记录，仅新增一条合并结果记录，可在下拉框中再次载入。
 */
export function mergeScanSnapshotsPersistent(
  ids: number[], name?: string, keepOriginals = false,
): MergeScanSnapshotsResult {
  if (ids.length < 2) throw new Error('请至少选择两条扫描记录进行合并');
  // replaceCurrentData 会清空 person_records，先留存所有快照的人物缓存，稍后按快照 ID 写回
  const allPersons = getAllPersonRecords();
  const data = buildMergedSnapshotData(ids, keepOriginals);
  const finalName = String(name || '').trim() || defaultMergedName();
  const snap = insertScanSnapshot(
    finalName,
    data.roots[0] || '',
    data.files,
    data.groups.filter(g => g.kind !== 'person'),
    data.personGroups,
    data.personRecords,
    data.roots,
    data.note,
    data.ignoredRoots,
    Date.now(),
  );

  // 标记合并结果及其来源；重新扫描某条路径时据此找到需要同步的合并记录
  setSnapshotMergeInfo(snap.id, ids);
  // 当前数据库同步为合并结果，人物记录绑定到新快照 ID
  replaceCurrentData(data.files, data.groups, []);
  insertImportedPersonRecords(snap.id, data.personRecords.map(p => ({ ...p, snapshotId: snap.id })));
  // 其它快照（以及保留模式下的原快照）的人物缓存一并补回，
  // 避免下次对这些记录重新做人物分析时无法复用。删除式合并则跳过即将删除的原记录。
  const removedIds = keepOriginals ? [] : ids;
  const affectedIds = Array.from(new Set(allPersons.map(p => p.snapshotId ?? 0).filter(Boolean)))
    .filter(id => id !== snap.id && !removedIds.includes(id));
  for (const id of affectedIds) {
    const records = allPersons.filter(p => (p.snapshotId ?? 0) === id);
    if (records.length) insertImportedPersonRecords(id, records);
  }
  if (!keepOriginals) deleteScanSnapshots(ids);
  setActiveSnapshot(snap.id);

  return {
    snapshot: { ...snap, isMerged: true, sourceSnapshotIds: ids },
    snapshots: getAllScanSnapshots(),
    keptOriginals: keepOriginals ? ids.length : 0,
  };
}

export interface SyncMergedResult {
  /** 被更新的合并记录数量 */
  updated: number;
  /** 合并记录中发生变化的路径文件数量（按记录累计） */
  filesChanged: number;
}

/**
 * 重新扫描某些路径后，把这些路径下当前数据库的结果同步到所有包含它们的合并记录。
 * - 只替换被扫描路径下的文件，其它路径的文件、分组、人物数据原样保留；
 * - 文件 ID 重新编号后重算内容分组，人物记录按路径映射并同步最新结果；
 * - 合并记录的名称、创建时间、根路径与来源标记不变。
 */
export function syncMergedSnapshotsForRoots(roots: string[], skipSnapshotId = 0): SyncMergedResult {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const rootKeys = roots.map(norm).filter(Boolean);
  const empty: SyncMergedResult = { updated: 0, filesChanged: 0 };
  if (!rootKeys.length) return empty;

  const covers = (filePath: string): boolean => {
    const n = norm(filePath);
    return rootKeys.some(r => n === r || n.startsWith(`${r}/`));
  };
  const targets = getAllScanSnapshots().filter(s => {
    if (s.id === skipSnapshotId || !s.isMerged) return false;
    const rootsOfSnap = s.roots.length ? s.roots : (s.root ? [s.root] : []);
    return rootsOfSnap.some(r => rootKeys.includes(norm(r)));
  });
  if (!targets.length) return empty;

  const currentFiles = getAllFiles();
  // 增量扫描不会自动删除数据库里已消失的文件；以磁盘现状为准，避免把失效路径同步进合并记录
  const replacedFiles = currentFiles.filter(f => covers(f.path) && fs.existsSync(f.path));
  const fileById = new Map(currentFiles.map(f => [f.id, f]));
  const personsByPath = new Map<string, PersonRecord[]>();
  for (const p of getAllPersonRecords()) {
    const f = fileById.get(p.fileId);
    if (!f) continue;
    const key = norm(f.path);
    const list = personsByPath.get(key) ?? [];
    list.push(p);
    personsByPath.set(key, list);
  }

  let updated = 0, filesChanged = 0;
  for (const summary of targets) {
    const snap = getScanSnapshot(summary.id);
    if (!snap) continue;
    const oldByPath = new Map(snap.files.map(f => [norm(f.path), f]));
    const oldById = new Map(snap.files.map(f => [f.id, f]));

    // 同一路径去重：被重扫路径以当前数据库为准，其它路径沿用合并记录里的版本
    const mergedByPath = new Map<string, MediaFile>();
    for (const f of snap.files) if (!covers(f.path)) mergedByPath.set(norm(f.path), f);
    for (const f of replacedFiles) mergedByPath.set(norm(f.path), f);
    const files = Array.from(mergedByPath.values()).map((f, i) => ({ ...f, id: i + 1 }));
    const newIdByPath = new Map(files.map(f => [norm(f.path), f.id]));

    // 人物记录：保留其它路径，替换被重扫路径的最新人物分析结果
    const personRecords: PersonRecord[] = [];
    for (const p of snap.personRecords) {
      const oldFile = oldById.get(p.fileId);
      if (!oldFile || covers(oldFile.path)) continue;
      const nid = newIdByPath.get(norm(oldFile.path));
      if (nid) personRecords.push({ ...p, id: 0, fileId: nid, snapshotId: snap.id });
    }
    for (const f of replacedFiles) {
      const nid = newIdByPath.get(norm(f.path));
      if (!nid) continue;
      for (const p of personsByPath.get(norm(f.path)) ?? []) {
        personRecords.push({ ...p, id: 0, fileId: nid, snapshotId: snap.id });
      }
    }
    personRecords.forEach((p, i) => { p.id = i + 1; });

    // 借助纯数据版合并逻辑重算分组与人物聚类，不触碰当前数据库
    const pseudo: ScanSnapshotDetail = { ...snap, files, groups: [], personGroups: [], personRecords };
    const data = buildMergedSnapshotDataFromDetails(
      [pseudo], new Map([[snap.id, personRecords]]), true,
    );

    const stamp = new Date().toLocaleString('zh-CN');
    const baseNote = snap.note.split('\n[已同步重新扫描]')[0];
    const note = `${baseNote}\n[已同步重新扫描] ${stamp}：${roots.join('、')}`;
    updateSnapshotPayload(snap.id, {
      files: data.files,
      groups: data.groups.filter(g => g.kind !== 'person'),
      personGroups: data.personGroups,
      personRecords: data.personRecords,
      roots: snap.roots,
      note,
      ignoredRoots: snap.ignoredRoots,
    });
    insertImportedPersonRecords(snap.id, data.personRecords.map(p => ({ ...p, snapshotId: snap.id })));

    for (const f of replacedFiles) {
      const old = oldByPath.get(norm(f.path));
      if (!old || JSON.stringify({ ...old, id: 0 }) !== JSON.stringify({ ...f, id: 0 })) filesChanged++;
    }
    for (const f of snap.files) {
      if (covers(f.path) && !mergedByPath.has(norm(f.path))) filesChanged++;
    }
    updated++;
  }

  return { updated, filesChanged };
}

export interface CrossSimilarResult {
  files: MediaFile[];
  groups: MediaGroup[];
  /** 文件 ID → 来源扫描记录名称列表，用于在缩略图上标注来自哪条记录 */
  sourceByFile: Record<number, string[]>;
  /** 参与查找的扫描记录的主文件夹并集，用于识别相似组是否跨路径 */
  roots: string[];
}

/**
 * 多记录相似查找：
 * 勾选多条扫描记录后，把各记录的文件按路径合并，重新计算相似度。
 * 所有相似文件都按并查集归入相同的相似分组，既包括跨记录相似，也包括同一记录内部的相似组。
 * sourceByFile 仍保留每个文件来自哪条记录，用于界面标注来源。
 */
export function findCrossRecordSimilarGroups(ids: number[], threshold: number): CrossSimilarResult {
  const snaps = ids
    .map(id => getScanSnapshot(id))
    .filter((s): s is NonNullable<ReturnType<typeof getScanSnapshot>> => !!s);
  const empty: CrossSimilarResult = { files: [], groups: [], sourceByFile: {}, roots: [] };
  if (snaps.length < 2) return empty;

  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  // 按路径合并，记录每个文件来自哪几条扫描记录
  const byPath = new Map<string, { file: MediaFile; records: Set<string> }>();
  for (const snap of snaps) {
    for (const f of snap.files) {
      const key = norm(f.path);
      const existing = byPath.get(key);
      if (existing) {
        existing.records.add(snap.name);
        // 若较新的快照带有更完整的特征，保留特征更全的一份
        if ((f.frameHashes?.length ?? 0) > (existing.file.frameHashes?.length ?? 0)) {
          existing.file = f;
        }
      } else {
        byPath.set(key, { file: f, records: new Set([snap.name]) });
      }
    }
  }

  const entries = Array.from(byPath.values());
  const files: MediaFile[] = entries.map((e, i) => ({ ...e.file, id: i + 1 }));
  const sourceByFile: Record<number, string[]> = {};
  entries.forEach((e, i) => { sourceByFile[i + 1] = Array.from(e.records); });

  const uf = new UnionFind(files.length);
  const sim = (a: MediaFile, b: MediaFile) => contentSimilarityScore(a, b, threshold);
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      if (sim(files[i], files[j]) > 0) uf.union(i, j);
    }
  }

  const buckets = new Map<number, number[]>();
  files.forEach((_f, i) => {
    const root = uf.find(i);
    if (!buckets.has(root)) buckets.set(root, []);
    buckets.get(root)!.push(i);
  });

  // sourceByFile 以文件 ID（1-based）为键，这里按 0-based 数组下标对齐一份，避免下标混用
  const recordsByIndex = files.map((_f, idx) => sourceByFile[idx + 1] ?? []);
  const groups: MediaGroup[] = [];
  for (const indices of buckets.values()) {
    if (indices.length < 2) continue;
    // 不做来源过滤：同一记录内部的相似组和跨记录相似组都展示，统一放进相似分组。
    const rep = indices[0];
    const others = indices.slice(1);
    const avgScore = others.length
      ? Math.round(others.reduce((sum, k) => sum + sim(files[rep], files[k]), 0) / others.length)
      : 100;
    const allNames = Array.from(new Set(indices.flatMap(idx => recordsByIndex[idx])));
    const exact = !!files[rep].sha256 && indices.every(k => files[k].sha256 === files[rep].sha256);
    groups.push({
      id: groups.length + 1,
      kind: exact ? 'exact' : 'visual',
      label: `相似内容 · ${allNames.join(' / ')}`,
      score: avgScore,
      members: indices.map(k => files[k].id),
      representativeId: files[rep].id,
      createdAt: Date.now(),
    });
  }

  replaceCurrentData(files, groups, []);
  const roots = unionPaths(snaps.flatMap(s => s.roots.length ? s.roots : (s.root ? [s.root] : [])));
  return { files, groups, sourceByFile, roots };
}

const SCAN_RECORDS_BACKUP_FORMAT = 'media-dedup-scan-records';
const SCAN_RECORDS_BACKUP_VERSION = 1;

export interface ScanRecordsBackupEntry {
  /** 扫描快照本体，payload 里含文件、相似分组、人物分组及人物记录 */
  snapshot: ScanSnapshotDetail;
  /** person_records 表中的实际记录，保证导入后人物分组与聚类 ID 不丢 */
  personDbRecords: PersonRecord[];
  /** 音频库按路径导出；导入后仍按路径关联，不复制进快照 */
  audioDbRecords?: AudioRecord[];
}

export interface ScanRecordsBackup {
  format: typeof SCAN_RECORDS_BACKUP_FORMAT;
  version: number;
  exportedAt: number;
  appVersion?: string;
  snapshots: ScanRecordsBackupEntry[];
}

export interface ImportScanRecordsResult {
  imported: number;
  skipped: number;
  snapshots: ScanSnapshot[];
}

function snapshotKey(s: Pick<ScanSnapshot, 'name' | 'createdAt' | 'roots'>): string {
  return `${s.name}|${s.createdAt}|${(s.roots || []).slice().sort().join('|')}`;
}

/** 导出选中扫描记录，连同绑定的人物数据库记录一起打包 */
export function buildScanRecordsBackup(ids: number[]): ScanRecordsBackup {
  const snapshots = ids
    .map(id => getScanSnapshot(id))
    .filter((s): s is ScanSnapshotDetail => !!s);
  const personRecords = getPersonRecordsBySnapshotIds(snapshots.map(s => s.id));
  return {
    format: SCAN_RECORDS_BACKUP_FORMAT,
    version: SCAN_RECORDS_BACKUP_VERSION,
    exportedAt: Date.now(),
    snapshots: snapshots.map(snapshot => ({
      snapshot,
      personDbRecords: personRecords.filter(r => (r.snapshotId ?? 0) === snapshot.id),
      audioDbRecords: getAudioRecordsByPaths(snapshot.files.map(f => f.path)),
    })),
  };
}

/** 从备份文件恢复扫描记录与人物数据库记录；同名称+时间+路径的记录自动跳过 */
export function restoreScanRecordsBackup(raw: unknown): ImportScanRecordsResult {
  const backup = raw as Partial<ScanRecordsBackup> | null;
  if (!backup || backup.format !== SCAN_RECORDS_BACKUP_FORMAT || !Array.isArray(backup.snapshots)) {
    throw new Error('文件格式不正确，不是 MediaDedup 扫描记录备份');
  }
  if ((backup.version ?? 1) > SCAN_RECORDS_BACKUP_VERSION) {
    throw new Error(`备份版本 ${backup.version} 高于当前支持的版本 ${SCAN_RECORDS_BACKUP_VERSION}`);
  }

  const existing = new Set(getAllScanSnapshots().map(snapshotKey));
  let imported = 0;
  let skipped = 0;

  for (const entry of backup.snapshots as ScanRecordsBackupEntry[]) {
    const d = entry?.snapshot;
    if (!d || !Array.isArray(d.files) || typeof d.name !== 'string') { skipped++; continue; }
    const roots = Array.isArray(d.roots) && d.roots.length
      ? d.roots
      : (d.root ? [d.root] : []);
    const key = snapshotKey({ name: d.name, createdAt: d.createdAt ?? Date.now(), roots });
    if (existing.has(key)) { skipped++; continue; }

    const personDb = Array.isArray(entry.personDbRecords) ? entry.personDbRecords : [];
    const personRecords = personDb.length ? personDb : (d.personRecords ?? []);
    const snap = insertScanSnapshot(
      d.name,
      d.root || roots[0] || '',
      d.files,
      Array.isArray(d.groups) ? d.groups : [],
      Array.isArray(d.personGroups) ? d.personGroups : [],
      personRecords,
      roots,
      d.note ?? '',
      Array.isArray(d.ignoredRoots) ? d.ignoredRoots : [],
      d.createdAt || Date.now(),
    );
    if (personDb.length) insertImportedPersonRecords(snap.id, personDb);
    const audioDb = Array.isArray(entry.audioDbRecords) ? entry.audioDbRecords : [];
    for (const rec of audioDb) {
      if (rec?.path && Array.isArray(rec.fingerprints)) upsertAudioRecord(rec);
    }
    linkAudioRecordsToSnapshot(snap.id, d.files.map(f => f.path));

    existing.add(key);
    imported++;
  }

  return { imported, skipped, snapshots: getAllScanSnapshots() };
}
