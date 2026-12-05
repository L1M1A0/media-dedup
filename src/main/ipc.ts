import { ipcMain, IpcMainInvokeEvent, dialog, app } from 'electron';
import {
  initDb, getAllFiles, getAllGroups, getAllMoveRecords, saveGroups,
  getScanStats, getAllFrameRecords, getAllPersonRecords, clearScanData,
  insertScanSnapshot, getAllScanSnapshots, getScanSnapshot, inspectSnapshotPaths, remapSnapshotPaths, ignoreSnapshotRoot,
  deleteScanSnapshot, deleteScanSnapshots, renameScanSnapshot,
  setActiveSnapshot, getActiveSnapshot, updateScanSnapshot,
  updateSnapshotPersonData, replaceCurrentData,
  getPersonRecordsForSnapshot, insertImportedPersonRecords,
  findAudioRecordByPath, upsertAudioRecord, getAudioRecordsByPaths,
  getAudioRecordsForSnapshot, getAudioRecordSummaries, saveAudioGroups, getAllAudioGroups,
  linkAudioRecordsToSnapshot, audioPathKey,
  getAudioAnalysisProgress, saveAudioAnalysisProgress, clearAudioAnalysisProgress,
  findExistingByContent, removeStaleFileRecords, relocateFileByContent, findFileByPath,
} from './db';
import {
  mergeScanSnapshots, mergeScanSnapshotsPersistent, findCrossRecordSimilarGroups,
  buildScanRecordsBackup, restoreScanRecordsBackup, syncMergedSnapshotsForRoots,
} from './snapshot';
import { scanDirectories, requestCancel, isCancelled } from './scanner';
import { sha256File } from './fingerprint';
import { computeGroups, refreshGroups } from './grouping';
import { clusterFaces, isFaceModelAvailable } from './face';
import { analyzePersons, clusterPersons, requestPersonCancel, isPersonCancelled } from './person';
import {
  AUDIO_SIGNATURE, probeAudioStream, computeAudioFingerprint, computeAudioGroups,
  requestAudioCancel, resetAudioCancel, isAudioCancelled, cancelActiveAudioProcess,
} from './audio';
import { personModelDir } from './onnxUtil';
import * as path from 'path';
import * as fs from 'fs';
import { randomBytes, pbkdf2Sync, createCipheriv, createDecipheriv } from 'crypto';
import { buildOrganizePlan, executeOrganizePlan, undoBatch } from './fileOps';
import {
  openFile, openFileWith, revealFile, pickPlayer, deleteFiles, getDeleteHistory,
} from './fileActions';
import { DEFAULT_SCAN_OPTIONS, DEFAULT_PERSON_OPTIONS } from '../shared/types';
import type { ScanOptions, ScanProgress, MediaFile, MediaGroup, OrganizeOptions, PersonAnalyzeOptions } from '../shared/types';
import {
  hasPassword, isUnlocked, setPassword, verifyPassword, changePassword, lockApp,
} from './auth';

/** 快照命名：文件名_日期_时间，同秒内多次扫描自动加序号避免重名 */
function makeSnapshotName(root: string, excludeId = 0): string {
  const rawBase = path.basename(root.replace(/[\\/]+$/, '')) || '扫描';
  const base = rawBase.replace(/[\\/:*?"<>|]/g, '_');
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stem = `${base}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const used = new Set(getAllScanSnapshots().filter(s => s.id !== excludeId).map(s => s.name));
  let name = stem, i = 2;
  while (used.has(name)) name = `${stem}_${i++}`;
  return name;
}

/** 同一目录的不同写法（斜杠/盘符大小写）归一，便于识别重复扫描 */
function normalizeRoot(root: string): string {
  return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 判断文件是否位于本次重扫的主路径下（只看主文件夹，不靠文件名） */
function isUnderRoots(filePath: string, roots: string[]): boolean {
  const n = normalizeRoot(filePath);
  return roots.some(r => {
    const rn = normalizeRoot(r);
    return n === rn || n.startsWith(`${rn}/`);
  });
}

/**
 * 删除失效记录前的“移动排查”：先查当前库/帧缓存/历史快照里的同内容路径，
 * 再在所有已知主路径下按文件名定位候选并用 SHA-256 复核，排除文件只是换了位置。
 */
async function findMovedCandidate(
  file: MediaFile,
  knownRoots: string[],
  excludePaths: Set<string>,
): Promise<{ path: string; name: string } | null> {
  const byContent = findExistingByContent(file.sha256, excludePaths);
  if (byContent) return { path: byContent.path, name: byContent.name };
  const lowerName = (file.name || path.basename(file.path)).toLowerCase();
  let visited = 0;
  for (const root of knownRoots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    const stack = [root];
    while (stack.length && visited < 200000) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        visited++;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.')) stack.push(path.join(dir, entry.name));
          continue;
        }
        if (entry.name.toLowerCase() !== lowerName) continue;
        const candidate = path.join(dir, entry.name).replace(/\\/g, '/');
        if (excludePaths.has(normalizeRoot(candidate))) continue;
        try {
          if (await sha256File(candidate) === file.sha256) {
            return { path: candidate, name: entry.name };
          }
        } catch { /* 候选不可读则继续找 */ }
      }
    }
  }
  return null;
}

const BACKUP_MAGIC = Buffer.from('MDDB', 'ascii');
const BACKUP_VERSION = 1;
const BACKUP_SALT_LEN = 16;
const BACKUP_IV_LEN = 12;
const BACKUP_TAG_LEN = 16;
const BACKUP_PBKDF2_ROUNDS = 120000;

function deriveBackupKey(password: string, salt: Buffer): Buffer {
  return pbkdf2Sync(password, salt, BACKUP_PBKDF2_ROUNDS, 32, 'sha256');
}

/** 加密备份：MDDB + 版本 + salt + iv + authTag + 密文，密码不写入文件 */
export function encryptBackup(plainText: string, password: string): Buffer {
  const salt = randomBytes(BACKUP_SALT_LEN);
  const iv = randomBytes(BACKUP_IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', deriveBackupKey(password, salt), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([
    BACKUP_MAGIC,
    Buffer.from([BACKUP_VERSION]),
    salt, iv, tag, encrypted,
  ]);
}

export function isEncryptedBackup(file: Buffer): boolean {
  return file.length >= 5 + BACKUP_SALT_LEN + BACKUP_IV_LEN + BACKUP_TAG_LEN
    && file.subarray(0, 4).equals(BACKUP_MAGIC);
}

export function decryptBackup(file: Buffer, password: string): string {
  if (!isEncryptedBackup(file)) throw new Error('不是加密备份文件');
  const version = file[4];
  if (version !== BACKUP_VERSION) throw new Error(`不支持的加密备份版本：${version}`);
  let offset = 5;
  const salt = file.subarray(offset, offset + BACKUP_SALT_LEN); offset += BACKUP_SALT_LEN;
  const iv = file.subarray(offset, offset + BACKUP_IV_LEN); offset += BACKUP_IV_LEN;
  const tag = file.subarray(offset, offset + BACKUP_TAG_LEN); offset += BACKUP_TAG_LEN;
  const decipher = createDecipheriv('aes-256-gcm', deriveBackupKey(password, salt), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(file.subarray(offset)), decipher.final()]).toString('utf8');
}

/** 认证相关通道：未解锁时也必须可用，否则用户无法解锁 */
const AUTH_CHANNELS = new Set([
  'auth-status',
  'auth-set-password',
  'auth-unlock',
  'auth-change-password',
  'auth-lock',
  'auth-remove-password',
]);

/** 统一注册通道：非认证通道在未解锁时一律拒绝，防止绕过界面直接读数据 */
function register(
  channel: string,
  listener: (e: IpcMainInvokeEvent, ...args: any[]) => any,
): void {
  ipcMain.handle(channel, async (e: IpcMainInvokeEvent, ...args: any[]) => {
    if (!AUTH_CHANNELS.has(channel) && !isUnlocked()) throw new Error('APP_LOCKED');
    return listener(e, ...args);
  });
}

export function setupIpc(getWindow: () => Electron.BrowserWindow | null): void {
  initDb();

  /**
   * 合并/跨记录时的音轨补齐：按路径判断，已有同算法、同文件指纹的记录直接跳过，
   * 只有缺失或已失效（文件变化）的路径才重新分析；所有路径处理完才归类相似文件。
   */
  const fillAudioForFiles = async (files: MediaFile[]): Promise<{
    analyzed: number; reused: number; skipped: number; failed: number; cancelled: boolean;
  }> => {
    resetAudioCancel();
    const videos = files.filter(f => f.kind === 'video');
    const stats = { analyzed: 0, reused: 0, skipped: 0, failed: 0, cancelled: false };
    for (let i = 0; i < videos.length; i++) {
      if (isAudioCancelled()) { stats.cancelled = true; break; }
      const f = videos[i];
      getWindow()?.webContents.send('audio-progress', {
        phase: 'audio', current: i + 1, total: videos.length, message: f.name, ...stats,
      });
      const fileKey = `${f.kind}|${f.size}|${Math.round(f.mtimeMs)}`;
      const existing = findAudioRecordByPath(f.path);
      if (existing && existing.signature === AUDIO_SIGNATURE && existing.fileKey === fileKey) {
        stats.reused++;
        continue;
      }
      try {
        const stream = await probeAudioStream(f.path);
        if (!stream) { stats.skipped++; continue; }
        const rec = await computeAudioFingerprint(f.path, audioPathKey(f.path), fileKey, stream);
        if (!rec) { stats.skipped++; continue; }
        upsertAudioRecord({ ...rec, duration: f.duration || 0 });
        stats.analyzed++;
      } catch (err: any) {
        if (err?.message === 'AUDIO_CANCELLED') { stats.cancelled = true; break; }
        console.warn(`[audio] 合并记录分析失败 ${f.path}:`, err);
        stats.failed++;
      }
    }
    return stats;
  };

  /** 音轨补齐完成后统一归类；分组期间被停止时保留上次分组结果 */
  const finishAudioGroups = async (
    files: MediaFile[],
    stats: { analyzed: number; reused: number; skipped: number; failed: number; cancelled: boolean },
  ): Promise<MediaGroup[]> => {
    const records = getAudioRecordsByPaths(files.map(f => f.path));
    const groups = await computeAudioGroups(files, records, 85, (current, total) => {
      getWindow()?.webContents.send('audio-progress', {
        phase: 'grouping', current, total, message: '音频指纹分组比对中…', ...stats,
      });
    });
    if (!isAudioCancelled()) saveAudioGroups(groups);
    resetAudioCancel();
    return groups;
  };

  register('auth-status', async () => ({ hasPassword: hasPassword(), unlocked: isUnlocked() }));

  register('auth-set-password', async (_e: IpcMainInvokeEvent, password: string) => {
    if (hasPassword()) throw new Error('已设置密码，请使用修改密码');
    setPassword(password);
    return { ok: true };
  });

  register('auth-unlock', async (_e: IpcMainInvokeEvent, password: string) => {
    const ok = verifyPassword(password);
    return { ok };
  });

  register('auth-change-password', async (
    _e: IpcMainInvokeEvent, oldPassword: string, newPassword: string,
  ) => {
    return { ok: changePassword(oldPassword, newPassword) };
  });

  register('auth-remove-password', async () => {
    const { removePassword } = await import('./auth');
    removePassword();
    return { ok: true };
  });

  register('auth-lock', async () => {
    lockApp();
    return { ok: true };
  });

  register('pick-directory', async () => {
    const win = getWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });

  register('scan', async (
    _e: IpcMainInvokeEvent, roots: string | string[], options?: Partial<ScanOptions>,
  ) => {
    const opts = { ...DEFAULT_SCAN_OPTIONS, ...(options ?? {}) };
    const list = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
    resetAudioCancel();
    const result = await scanDirectories(list, opts, (p: ScanProgress) => {
      getWindow()?.webContents.send('scan-progress', p);
    });
    // 同步本次路径的最新结果到所有包含该路径的合并记录
    const sync = syncMergedSnapshotsForRoots(list);
    return { ...result, syncedMerged: sync.updated };
  });

  /**
   * 增量扫描并更新同一条扫描记录：
   * 1) 找到与主路径匹配的上次记录，把它的文件/分组/人物记录恢复为当前数据库基底；
   * 2) 只分析基底里没有的新增文件（按路径跳过已记录文件，不重复分析）；
   * 3) 在基底之上重新分组，最后更新原来那条记录（不新建记录），人物记录继续绑定该 ID。
   */
  register('scan-incremental', async (
    _e: IpcMainInvokeEvent,
    roots: string | string[],
    threshold?: number,
    options?: Partial<ScanOptions>,
  ) => {
    const list = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
    const root = list[0] ?? '';
    const opts = { ...DEFAULT_SCAN_OPTIONS, ...(options ?? {}) };
    resetAudioCancel();
    const key = list.map(normalizeRoot).sort().join('|');
    const target = getAllScanSnapshots()
      .filter(s => (s.roots.length ? s.roots : [s.root]).map(normalizeRoot).sort().join('|') === key)
      .sort((a, b) => b.createdAt - a.createdAt)[0];

    let personGroups: MediaGroup[] = [];
    let personRecords = [] as ReturnType<typeof getPersonRecordsForSnapshot>;
    let baselineFiles: MediaFile[] = [];
    if (target) {
      const detail = getScanSnapshot(target.id);
      if (detail) {
        // 人物 DB 记录优先，缺数据时回退到快照 payload
        const dbPersons = getPersonRecordsForSnapshot(target.id);
        personRecords = dbPersons.length ? dbPersons : detail.personRecords;
        // 载入上次记录作为基底（保留文件/分组 ID，成员引用不变）
        replaceCurrentData(detail.files, [...detail.groups, ...detail.personGroups], personRecords);
        setActiveSnapshot(target.id);
        baselineFiles = detail.files.filter(f => isUnderRoots(f.path, list));
      }
    }

    const skipPaths = new Set(getAllFiles().map(f => normalizeRoot(f.path)));
    const result = await scanDirectories(list, opts, (p: ScanProgress) => {
      getWindow()?.webContents.send('scan-progress', p);
    }, { skipPaths, baseline: baselineFiles });

    // 勾选清理时：先按内容排除“文件被移到其它路径”，确认确实失效后才删记录
    let removedStale = 0, keptMoved = 0, removedDuplicateRefs = 0;
    if (opts.removeMissing && target && baselineFiles.length && !result.cancelled) {
      const relocatedIds = new Set((result.relocations ?? []).map(r => r.id));
      const knownRoots = Array.from(new Set([
        ...list,
        ...getAllScanSnapshots().flatMap(s => s.roots.length ? s.roots : [s.root]),
      ])).filter(Boolean);
      const stalePaths: string[] = [];
      for (const f of baselineFiles) {
        const key = normalizeRoot(f.path);
        if (relocatedIds.has(f.id)) continue;
        if (fs.existsSync(f.path)) continue;
        const candidate = await findMovedCandidate(f, knownRoots, new Set([key]));
        if (candidate) {
          // 排除项：候选路径若已被当前库中另一条“磁盘真实存在”的独立记录占用，
          // 说明这不是“文件移动”，而是两条路径的记录指向同一份真实文件 A→B。
          // 此时保留真实存在的记录（B），删除不真实包含文件的幽灵记录（当前 f）。
          const occupant = findFileByPath(candidate.path);
          if (occupant && occupant.id !== f.id && fs.existsSync(occupant.path)) {
            stalePaths.push(f.path);
            removedDuplicateRefs++;
            continue;
          }
          // 候选路径没有被真实记录占用：确属文件移动，按内容更正路径并保留记录
          const reloc = relocateFileByContent({
            sha256: f.sha256, newPath: candidate.path, newName: candidate.name,
            mtimeMs: (() => { try { return fs.statSync(candidate.path).mtimeMs; } catch { return f.mtimeMs; } })(),
            preferName: candidate.name,
          });
          if (reloc) {
            // 无 baseline 时 relocateFileByContent 会直接 UPDATE 当前文件表的 id，
            // 不会留下旧路径的重复记录
            keptMoved++;
          } else {
            // 同内容已在别处入库但目标记录不可判定为真实存在：保留旧记录，避免误删
            keptMoved++;
          }
          continue;
        }
        stalePaths.push(f.path);
      }
      if (stalePaths.length) {
        const staleKeys = new Set(stalePaths.map(normalizeRoot));
        personRecords = personRecords.filter(p => {
          const f = baselineFiles.find(x => x.id === p.fileId);
          return !f || !staleKeys.has(normalizeRoot(f.path));
        });
        removedStale = removeStaleFileRecords(stalePaths);
      }
    }

    // 在"旧文件 + 新增文件"上重新分组；computeGroups 会保留 person/face 分组
    const allGroups = computeGroups({ phashThreshold: threshold ?? 10, minGroupSize: 2 });
    const files = getAllFiles();
    personGroups = allGroups.filter(g => g.kind === 'person' || g.kind === 'face');
    const contentGroups = allGroups.filter(g => g.kind !== 'person' && g.kind !== 'face');

    let snap;
    if (target) {
      // 更新原记录：名称保留，路径/时间/统计更新；人物记录继续绑定该快照 ID
      snap = updateScanSnapshot(target.id, target.name, files, contentGroups,
        personGroups, personRecords, list, noteForPaths(list));
      if (snap && personRecords.length) {
        insertImportedPersonRecords(snap.id, personRecords.map(p => ({ ...p, snapshotId: snap!.id })));
      }
    } else {
      // 没有匹配的上次记录时，退化为常规新建（基底为空，全部文件都会分析）
      snap = insertScanSnapshot(makeSnapshotName(root), root, files, contentGroups,
        personGroups, personRecords, list, noteForPaths(list));
      setActiveSnapshot(snap.id);
    }

    if (!snap) throw new Error('保存扫描记录失败');
    const sync = syncMergedSnapshotsForRoots(list, snap.id);
    return {
      ...result,
      removedStale,
      keptMoved,
      removedDuplicateRefs,
      syncedMerged: sync.updated,
      snapshot: snap,
      snapshots: getAllScanSnapshots(),
      files,
      groups: allGroups,
      updatedExisting: !!target,
    };
  });

  register('cancel-scan', async () => {
    requestCancel();
    requestAudioCancel();
    cancelActiveAudioProcess();
    return { requested: true, wasCancelled: isCancelled() };
  });

  register('clear-scan-data', async () => {
    clearScanData();
    return getScanStats();
  });

  register('get-scan-stats', async () => getScanStats());

  register('get-frame-records', async () => getAllFrameRecords());

  register('get-files', async () => getAllFiles());

  register('group', async (_e: IpcMainInvokeEvent, phashThreshold?: number) => {
    return computeGroups({ phashThreshold: phashThreshold ?? 10, minGroupSize: 2 });
  });

  register('get-groups', async () => getAllGroups());

  register('refresh-groups', async () => refreshGroups());

  /** 备注：注明本次选择了哪些扫描路径 */
  function noteForPaths(roots: string[]): string {
    return `扫描路径（${roots.length}）：\n${roots.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;
  }

  register('save-scan-snapshot', async (_e: IpcMainInvokeEvent, roots: string | string[]) => {
    const list = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
    const root = list[0] ?? '';
    const snap = insertScanSnapshot(makeSnapshotName(root), root, getAllFiles(), getAllGroups(),
      [], [], list, noteForPaths(list));
    setActiveSnapshot(snap.id);
    return snap;
  });

  /** 同一组路径重复扫描：合并到上一次记录，名称/时间更新为本次扫描 */
  register('merge-scan-snapshot', async (_e: IpcMainInvokeEvent, roots: string | string[]) => {
    const list = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
    const root = list[0] ?? '';
    const key = list.map(normalizeRoot).sort().join('|');
    const target = getAllScanSnapshots()
      .filter(s => (s.roots.length ? s.roots : [s.root]).map(normalizeRoot).sort().join('|') === key)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const files = getAllFiles();
    const groups = getAllGroups().filter(g => g.kind !== 'person');
    if (!target) {
      const snap = insertScanSnapshot(makeSnapshotName(root), root, files, groups,
        [], [], list, noteForPaths(list));
      setActiveSnapshot(snap.id);
      return snap;
    }
    return updateScanSnapshot(target.id, makeSnapshotName(root, target.id), files, groups,
      [], [], list, noteForPaths(list));
  });

  register('get-scan-snapshots', async () => getAllScanSnapshots());

  register('check-snapshot-paths', async (_e: IpcMainInvokeEvent, id: number) => inspectSnapshotPaths(id));

  register('remap-snapshot-path', async (
    _e: IpcMainInvokeEvent, id: number, oldPrefix: string, newPrefix: string,
  ) => remapSnapshotPaths(id, oldPrefix, newPrefix));

  register('ignore-snapshot-root', async (
    _e: IpcMainInvokeEvent, id: number, rootPath: string, note: string,
  ) => ignoreSnapshotRoot(id, rootPath, note));

  register('load-scan-snapshot', async (_e: IpcMainInvokeEvent, id: number) => {
    const snap = getScanSnapshot(id);
    if (!snap) return null;
    replaceCurrentData(snap.files, snap.groups, snap.personRecords);
    setActiveSnapshot(id);
    // 载入时按当前磁盘状态再过滤一次：已经删除/覆盖掉的内容不再显示，
    // 组内剩余不足 2 个文件时整组隐藏。
    const refresh = refreshGroups();
    return { ...snap, files: getAllFiles(), groups: refresh.groups };
  });

  register('merge-scan-snapshots', async (_e: IpcMainInvokeEvent, ids: number[], mode: 'groups' | 'person') => {
    setActiveSnapshot(0);
    const result = mergeScanSnapshots(ids, mode);
    // 先按路径补齐缺失音轨（已有有效指纹跳过），全部完成后再按新文件 ID 归类
    const audio = await fillAudioForFiles(result.files);
    await finishAudioGroups(result.files, audio);
    return { ...result, audio };
  });

  /** 多记录相似查找：同一记录内部与跨记录的相似分组都显示 */
  register('find-cross-similar', async (_e: IpcMainInvokeEvent, ids: number[], threshold?: number) => {
    setActiveSnapshot(0);
    const result = findCrossRecordSimilarGroups(ids, threshold ?? 10);
    const audio = await fillAudioForFiles(result.files);
    await finishAudioGroups(result.files, audio);
    return { ...result, audio };
  });

  register('delete-scan-snapshot', async (_e: IpcMainInvokeEvent, id: number) => {
    deleteScanSnapshot(id);
    return getAllScanSnapshots();
  });

  register('delete-scan-snapshots', async (_e: IpcMainInvokeEvent, ids: number[]) => {
    deleteScanSnapshots(ids);
    return getAllScanSnapshots();
  });

  register('rename-scan-snapshot', async (_e: IpcMainInvokeEvent, id: number, name: string) => {
    renameScanSnapshot(id, name);
    return getAllScanSnapshots();
  });

  register('merge-scan-snapshots-persistent', async (
    _e: IpcMainInvokeEvent, ids: number[], name?: string, keepOriginals?: boolean,
  ) => {
    const result = mergeScanSnapshotsPersistent(ids, name, !!keepOriginals);
    // 永久合并后当前数据库已替换为合并结果，直接按库内文件补齐音轨
    const files = getAllFiles();
    const audio = await fillAudioForFiles(files);
    await finishAudioGroups(files, audio);
    return { ...result, audio };
  });

  register('export-scan-records', async (_e: IpcMainInvokeEvent, ids: number[], password: string) => {
    const allIds = ids?.length ? ids : getAllScanSnapshots().map(s => s.id);
    if (!allIds.length) throw new Error('没有可导出的扫描记录');
    if (!password) throw new Error('请设置导出密码');
    const backup = buildScanRecordsBackup(allIds);
    backup.appVersion = app.getVersion();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出加密扫描记录',
      defaultPath: path.join(app.getPath('documents'), `MediaDedup-扫描记录-${stamp}.mddb`),
      filters: [{ name: 'MediaDedup 加密扫描记录备份', extensions: ['mddb'] }],
    });
    if (canceled || !filePath) return { canceled: true, path: '', count: 0 };
    const encrypted = encryptBackup(JSON.stringify(backup), password);
    fs.writeFileSync(filePath, encrypted);
    return { canceled: false, path: filePath, count: backup.snapshots.length };
  });

  register('import-scan-records', async (_e: IpcMainInvokeEvent, password: string) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: '导入扫描记录',
      properties: ['openFile'],
      filters: [{
        name: 'MediaDedup 扫描记录备份',
        extensions: ['mddb', 'json'],
      }],
    });
    if (canceled || !filePaths.length) {
      return { canceled: true, imported: 0, skipped: 0, snapshots: getAllScanSnapshots() };
    }
    const file = fs.readFileSync(filePaths[0]);
    let raw: unknown;
    if (isEncryptedBackup(file)) {
      if (!password) throw new Error('该备份已加密，请输入密码');
      try {
        raw = JSON.parse(decryptBackup(file, password));
      } catch {
        throw new Error('密码错误或备份文件已损坏');
      }
    } else {
      // 兼容早期导出的明文 JSON 备份
      raw = JSON.parse(file.toString('utf8'));
    }
    return { canceled: false, ...restoreScanRecordsBackup(raw) };
  });

  register('cluster-faces', async (_e: IpcMainInvokeEvent, threshold?: number) => {
    if (!isFaceModelAvailable()) throw new Error('人脸模型未安装');
    const clusters = await clusterFaces(threshold ?? 0.4);
    const groups: Omit<MediaGroup, 'id' | 'createdAt'>[] = clusters.map(c => ({
      kind: 'face', label: c.label, score: 100,
      members: c.members, representativeId: c.representativeId,
    }));
    const kept = getAllGroups()
      .filter(g => g.kind !== 'face')
      .map(g => ({ kind: g.kind, label: g.label, score: g.score, members: g.members, representativeId: g.representativeId }));
    saveGroups([...kept, ...groups]);
    return groups;
  });

  register('person-models-ready', async () => {
    const dir = personModelDir();
    const need = ['det.onnx', 'rec.onnx', 'yolo.onnx', 'reid.onnx', 'osnet.data'];
    const missing = need.filter(f => !fs.existsSync(path.join(dir, f)));
    return { ready: missing.length === 0, dir, missing };
  });

  register('analyze-persons', async (_e: IpcMainInvokeEvent, options?: Partial<PersonAnalyzeOptions>) => {
    const opts = { ...DEFAULT_PERSON_OPTIONS, ...(options ?? {}) };
    const result = await analyzePersons(opts, (p) => {
      getWindow()?.webContents.send('person-progress', p);
    });
    const clusters = clusterPersons(opts);
    const groups: Omit<MediaGroup, 'id' | 'createdAt'>[] = clusters.map(c => ({
      kind: 'person', label: c.label, score: c.score,
      members: c.members, representativeId: c.representativeId,
    }));
    const kept = getAllGroups()
      .filter(g => g.kind !== 'person')
      .map(g => ({ kind: g.kind, label: g.label, score: g.score, members: g.members, representativeId: g.representativeId }));
    saveGroups([...kept, ...groups]);
    const snapshotId = getActiveSnapshot();
    if (snapshotId) {
      const boundRecords = getAllPersonRecords().filter(p => p.snapshotId === snapshotId);
      updateSnapshotPersonData(snapshotId, groups, boundRecords);
    }
    return { ...result, clusters, snapshotId };
  });

  register('cancel-person-analyze', async () => {
    requestPersonCancel();
    return { requested: true, wasCancelled: isPersonCancelled() };
  });

  register('get-person-records', async () => getAllPersonRecords());

  /**
   * 音频相似分析：音轨码率只展示不参与判断；指纹按路径独立入库，
   * 当前扫描记录/合并记录通过路径关联同一份数据，不把音频库复制进快照。
   */
  register('analyze-audio', async (
    _e: IpcMainInvokeEvent,
    threshold?: number,
    options?: boolean | { resume?: boolean; skipSuccessful?: boolean; useHistory?: boolean },
  ) => {
    // 兼容旧调用：第二个参数为 boolean 时表示 useHistory
    const opts = typeof options === 'boolean'
      ? { useHistory: options, resume: false, skipSuccessful: options }
      : (options ?? {});
    const resume = !!opts.resume;
    const skipSuccessful = opts.skipSuccessful ?? opts.useHistory ?? true;

    resetAudioCancel();
    const files = getAllFiles();
    const videos = files.filter(f => f.kind === 'video');
    const snapshotId = getActiveSnapshot();
    const savedProgress = snapshotId ? getAudioAnalysisProgress(snapshotId) : null;
    // 断点续传：从上次停止处继续；否则从头开始
    const startAt = resume && savedProgress && savedProgress.status !== 'done'
      ? Math.min(Math.max(savedProgress.cursor, 0), videos.length)
      : 0;
    // 续传时沿用上次各统计，让用户看到"本次分析进度"与"累计"一致
    let analyzed = resume && savedProgress ? savedProgress.analyzed : 0;
    let reused = resume && savedProgress ? savedProgress.reused : 0;
    let skipped = resume && savedProgress ? savedProgress.skipped : 0;
    let failed = resume && savedProgress ? savedProgress.failed : 0;

    const persistProgress = (cursor: number, status: string) => {
      if (!snapshotId) return;
      saveAudioAnalysisProgress({
        snapshotId, cursor, total: videos.length,
        analyzed, reused, skipped, failed, status, updatedAt: Date.now(),
      });
    };

    for (let i = startAt; i < videos.length; i++) {
      if (isAudioCancelled()) break;
      const f = videos[i];
      getWindow()?.webContents.send('audio-progress', {
        phase: 'audio', current: i + 1, total: videos.length, message: f.name,
        analyzed, reused, skipped, failed,
      });
      const fileKey = `${f.kind}|${f.size}|${Math.round(f.mtimeMs)}`;
      const existing = findAudioRecordByPath(f.path);
      if (skipSuccessful && existing && existing.signature === AUDIO_SIGNATURE && existing.fileKey === fileKey) {
        reused++;
        persistProgress(i + 1, 'running');
        continue;
      }
      try {
        const stream = await probeAudioStream(f.path);
        if (!stream) { skipped++; persistProgress(i + 1, 'running'); continue; }
        const rec = await computeAudioFingerprint(f.path, audioPathKey(f.path), fileKey, stream);
        if (!rec) { skipped++; persistProgress(i + 1, 'running'); continue; }
        upsertAudioRecord({ ...rec, duration: f.duration || 0 });
        analyzed++;
      } catch (err: any) {
        if (err?.message === 'AUDIO_CANCELLED') break;
        console.warn(`[audio] 分析失败 ${f.path}:`, err);
        failed++;
      }
      persistProgress(i + 1, 'running');
    }

    const cancelledDuringScan = isAudioCancelled();
    if (snapshotId) {
      // 取消时游标停在上一次成功持久化的位置；正常完成时置为总数
      const latest = getAudioAnalysisProgress(snapshotId);
      const finalCursor = cancelledDuringScan ? (latest?.cursor ?? startAt) : videos.length;
      persistProgress(finalCursor, cancelledDuringScan ? 'cancelled' : 'done');
    }
    let groups: MediaGroup[] = getAllAudioGroups();
    if (!cancelledDuringScan) {
      // 分组阶段单独报进度，并分批让出主线程，避免进度条停在 100% 看起来卡死
      const records = getAudioRecordsByPaths(files.map(f => f.path));
      const fresh = await computeAudioGroups(files, records, threshold ?? 85, (current, total) => {
        getWindow()?.webContents.send('audio-progress', {
          phase: 'grouping', current, total, message: '音频指纹分组比对中…',
          analyzed, reused, skipped, failed,
        });
      });
      // 分组阶段被停止时保留上次分组结果，不覆盖
      if (!isAudioCancelled()) {
        groups = fresh;
        saveAudioGroups(groups);
        if (snapshotId) linkAudioRecordsToSnapshot(snapshotId, files.map(f => f.path));
      }
    }
    const cancelled = isAudioCancelled();
    if (snapshotId && cancelled && !cancelledDuringScan) {
      persistProgress(videos.length, 'cancelled');
    }
    resetAudioCancel();
    return {
      analyzed, reused, skipped, failed, groups: groups.length, cancelled,
      resumed: startAt > 0, startAt, total: videos.length,
    };
  });

  /** 读取当前扫描记录的音频分析进度，供界面显示"继续上次分析" */
  register('get-audio-progress', async () => {
    const snapshotId = getActiveSnapshot();
    return snapshotId ? getAudioAnalysisProgress(snapshotId) : null;
  });

  /** 清除当前扫描记录的音频分析进度（下次从头开始） */
  register('reset-audio-progress', async () => {
    const snapshotId = getActiveSnapshot();
    if (snapshotId) clearAudioAnalysisProgress(snapshotId);
    return { ok: true };
  });

  register('cancel-audio-analyze', async () => {
    requestAudioCancel();
    cancelActiveAudioProcess();
    return { requested: true, wasCancelled: isAudioCancelled() };
  });

  register('get-audio-records', async () => getAudioRecordSummaries());

  register('get-audio-groups', async () => getAllAudioGroups());

  register('get-audio-for-snapshot', async (_e: IpcMainInvokeEvent, id: number) => ({
    records: getAudioRecordsForSnapshot(id),
    groups: getAllAudioGroups(),
  }));

  register('build-organize-plan', async (_e: IpcMainInvokeEvent, options: OrganizeOptions) => {
    return buildOrganizePlan(options);
  });

  register('execute-organize', async (_e: IpcMainInvokeEvent, plan: any[]) => executeOrganizePlan(plan));

  register('undo-batch', async (_e: IpcMainInvokeEvent, batchId: string) => undoBatch(batchId));

  register('get-move-history', async () => getAllMoveRecords());

  register('open-file', async (_e: IpcMainInvokeEvent, filePath: string) => openFile(filePath));

  register('open-file-with', async (_e: IpcMainInvokeEvent, filePath: string, playerPath: string) => openFileWith(filePath, playerPath));

  register('reveal-file', async (_e: IpcMainInvokeEvent, filePath: string) => revealFile(filePath));

  register('pick-player', async () => pickPlayer());

  register('delete-files', async (_e: IpcMainInvokeEvent, fileIds: number[]) => deleteFiles(fileIds));

  register('get-delete-history', async () => getDeleteHistory());
}
