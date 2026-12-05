import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { app } from 'electron';
import type { MediaFile, MediaGroup, MoveRecord, DeleteRecord, FrameRecord, ScanStats, PersonRecord, DetectType, ScanSnapshot, ScanSnapshotDetail, PathRelocation, AudioRecord } from '../shared/types';

let db: Database.Database | null = null;
/** 当前结果对应的扫描记录 ID，人物分析记录会绑定到它 */
let activeSnapshotId = 0;
export function setActiveSnapshot(id: number): void { activeSnapshotId = id || 0; }
export function getActiveSnapshot(): number { return activeSnapshotId; }

export function initDb(): void {
  const file = path.join(app.getPath('userData'), 'mediadedup.db');
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      duration REAL DEFAULT 0,
      sha256 TEXT DEFAULT '',
      phash TEXT DEFAULT '',
      dhash TEXT DEFAULT '',
      thumbnail TEXT DEFAULT '',
      frame_hashes TEXT DEFAULT '[]',
      frame_times TEXT DEFAULT '[]',
      content_start_sec REAL DEFAULT 0,
      fps REAL DEFAULT 0,
      bitrate INTEGER DEFAULT 0,
      data_rate INTEGER DEFAULT 0,
      format TEXT DEFAULT '',
      codec TEXT DEFAULT '',
      analyzed_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS frame_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_key TEXT NOT NULL,
      signature TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      size INTEGER DEFAULT 0,
      duration REAL DEFAULT 0,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      fps REAL DEFAULT 0,
      bitrate INTEGER DEFAULT 0,
      data_rate INTEGER DEFAULT 0,
      format TEXT DEFAULT '',
      codec TEXT DEFAULT '',
      sha256 TEXT DEFAULT '',
      phash TEXT DEFAULT '',
      dhash TEXT DEFAULT '',
      thumbnail TEXT DEFAULT '',
      frame_hashes TEXT DEFAULT '[]',
      frame_times TEXT DEFAULT '[]',
      content_start_sec REAL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(file_key, signature)
    );
    CREATE TABLE IF NOT EXISTS person_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL,
      snapshot_id INTEGER DEFAULT 0,
      file_key TEXT NOT NULL,
      signature TEXT NOT NULL,
      detect_type TEXT NOT NULL,
      time_sec REAL DEFAULT 0,
      bbox TEXT DEFAULT '[]',
      embedding TEXT NOT NULL,
      motion TEXT DEFAULT '[]',
      confidence REAL DEFAULT 0,
      cluster_id INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      score REAL NOT NULL,
      meta_score REAL DEFAULT 0,
      members TEXT NOT NULL,
      representative_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audio_records (
      path_key TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      file_key TEXT DEFAULT '',
      signature TEXT DEFAULT '',
      bitrate INTEGER DEFAULT 0,
      codec TEXT DEFAULT '',
      sample_rate INTEGER DEFAULT 0,
      duration REAL DEFAULT 0,
      fingerprints TEXT DEFAULT '[]',
      analyzed_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS audio_snapshot_links (
      snapshot_id INTEGER NOT NULL,
      path_key TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, path_key)
    );
    CREATE TABLE IF NOT EXISTS audio_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      score REAL NOT NULL,
      members TEXT NOT NULL,
      representative_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audio_analysis_progress (
      snapshot_id INTEGER PRIMARY KEY,
      cursor INTEGER DEFAULT 0,
      total INTEGER DEFAULT 0,
      analyzed INTEGER DEFAULT 0,
      reused INTEGER DEFAULT 0,
      skipped INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      status TEXT DEFAULT 'running',
      updated_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS scan_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      root TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      file_count INTEGER DEFAULT 0,
      group_count INTEGER DEFAULT 0,
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS move_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      target_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      moved_at INTEGER NOT NULL,
      overwritten INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS delete_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      deleted_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_sha ON media_files(sha256);
    CREATE INDEX IF NOT EXISTS idx_media_phash ON media_files(phash);
    CREATE INDEX IF NOT EXISTS idx_frame_key_sig ON frame_records(file_key, signature);
    CREATE INDEX IF NOT EXISTS idx_frame_key ON frame_records(file_key);
    CREATE INDEX IF NOT EXISTS idx_person_file ON person_records(file_id);
    CREATE INDEX IF NOT EXISTS idx_person_key_sig ON person_records(file_key, signature);
    CREATE INDEX IF NOT EXISTS idx_person_cluster ON person_records(cluster_id);
    CREATE INDEX IF NOT EXISTS idx_audio_file_key ON audio_records(file_key);
    CREATE INDEX IF NOT EXISTS idx_audio_sig ON audio_records(signature);
    CREATE INDEX IF NOT EXISTS idx_audio_link_snapshot ON audio_snapshot_links(snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_audio_link_path ON audio_snapshot_links(path_key);
    CREATE INDEX IF NOT EXISTS idx_move_batch ON move_log(batch_id);
    CREATE INDEX IF NOT EXISTS idx_delete_batch ON delete_log(batch_id);
  `);

  const cols = db.prepare('PRAGMA table_info(media_files)').all() as { name: string }[];
  const names = new Set(cols.map(c => c.name));
  if (!names.has('frame_hashes')) db.exec("ALTER TABLE media_files ADD COLUMN frame_hashes TEXT DEFAULT '[]'");
  if (!names.has('content_start_sec')) db.exec('ALTER TABLE media_files ADD COLUMN content_start_sec REAL DEFAULT 0');
  if (!names.has('fps')) db.exec('ALTER TABLE media_files ADD COLUMN fps REAL DEFAULT 0');
  if (!names.has('bitrate')) db.exec('ALTER TABLE media_files ADD COLUMN bitrate INTEGER DEFAULT 0');
  if (!names.has('format')) db.exec("ALTER TABLE media_files ADD COLUMN format TEXT DEFAULT ''");
  if (!names.has('codec')) db.exec("ALTER TABLE media_files ADD COLUMN codec TEXT DEFAULT ''");
  if (!names.has('frame_times')) db.exec("ALTER TABLE media_files ADD COLUMN frame_times TEXT DEFAULT '[]'");
  if (!names.has('data_rate')) db.exec('ALTER TABLE media_files ADD COLUMN data_rate INTEGER DEFAULT 0');
  if (!names.has('analyzed_at')) db.exec('ALTER TABLE media_files ADD COLUMN analyzed_at INTEGER DEFAULT 0');

  const groupCols = db.prepare('PRAGMA table_info(groups)').all() as { name: string }[];
  if (!groupCols.some(c => c.name === 'meta_score')) db.exec('ALTER TABLE groups ADD COLUMN meta_score REAL DEFAULT 0');
  const personCols = db.prepare('PRAGMA table_info(person_records)').all() as { name: string }[];
  if (!personCols.some(c => c.name === 'snapshot_id')) db.exec('ALTER TABLE person_records ADD COLUMN snapshot_id INTEGER DEFAULT 0');
  const moveCols = db.prepare('PRAGMA table_info(move_log)').all() as { name: string }[];
  if (!moveCols.some(c => c.name === 'overwritten')) db.exec('ALTER TABLE move_log ADD COLUMN overwritten INTEGER DEFAULT 0');
  const snapCols = db.prepare('PRAGMA table_info(scan_snapshots)').all() as { name: string }[];
  if (!snapCols.some(c => c.name === 'roots')) db.exec("ALTER TABLE scan_snapshots ADD COLUMN roots TEXT DEFAULT '[]'");
  if (!snapCols.some(c => c.name === 'note')) db.exec("ALTER TABLE scan_snapshots ADD COLUMN note TEXT DEFAULT ''");
  if (!snapCols.some(c => c.name === 'ignored_roots')) db.exec("ALTER TABLE scan_snapshots ADD COLUMN ignored_roots TEXT DEFAULT '[]'");
  if (!snapCols.some(c => c.name === 'is_merged')) db.exec('ALTER TABLE scan_snapshots ADD COLUMN is_merged INTEGER DEFAULT 0');
  if (!snapCols.some(c => c.name === 'source_ids')) db.exec("ALTER TABLE scan_snapshots ADD COLUMN source_ids TEXT DEFAULT '[]'");
}

function getDb(): Database.Database {
  if (!db) throw new Error('数据库未初始化');
  return db;
}

function parseArray(v: any): string[] {
  try { return JSON.parse(v || '[]'); } catch { return []; }
}
function parseNumbers(v: any): number[] {
  try { return JSON.parse(v || '[]'); } catch { return []; }
}

function rowToFile(r: any): MediaFile {
  return {
    id: r.id, path: r.path, name: r.name, kind: r.kind,
    size: r.size, mtimeMs: r.mtime_ms, width: r.width, height: r.height,
    duration: r.duration, sha256: r.sha256, phash: r.phash, dhash: r.dhash,
    thumbnail: r.thumbnail, frameHashes: parseArray(r.frame_hashes),
    frameTimes: parseNumbers(r.frame_times),
    contentStartSec: r.content_start_sec ?? 0,
    fps: r.fps ?? 0, bitrate: r.bitrate ?? 0, dataRate: r.data_rate ?? 0,
    format: r.format ?? '', codec: r.codec ?? '', analyzedAt: r.analyzed_at ?? 0,
  };
}

function rowToFrameRecord(r: any): FrameRecord {
  return {
    id: r.id, fileKey: r.file_key, signature: r.signature,
    path: r.path, name: r.name, kind: r.kind, size: r.size ?? 0,
    duration: r.duration ?? 0, width: r.width ?? 0, height: r.height ?? 0,
    fps: r.fps ?? 0, bitrate: r.bitrate ?? 0, dataRate: r.data_rate ?? 0,
    format: r.format ?? '', codec: r.codec ?? '', sha256: r.sha256 ?? '',
    frameHashes: parseArray(r.frame_hashes), frameTimes: parseNumbers(r.frame_times),
    phash: r.phash, dhash: r.dhash, thumbnail: r.thumbnail,
    contentStartSec: r.content_start_sec ?? 0, createdAt: r.created_at,
  };
}

function rowToAudioRecord(r: any): AudioRecord {
  return {
    pathKey: r.path_key, path: r.path, fileKey: r.file_key ?? '',
    signature: r.signature ?? '', bitrate: r.bitrate ?? 0, codec: r.codec ?? '',
    sampleRate: r.sample_rate ?? 0, duration: r.duration ?? 0,
    fingerprints: parseArray(r.fingerprints), analyzedAt: r.analyzed_at ?? 0,
  };
}

/** 归一化路径作为音频库主键：不同扫描记录/合并记录按同一路径引用同一份数据 */
export function audioPathKey(p: string): string {
  return normalizeFilePath(p);
}

export function upsertAudioRecord(rec: AudioRecord): void {
  const d = getDb();
  const key = audioPathKey(rec.path || rec.pathKey);
  d.prepare(`INSERT INTO audio_records
    (path_key, path, file_key, signature, bitrate, codec, sample_rate, duration, fingerprints, analyzed_at)
    VALUES (@pathKey, @path, @fileKey, @signature, @bitrate, @codec, @sampleRate, @duration, @fingerprints, @analyzedAt)
    ON CONFLICT(path_key) DO UPDATE SET
      path=excluded.path, file_key=excluded.file_key, signature=excluded.signature,
      bitrate=excluded.bitrate, codec=excluded.codec, sample_rate=excluded.sample_rate,
      duration=excluded.duration, fingerprints=excluded.fingerprints, analyzed_at=excluded.analyzed_at`)
    .run({
      pathKey: key, path: rec.path, fileKey: rec.fileKey ?? '', signature: rec.signature ?? '',
      bitrate: rec.bitrate ?? 0, codec: rec.codec ?? '', sampleRate: rec.sampleRate ?? 0,
      duration: rec.duration ?? 0, fingerprints: JSON.stringify(rec.fingerprints ?? []),
      analyzedAt: rec.analyzedAt || Date.now(),
    });
}

export function findAudioRecordByPath(filePath: string): AudioRecord | null {
  const r = getDb().prepare('SELECT * FROM audio_records WHERE path_key = ?').get(audioPathKey(filePath)) as any;
  return r ? rowToAudioRecord(r) : null;
}

export function getAudioRecordsByPaths(paths: string[]): AudioRecord[] {
  const keys = Array.from(new Set(paths.map(audioPathKey).filter(Boolean)));
  if (!keys.length) return [];
  const rows: any[] = [];
  const stmt = getDb().prepare('SELECT * FROM audio_records WHERE path_key = ?');
  for (const k of keys) {
    const r = stmt.get(k) as any;
    if (r) rows.push(r);
  }
  return rows.map(rowToAudioRecord);
}

export function getAllAudioRecords(): AudioRecord[] {
  return (getDb().prepare('SELECT * FROM audio_records ORDER BY analyzed_at DESC').all() as any[]).map(rowToAudioRecord);
}

/**
 * 界面只需展示音频记录列表，不传输指纹序列（每条可能上千帧）。
 * 帧数用 JSON 字符串中的逗号数估算，避免依赖 JSON1 扩展。
 */
export function getAudioRecordSummaries(): Array<{
  pathKey: string; path: string; bitrate: number; codec: string;
  sampleRate: number; analyzedAt: number; fingerprintCount: number;
}> {
  const rows = getDb().prepare(`
    SELECT path_key, path, bitrate, codec, sample_rate, analyzed_at,
      CASE WHEN fingerprints IS NULL OR fingerprints = '[]' THEN 0
           ELSE length(fingerprints) - length(replace(fingerprints, ',', '')) + 1 END AS fingerprint_count
    FROM audio_records ORDER BY analyzed_at DESC
  `).all() as any[];
  return rows.map(r => ({
    pathKey: r.path_key, path: r.path, bitrate: r.bitrate ?? 0,
    codec: r.codec ?? '', sampleRate: r.sample_rate ?? 0,
    analyzedAt: r.analyzed_at ?? 0, fingerprintCount: r.fingerprint_count ?? 0,
  }));
}

/** 扫描记录只存关联，不复制音频指纹；一条音频记录可被多条扫描记录/合并记录共享 */
export function linkAudioRecordsToSnapshot(snapshotId: number, paths: string[]): number {
  if (!snapshotId) return 0;
  const d = getDb();
  const keys = Array.from(new Set(paths.map(audioPathKey).filter(Boolean)));
  return d.transaction(() => {
    d.prepare('DELETE FROM audio_snapshot_links WHERE snapshot_id = ?').run(snapshotId);
    if (!keys.length) return 0;
    const exists = d.prepare('SELECT 1 FROM audio_records WHERE path_key = ?');
    const insert = d.prepare('INSERT OR IGNORE INTO audio_snapshot_links (snapshot_id, path_key) VALUES (?, ?)');
    let n = 0;
    for (const k of keys) {
      if (exists.get(k)) { insert.run(snapshotId, k); n++; }
    }
    return n;
  })();
}

export function getAudioRecordsForSnapshot(snapshotId: number): AudioRecord[] {
  if (!snapshotId) return [];
  const d = getDb();
  let rows = d.prepare(`SELECT a.* FROM audio_records a
    JOIN audio_snapshot_links l ON l.path_key = a.path_key
    WHERE l.snapshot_id = ?`).all(snapshotId) as any[];
  if (!rows.length) {
    // 兼容旧版本：首次访问时按快照路径补建关联，音频数据本身仍只有一份
    const snap = getScanSnapshot(snapshotId);
    if (snap && snap.files.length) {
      linkAudioRecordsToSnapshot(snapshotId, snap.files.map(f => f.path));
      rows = d.prepare(`SELECT a.* FROM audio_records a
        JOIN audio_snapshot_links l ON l.path_key = a.path_key
        WHERE l.snapshot_id = ?`).all(snapshotId) as any[];
    }
  }
  return rows.map(rowToAudioRecord);
}

export function deleteAudioLinksForSnapshot(snapshotId: number): void {
  getDb().prepare('DELETE FROM audio_snapshot_links WHERE snapshot_id = ?').run(snapshotId);
}

export function saveAudioGroups(groups: MediaGroup[]): void {
  const d = getDb();
  d.transaction(() => {
    d.prepare('DELETE FROM audio_groups').run();
    const stmt = d.prepare(`INSERT INTO audio_groups
      (id, kind, label, score, members, representative_id, created_at)
      VALUES (@id, @kind, @label, @score, @members, @representativeId, @createdAt)`);
    for (const g of groups) {
      stmt.run({ ...g, members: JSON.stringify(g.members ?? []), createdAt: g.createdAt || Date.now() });
    }
  })();
}

export function getAllAudioGroups(): MediaGroup[] {
  return (getDb().prepare('SELECT * FROM audio_groups ORDER BY score DESC').all() as any[]).map(g => ({
    id: g.id, kind: g.kind, label: g.label, score: g.score,
    members: parseNumbers(g.members), representativeId: g.representative_id,
    createdAt: g.created_at,
  }));
}

export interface AudioAnalysisProgress {
  snapshotId: number;
  /** 已处理到的文件下标（videos 数组游标） */
  cursor: number;
  total: number;
  analyzed: number;
  reused: number;
  skipped: number;
  failed: number;
  /** running / cancelled / done */
  status: string;
  updatedAt: number;
}

/** 读取某条扫描记录的音频分析进度；无记录返回 null */
export function getAudioAnalysisProgress(snapshotId: number): AudioAnalysisProgress | null {
  if (!snapshotId) return null;
  const r = getDb().prepare('SELECT * FROM audio_analysis_progress WHERE snapshot_id = ?').get(snapshotId) as any;
  if (!r) return null;
  return {
    snapshotId: r.snapshot_id, cursor: r.cursor, total: r.total,
    analyzed: r.analyzed, reused: r.reused, skipped: r.skipped, failed: r.failed,
    status: r.status, updatedAt: r.updated_at,
  };
}

/** 写入/更新音频分析进度（按扫描记录唯一） */
export function saveAudioAnalysisProgress(p: AudioAnalysisProgress): void {
  if (!p.snapshotId) return;
  getDb().prepare(`INSERT INTO audio_analysis_progress
    (snapshot_id, cursor, total, analyzed, reused, skipped, failed, status, updated_at)
    VALUES (@snapshotId, @cursor, @total, @analyzed, @reused, @skipped, @failed, @status, @updatedAt)
    ON CONFLICT(snapshot_id) DO UPDATE SET
      cursor=excluded.cursor, total=excluded.total, analyzed=excluded.analyzed,
      reused=excluded.reused, skipped=excluded.skipped, failed=excluded.failed,
      status=excluded.status, updated_at=excluded.updated_at`)
    .run({ ...p, updatedAt: p.updatedAt || Date.now() });
}

/** 删除某条扫描记录的音频分析进度 */
export function clearAudioAnalysisProgress(snapshotId: number): void {
  getDb().prepare('DELETE FROM audio_analysis_progress WHERE snapshot_id = ?').run(snapshotId);
}

export function clearAll(): void {
  const d = getDb();
  d.exec('DELETE FROM media_files; DELETE FROM groups;');
}

export function clearScanData(): void {
  const d = getDb();
  d.exec('DELETE FROM media_files; DELETE FROM frame_records; DELETE FROM person_records; DELETE FROM groups; DELETE FROM scan_snapshots; DELETE FROM audio_snapshot_links; DELETE FROM audio_records; DELETE FROM audio_groups; DELETE FROM audio_analysis_progress;');
}

export function upsertFile(file: Omit<MediaFile, 'id'>): number {
  const d = getDb();
  const existing = d.prepare('SELECT id FROM media_files WHERE path = ?').get(file.path) as { id: number } | undefined;
  const values = {
    ...file,
    frame_hashes: JSON.stringify(file.frameHashes ?? []),
    frame_times: JSON.stringify(file.frameTimes ?? []),
    content_start_sec: file.contentStartSec ?? 0,
    // SQL 命名参数使用 @data_rate，必须显式映射，否则 better-sqlite3 会抛
    // "Missing named parameter data_rate"，导致整个文件入库失败。
    data_rate: file.dataRate ?? 0,
    analyzed_at: file.analyzedAt || Date.now(),
  };
  if (existing && existing.id) {
    d.prepare(`UPDATE media_files SET name=@name, kind=@kind, size=@size, mtime_ms=@mtimeMs,
      width=@width, height=@height, duration=@duration, sha256=@sha256, phash=@phash,
      dhash=@dhash, thumbnail=@thumbnail, frame_hashes=@frame_hashes, frame_times=@frame_times,
      content_start_sec=@content_start_sec, fps=@fps, bitrate=@bitrate, data_rate=@data_rate,
      format=@format, codec=@codec, analyzed_at=@analyzed_at
      WHERE id=@id`).run({ ...values, id: existing.id });
    return existing.id;
  }
  const info = d.prepare(`INSERT INTO media_files
    (path, name, kind, size, mtime_ms, width, height, duration, sha256, phash, dhash, thumbnail,
     frame_hashes, frame_times, content_start_sec, fps, bitrate, data_rate, format, codec, analyzed_at)
    VALUES (@path, @name, @kind, @size, @mtimeMs, @width, @height, @duration, @sha256, @phash, @dhash,
     @thumbnail, @frame_hashes, @frame_times, @content_start_sec, @fps, @bitrate, @data_rate, @format, @codec, @analyzed_at)`).run(values);
  return Number(info.lastInsertRowid);
}

/** 按内容哈希查找已记录文件；文件名不参与判定，只用于候选排序 */
export function findFilesBySha256(sha256: string): MediaFile[] {
  if (!sha256) return [];
  const rows = getDb().prepare('SELECT * FROM media_files WHERE sha256 = ?').all(sha256) as any[];
  return rows.map(rowToFile);
}

export interface ContentCandidate {
  path: string;
  name: string;
  sha256: string;
  analyzedAt: number;
}

/**
 * 按内容哈希在当前库、帧缓存和历史快照里寻找“还在磁盘上”的同内容文件。
 * 用于重扫失效记录前排查文件是否被移到了其它路径：只要找到候选就保留记录并更正路径。
 */
export function findExistingByContent(
  sha256: string,
  excludePaths: Set<string> = new Set(),
): ContentCandidate | null {
  if (!sha256) return null;
  const d = getDb();
  const candidates: ContentCandidate[] = [];
  for (const r of d.prepare('SELECT path, name, sha256, analyzed_at FROM media_files WHERE sha256 = ?').all(sha256) as any[]) {
    candidates.push({ path: r.path, name: r.name, sha256: r.sha256, analyzedAt: r.analyzed_at ?? 0 });
  }
  for (const r of d.prepare('SELECT path, name, sha256, created_at FROM frame_records WHERE sha256 = ?').all(sha256) as any[]) {
    candidates.push({ path: r.path, name: r.name, sha256: r.sha256, analyzedAt: r.created_at ?? 0 });
  }
  for (const s of d.prepare('SELECT payload FROM scan_snapshots').all() as { payload: string }[]) {
    let data: any;
    try { data = JSON.parse(s.payload || '{}'); } catch { continue; }
    for (const f of Array.isArray(data.files) ? data.files : []) {
      if (f?.sha256 === sha256 && typeof f.path === 'string') {
        candidates.push({ path: f.path, name: f.name || path.basename(f.path), sha256, analyzedAt: f.analyzedAt ?? 0 });
      }
    }
  }
  return candidates
    .filter(c => c.path && !excludePaths.has(normalizeFilePath(c.path)) && pathExistsOnDisk(c.path))
    .sort((a, b) => b.analyzedAt - a.analyzedAt)[0] ?? null;
}

function pathExistsOnDisk(p: string): boolean {
  try { return fs.existsSync(p); } catch { return false; }
}

/**
 * 内容完全一致（sha256）且旧路径已经不存在时，把旧记录改到新路径。
 * - 不依赖文件名判断：文件名只在多个内容相同的候选里决定优先更正哪一条；
 * - 旧路径仍存在说明是真实副本，不合并，新增文件照常入库；
 * - 同步更新帧缓存和历史快照里的路径，避免载入旧记录后定位失败。
 */
export function relocateFileByContent(input: {
  sha256: string;
  newPath: string;
  newName: string;
  mtimeMs: number;
  preferName?: string;
  excludeIds?: Set<number>;
}, baseline?: MediaFile[]): (PathRelocation & { file: MediaFile }) | null {
  const d = getDb();
  if (!input.sha256) return null;
  const normalizedNew = normalizeFilePath(input.newPath);
  // 常规扫描会先清空当前文件表；此时传入清空前的基底，仍能识别“同内容换了路径”
  const candidates = (baseline ?? findFilesBySha256(input.sha256))
    .filter(f => !input.excludeIds?.has(f.id))
    .filter(f => normalizeFilePath(f.path) !== normalizedNew)
    .filter(f => !pathExistsOnDisk(f.path))
    .sort((a, b) => {
      const an = input.preferName && a.name === input.preferName ? 1 : 0;
      const bn = input.preferName && b.name === input.preferName ? 1 : 0;
      if (an !== bn) return bn - an;
      return (b.analyzedAt || 0) - (a.analyzedAt || 0);
    });
  if (!candidates.length) return null;
  const target = candidates[0];
  const occupied = d.prepare('SELECT id FROM media_files WHERE path = ?').get(input.newPath) as { id: number } | undefined;
  if (occupied && occupied.id !== target.id) return null;

  const result: PathRelocation = {
    id: target.id, oldPath: target.path, newPath: input.newPath,
    name: input.newName, sha256: input.sha256,
  };
  d.transaction(() => {
    if (!baseline) {
      d.prepare('UPDATE media_files SET path = ?, name = ?, mtime_ms = ?, analyzed_at = ? WHERE id = ?')
        .run(input.newPath, input.newName, Math.round(input.mtimeMs), Date.now(), target.id);
    }
    // 帧记录按 sha256 + 旧路径同步，避免下次扫描按路径判断时仍指向已消失的位置
    d.prepare('UPDATE frame_records SET path = ?, name = ? WHERE sha256 = ? AND path = ?')
      .run(input.newPath, input.newName, input.sha256, target.path);
    // 音频库按路径关联：文件移动时把同一份音频记录迁到新路径，所有引用它的扫描/合并记录一起改键
    const audioOld = normalizeFilePath(target.path);
    const audioNew = normalizeFilePath(input.newPath);
    const audio = d.prepare('SELECT * FROM audio_records WHERE path_key = ?').get(audioOld) as any;
    if (audio) {
      d.prepare('DELETE FROM audio_records WHERE path_key = ?').run(audioOld);
      d.prepare(`INSERT INTO audio_records
        (path_key, path, file_key, signature, bitrate, codec, sample_rate, duration, fingerprints, analyzed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(audioNew, input.newPath, audio.file_key, audio.signature, audio.bitrate, audio.codec,
          audio.sample_rate, audio.duration, audio.fingerprints, audio.analyzed_at);
      d.prepare('UPDATE OR IGNORE audio_snapshot_links SET path_key = ? WHERE path_key = ?').run(audioNew, audioOld);
    }
    // 历史快照仍保存旧路径会让用户载入后定位失败，按文件 id / 旧路径一起修正
    const snaps = d.prepare('SELECT id, payload FROM scan_snapshots').all() as { id: number; payload: string }[];
    for (const s of snaps) {
      let data: any;
      try { data = JSON.parse(s.payload || '{}'); } catch { continue; }
      const files = Array.isArray(data.files) ? data.files : [];
      let changed = false;
      for (const f of files) {
        if (!f) continue;
        const sameId = typeof f.id === 'number' && f.id === target.id;
        const samePath = normalizeFilePath(f.path || '') === normalizeFilePath(target.path);
        if (sameId || samePath) {
          f.path = input.newPath;
          f.name = input.newName;
          changed = true;
        }
      }
      if (changed) d.prepare('UPDATE scan_snapshots SET payload = ? WHERE id = ?').run(JSON.stringify(data), s.id);
    }
  })();
  return { ...result, file: { ...target, path: input.newPath, name: input.newName, mtimeMs: input.mtimeMs } };
}

export function findFrameRecord(fileKey: string, signature: string): FrameRecord | null {
  const r = getDb().prepare('SELECT * FROM frame_records WHERE file_key = ? AND signature = ?').get(fileKey, signature) as any;
  return r ? rowToFrameRecord(r) : null;
}

export function findAnyFrameRecord(fileKey: string): FrameRecord | null {
  const r = getDb().prepare('SELECT * FROM frame_records WHERE file_key = ? ORDER BY created_at DESC LIMIT 1').get(fileKey) as any;
  return r ? rowToFrameRecord(r) : null;
}

export interface FrameRecordInput {
  fileKey: string;
  signature: string;
  path: string;
  name: string;
  kind: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  dataRate: number;
  format: string;
  codec: string;
  sha256: string;
  phash: string;
  dhash: string;
  thumbnail: string;
  frameHashes: string[];
  frameTimes: number[];
  contentStartSec: number;
}

export function upsertFrameRecord(rec: FrameRecordInput): void {
  const d = getDb();
  const values = {
    ...rec,
    frame_hashes: JSON.stringify(rec.frameHashes ?? []),
    frame_times: JSON.stringify(rec.frameTimes ?? []),
    content_start_sec: rec.contentStartSec ?? 0,
    data_rate: rec.dataRate ?? 0,
    created_at: Date.now(),
  };
  d.prepare(`INSERT INTO frame_records
    (file_key, signature, path, name, kind, size, duration, width, height, fps, bitrate, data_rate,
     format, codec, sha256, phash, dhash, thumbnail, frame_hashes, frame_times, content_start_sec, created_at)
    VALUES (@fileKey, @signature, @path, @name, @kind, @size, @duration, @width, @height, @fps, @bitrate, @data_rate,
     @format, @codec, @sha256, @phash, @dhash, @thumbnail, @frame_hashes, @frame_times, @content_start_sec, @created_at)
    ON CONFLICT(file_key, signature) DO UPDATE SET
      path=excluded.path, name=excluded.name, size=excluded.size, duration=excluded.duration,
      width=excluded.width, height=excluded.height, fps=excluded.fps, bitrate=excluded.bitrate,
      data_rate=excluded.data_rate, format=excluded.format, codec=excluded.codec, sha256=excluded.sha256,
      phash=excluded.phash, dhash=excluded.dhash, thumbnail=excluded.thumbnail,
      frame_hashes=excluded.frame_hashes, frame_times=excluded.frame_times,
      content_start_sec=excluded.content_start_sec, created_at=excluded.created_at`).run(values);
}

export function getAllFrameRecords(): FrameRecord[] {
  const rows = getDb().prepare('SELECT * FROM frame_records ORDER BY created_at DESC').all() as any[];
  return rows.map(rowToFrameRecord);
}

/** 路径归一：Windows 下盘符大小写/斜杠写法不同也视为同一文件 */
export function normalizeFilePath(p: string): string {
  return (p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 数据库中“已记录过”的文件路径集合（归一化后），用于增量扫描跳过。
 * 来源包含两部分：
 * 1. frame_records —— 所有曾做过指纹分析的文件（持久缓存，clearAll 不会清除）
 * 2. scan_snapshots.payload.files —— 历史扫描记录里的文件（含导入的备份、路径重映射后的结果）
 */
export function getRecordedFilePaths(): Set<string> {
  const set = new Set<string>();
  const d = getDb();
  for (const r of d.prepare('SELECT path FROM frame_records').all() as { path: string }[]) {
    if (r.path) set.add(normalizeFilePath(r.path));
  }
  for (const r of d.prepare('SELECT payload FROM scan_snapshots').all() as { payload: string }[]) {
    try {
      const data = JSON.parse(r.payload || '{}');
      for (const f of (data.files ?? [])) {
        if (f?.path) set.add(normalizeFilePath(f.path));
      }
    } catch { /* 跳过损坏的记录 */ }
  }
  return set;
}

function rowToPersonRecord(r: any): PersonRecord {
  return {
    id: r.id, fileId: r.file_id, snapshotId: r.snapshot_id ?? 0,
    fileKey: r.file_key, signature: r.signature,
    detectType: r.detect_type as DetectType, timeSec: r.time_sec ?? 0,
    bbox: parseNumbers(r.bbox), embedding: parseNumbers(r.embedding),
    motion: parseNumbers(r.motion), confidence: r.confidence ?? 0,
    clusterId: r.cluster_id ?? 0, createdAt: r.created_at,
  };
}

export interface PersonRecordInput {
  fileId: number;
  fileKey: string;
  signature: string;
  detectType: DetectType;
  timeSec: number;
  bbox: number[];
  embedding: number[];
  motion: number[];
  confidence: number;
  clusterId?: number;
}

/** 写入一条人物分析记录（可持久保存，下次扫描直接复用比对） */
export function insertPersonRecord(rec: PersonRecordInput): number {
  const info = getDb().prepare(`INSERT INTO person_records
    (file_id, snapshot_id, file_key, signature, detect_type, time_sec, bbox, embedding, motion, confidence, cluster_id, created_at)
    VALUES (@fileId, @snapshotId, @fileKey, @signature, @detectType, @timeSec, @bbox, @embedding, @motion, @confidence, @clusterId, @createdAt)`)
    .run({
      ...rec,
      snapshotId: activeSnapshotId,
      bbox: JSON.stringify(rec.bbox ?? []),
      embedding: JSON.stringify(rec.embedding ?? []),
      motion: JSON.stringify(rec.motion ?? []),
      clusterId: rec.clusterId ?? 0,
      createdAt: Date.now(),
    });
  return Number(info.lastInsertRowid);
}

/** 命中缓存：按文件键 + 分析签名取回已有记录，免于重新跑模型 */
export function findPersonRecords(fileKey: string, signature: string): PersonRecord[] {
  const rows = getDb().prepare(
    'SELECT * FROM person_records WHERE file_key = ? AND signature = ? ORDER BY detect_type, time_sec',
  ).all(fileKey, signature) as any[];
  return rows.map(rowToPersonRecord);
}

export function getAllPersonRecords(): PersonRecord[] {
  const rows = getDb().prepare('SELECT * FROM person_records ORDER BY created_at DESC').all() as any[];
  return rows.map(rowToPersonRecord);
}

export function clearPersonRecordsForFile(fileId: number): void {
  getDb().prepare('DELETE FROM person_records WHERE file_id = ?').run(fileId);
}

export function updatePersonCluster(id: number, clusterId: number): void {
  getDb().prepare('UPDATE person_records SET cluster_id = ? WHERE id = ?').run(clusterId, id);
}

export function updatePersonMotion(id: number, motion: number[]): void {
  getDb().prepare('UPDATE person_records SET motion = ? WHERE id = ?')
    .run(JSON.stringify(motion || []), id);
}

export function getScanStats(): ScanStats {
  const d = getDb();
  const count = (table: string) => (d.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    files: count('media_files'),
    frameRecords: count('frame_records'),
    personRecords: count('person_records'),
    audioRecords: count('audio_records'),
    groups: count('groups'),
    dbPath: path.join(app.getPath('userData'), 'mediadedup.db'),
  };
}

export function getAllFiles(): MediaFile[] {
  const rows = getDb().prepare('SELECT * FROM media_files').all() as any[];
  return rows.map(rowToFile);
}

export function getFileById(id: number): MediaFile | undefined {
  const r = getDb().prepare('SELECT * FROM media_files WHERE id = ?').get(id) as any;
  return r ? rowToFile(r) : undefined;
}

/** 按路径查找当前库中的记录（归一化匹配），用于判断同内容候选路径是否已被真实记录占用 */
export function findFileByPath(filePath: string): MediaFile | undefined {
  const key = normalizeFilePath(filePath);
  const rows = getDb().prepare('SELECT * FROM media_files').all() as any[];
  const hit = rows.find(r => normalizeFilePath(r.path) === key);
  return hit ? rowToFile(hit) : undefined;
}

export function getFilesByIds(ids: number[]): MediaFile[] {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = getDb().prepare(`SELECT * FROM media_files WHERE id IN (${placeholders})`).all(...ids) as any[];
  return rows.map(rowToFile);
}

export function deleteFilesByPaths(paths: string[]): void {
  if (!paths.length) return;
  const d = getDb();
  const stmt = d.prepare('DELETE FROM media_files WHERE path = ?');
  const stmtPerson = d.prepare('DELETE FROM person_records WHERE file_id IN (SELECT id FROM media_files WHERE path = ?)');
  d.transaction((items: string[]) => {
    for (const p of items) { stmtPerson.run(p); stmt.run(p); }
  })(paths);
  d.exec('DELETE FROM groups');
}

/**
 * 移除已确认失效的文件路径及其全部派生记录。
 * - 只删当前库/缓存/音频库中该路径的数据，不碰磁盘文件；
 * - 同步清理所有快照 payload 里的失效文件、分组成员和人物记录；
 * - 返回实际从当前文件表移除的条数。
 */
export function removeStaleFileRecords(paths: string[]): number {
  if (!paths.length) return 0;
  const d = getDb();
  const keys = new Set(paths.map(normalizeFilePath));
  const staleIds = new Set<number>();
  for (const r of d.prepare('SELECT id, path FROM media_files').all() as { id: number; path: string }[]) {
    if (keys.has(normalizeFilePath(r.path))) staleIds.add(r.id);
  }
  const snapshots = d.prepare('SELECT id, payload FROM scan_snapshots').all() as { id: number; payload: string }[];
  const parsed = snapshots.map(s => {
    let data: any;
    try { data = JSON.parse(s.payload || '{}'); } catch { return { id: s.id, data: null }; }
    for (const f of Array.isArray(data.files) ? data.files : []) {
      if (f && keys.has(normalizeFilePath(f.path || '')) && typeof f.id === 'number') staleIds.add(f.id);
    }
    return { id: s.id, data };
  });

  d.transaction(() => {
    const delPerson = d.prepare('DELETE FROM person_records WHERE file_id = ?');
    for (const id of staleIds) delPerson.run(id);
    const delFrame = d.prepare('DELETE FROM frame_records WHERE path = ?');
    const delAudioLink = d.prepare('DELETE FROM audio_snapshot_links WHERE path_key = ?');
    const delAudio = d.prepare('DELETE FROM audio_records WHERE path_key = ?');
    const delFile = d.prepare('DELETE FROM media_files WHERE path = ?');
    for (const p of paths) {
      const key = normalizeFilePath(p);
      delFrame.run(p);
      delAudioLink.run(key);
      delAudio.run(key);
      delFile.run(p);
    }
    d.prepare('DELETE FROM groups').run();

    // 音频相似分组是独立表，成员按 file id 引用；移除指向被删文件的幽灵成员，
    // 组内不足 2 人时整组删除，代表失效则换用首个存活成员。
    const audioGroups = d.prepare('SELECT id, members, representative_id FROM audio_groups').all() as {
      id: number; members: string; representative_id: number;
    }[];
    const delAudioGroup = d.prepare('DELETE FROM audio_groups WHERE id = ?');
    const updAudioGroup = d.prepare('UPDATE audio_groups SET members = ?, representative_id = ? WHERE id = ?');
    for (const g of audioGroups) {
      let members: number[] = [];
      try { members = JSON.parse(g.members || '[]'); } catch { /* 损坏数据按空组处理 */ }
      const kept = members.filter(id => !staleIds.has(id));
      if (kept.length === members.length) continue;
      if (kept.length < 2) { delAudioGroup.run(g.id); continue; }
      const rep = kept.includes(g.representative_id) ? g.representative_id : kept[0];
      updAudioGroup.run(JSON.stringify(kept), rep, g.id);
    }

    const updateSnap = d.prepare('UPDATE scan_snapshots SET payload = ? WHERE id = ?');
    for (const s of parsed) {
      if (!s.data) continue;
      const files = Array.isArray(s.data.files) ? s.data.files : [];
      const kept = files.filter((f: any) => f && !keys.has(normalizeFilePath(f.path || '')));
      const filterMembers = (list: any) => Array.isArray(list)
        ? list.map(g => ({ ...g, members: (g.members ?? []).filter((id: number) => !staleIds.has(id)) }))
            .filter((g: any) => (g.members ?? []).length > 0)
        : [];
      s.data.files = kept;
      s.data.groups = filterMembers(s.data.groups);
      s.data.personGroups = filterMembers(s.data.personGroups);
      if (Array.isArray(s.data.personRecords)) {
        s.data.personRecords = s.data.personRecords.filter((p: any) => !staleIds.has(p.fileId));
      }
      updateSnap.run(JSON.stringify(s.data), s.id);
    }
  })();
  return staleIds.size;
}

export function saveGroups(groups: Omit<MediaGroup, 'id' | 'createdAt'>[]): void {
  const d = getDb();
  const stmt = d.prepare(`INSERT INTO groups (kind, label, score, members, representative_id, created_at)
    VALUES (@kind, @label, @score, @members, @representativeId, @createdAt)`);
  const tx = d.transaction((items: typeof groups) => {
    d.prepare('DELETE FROM groups').run();
    for (const g of items) {
      stmt.run({ ...g, members: JSON.stringify(g.members), createdAt: Date.now() });
    }
  });
  tx(groups);
}

export function getAllGroups(): MediaGroup[] {
  const rows = getDb().prepare('SELECT * FROM groups ORDER BY score DESC').all() as any[];
  return rows.map(r => ({
    id: r.id, kind: r.kind, label: r.label, score: r.score,
    members: JSON.parse(r.members), representativeId: r.representative_id,
    createdAt: r.created_at,
  }));
}

function rowToSnapshot(r: any): ScanSnapshot {
  let personGroupCount = 0, personRecordCount = 0;
  try {
    const data = JSON.parse(r.payload || '{}');
    personGroupCount = (data.personGroups ?? []).length;
    personRecordCount = (data.personRecords ?? []).length;
  } catch { /* ignore */ }
  const roots = parseArray(r.roots);
  return {
    id: r.id, name: r.name, root: r.root,
    roots: roots.length ? roots : (r.root ? [r.root] : []),
    note: r.note ?? '', ignoredRoots: parseArray(r.ignored_roots),
    createdAt: r.created_at,
    fileCount: r.file_count ?? 0, groupCount: r.group_count ?? 0,
    personGroupCount, personRecordCount,
    // 旧版本没有标记字段，按合并时自动写入的备注前缀识别历史合并记录
    isMerged: !!(r.is_merged ?? String(r.note ?? '').startsWith('合并')),
    sourceSnapshotIds: parseNumbers(r.source_ids),
  };
}

function snapshotPayload(
  files: MediaFile[],
  groups: Array<Omit<MediaGroup, 'id' | 'createdAt'> | MediaGroup>,
  personGroups: Array<Omit<MediaGroup, 'id' | 'createdAt'> | MediaGroup>,
  personRecords: PersonRecord[],
  roots: string[] = [], note = '', ignoredRoots: string[] = [],
): string {
  return JSON.stringify({ files, groups, personGroups, personRecords, roots, note, ignoredRoots });
}

/** 每次扫描完成后保存一份文件+分组快照，命名为 文件名_日期_时间 */
export function insertScanSnapshot(
  name: string, root: string, files: MediaFile[], groups: MediaGroup[],
  personGroups: MediaGroup[] = [], personRecords: PersonRecord[] = [],
  roots: string[] = [], note = '', ignoredRoots: string[] = [],
  createdAt = Date.now(),
): ScanSnapshot {
  const now = createdAt;
  const allRoots = roots.length ? roots : (root ? [root] : []);
  const payload = snapshotPayload(files, groups, personGroups, personRecords, allRoots, note, ignoredRoots);
  const info = getDb().prepare(`INSERT INTO scan_snapshots
    (name, root, roots, note, ignored_roots, created_at, file_count, group_count, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(name, root, JSON.stringify(allRoots), note, JSON.stringify(ignoredRoots),
      now, files.length, groups.length, payload);
  const id = Number(info.lastInsertRowid);
  // 音频分析库只按路径建立关联，不写入快照 payload
  linkAudioRecordsToSnapshot(id, files.map(f => f.path));
  if (personRecords.length) {
    // 写回时把人物记录绑定到新快照 ID，导入/合并后载入记录仍能看到对应人物分组
    const bound = personRecords.map(r => ({ ...r, snapshotId: id }));
    getDb().prepare('UPDATE scan_snapshots SET payload = ? WHERE id = ?')
      .run(snapshotPayload(files, groups, personGroups, bound, allRoots, note, ignoredRoots), id);
  }
  return {
    id, name, root, roots: allRoots, note, ignoredRoots,
    createdAt: now, fileCount: files.length, groupCount: groups.length,
    personGroupCount: personGroups.length, personRecordCount: personRecords.length,
  };
}

export function getAllScanSnapshots(): ScanSnapshot[] {
  const rows = getDb().prepare('SELECT * FROM scan_snapshots ORDER BY created_at DESC').all() as any[];
  return rows.map(rowToSnapshot);
}

export function getScanSnapshot(id: number): ScanSnapshotDetail | null {
  const r = getDb().prepare('SELECT * FROM scan_snapshots WHERE id = ?').get(id) as any;
  if (!r) return null;
  try {
    const data = JSON.parse(r.payload || '{}');
    return {
      ...rowToSnapshot(r),
      files: data.files ?? [], groups: data.groups ?? [],
      personGroups: data.personGroups ?? [], personRecords: data.personRecords ?? [],
      roots: data.roots ?? rowToSnapshot(r).roots, note: data.note ?? r.note ?? '',
      ignoredRoots: data.ignoredRoots ?? rowToSnapshot(r).ignoredRoots,
    };
  } catch {
    return null;
  }
}

/** 标记一条记录为合并结果，并记录来源记录 ID */
export function setSnapshotMergeInfo(id: number, sourceIds: number[]): void {
  getDb().prepare('UPDATE scan_snapshots SET is_merged = 1, source_ids = ? WHERE id = ?')
    .run(JSON.stringify(sourceIds ?? []), id);
}

/** 合并记录自动同步：只改写载荷与统计，不改动名称、创建时间和合并来源标记 */
export function updateSnapshotPayload(id: number, data: {
  files: MediaFile[];
  groups: MediaGroup[];
  personGroups: MediaGroup[];
  personRecords: PersonRecord[];
  roots: string[];
  note: string;
  ignoredRoots: string[];
}): void {
  const payload = snapshotPayload(
    data.files, data.groups, data.personGroups, data.personRecords,
    data.roots, data.note, data.ignoredRoots,
  );
  getDb().prepare(`UPDATE scan_snapshots
    SET root = ?, roots = ?, note = ?, ignored_roots = ?, file_count = ?, group_count = ?, payload = ?
    WHERE id = ?`)
    .run(data.roots[0] ?? '', JSON.stringify(data.roots), data.note,
      JSON.stringify(data.ignoredRoots), data.files.length,
      data.groups.length + data.personGroups.length, payload, id);
  linkAudioRecordsToSnapshot(id, data.files.map(f => f.path));
}

function normalizePathPrefix(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 把旧路径前缀换成新前缀；路径不在旧前缀下时返回 null（保持原样） */
function remapPathPrefix(filePath: string, oldPrefix: string, newPrefix: string): string | null {
  if (!filePath || !oldPrefix || !newPrefix) return null;
  const np = normalizePathPrefix(filePath);
  const no = normalizePathPrefix(oldPrefix);
  const nn = normalizePathPrefix(newPrefix);
  if (!no || !nn || no.toLowerCase() === nn.toLowerCase()) return null;
  if (np.toLowerCase() === no.toLowerCase()) {
    return newPrefix.includes('\\') ? nn.replace(/\//g, '\\') : nn;
  }
  const prefix = `${no}/`.toLowerCase();
  if (!np.toLowerCase().startsWith(prefix)) return null;
  const rest = np.slice(no.length + 1);
  const out = `${nn}/${rest}`;
  return newPrefix.includes('\\') ? out.replace(/\//g, '\\') : out;
}

export interface SnapshotRootStatus {
  path: string;
  exists: boolean;
  ignored: boolean;
  fileCount: number;
}

/** 只检查每条主文件夹是否还在（忽略子文件状态），用于载入前提示变更/忽略 */
export function inspectSnapshotPaths(id: number): { roots: SnapshotRootStatus[] } | null {
  const snap = getScanSnapshot(id);
  if (!snap) return null;
  const ignored = new Set(snap.ignoredRoots.map(normalizePathPrefix));
  return {
    roots: snap.roots.map(root => {
      let exists = false;
      try { exists = fs.statSync(root).isDirectory(); } catch { exists = false; }
      const prefix = normalizePathPrefix(root) + '/';
      const fileCount = snap.files.filter(f => normalizePathPrefix(f.path).startsWith(prefix)).length;
      return { path: root, exists, ignored: ignored.has(normalizePathPrefix(root)), fileCount };
    }),
  };
}

export interface RemapSnapshotResult {
  changed: number;
  total: number;
  root: string;
  roots: string[];
}

/** 变更某条主路径：只改路径，分组与人物绑定保持不变 */
export function remapSnapshotPaths(id: number, oldPrefix: string, newPrefix: string): RemapSnapshotResult | null {
  const snap = getScanSnapshot(id);
  if (!snap) return null;
  if (!newPrefix.trim()) throw new Error('新路径不能为空');
  if (!fs.existsSync(newPrefix)) throw new Error(`新路径不存在或未挂载：${newPrefix}`);
  let changed = 0;
  const files = snap.files.map(f => {
    const np = remapPathPrefix(f.path, oldPrefix, newPrefix);
    if (!np) return f;
    changed++;
    return { ...f, path: np, name: np.split(/[\\/]/).pop() || f.name };
  });
  const roots = snap.roots.map(r => remapPathPrefix(r, oldPrefix, newPrefix) ?? r);
  const root = remapPathPrefix(snap.root, oldPrefix, newPrefix) ?? snap.root;
  const ignoredRoots = snap.ignoredRoots.map(r => remapPathPrefix(r, oldPrefix, newPrefix) ?? r);
  const note = snap.note.split(oldPrefix).join(newPrefix);
  const payload = snapshotPayload(files, snap.groups, snap.personGroups, snap.personRecords, roots, note, ignoredRoots);
  getDb().prepare('UPDATE scan_snapshots SET root = ?, roots = ?, note = ?, ignored_roots = ?, payload = ? WHERE id = ?')
    .run(root, JSON.stringify(roots), note, JSON.stringify(ignoredRoots), payload, id);
  return { changed, total: files.length, root, roots };
}

/** 忽略某条主路径：保留备注，后续载入不再需要该路径下的数据 */
export function ignoreSnapshotRoot(id: number, rootPath: string, note: string): RemapSnapshotResult | null {
  const snap = getScanSnapshot(id);
  if (!snap) return null;
  const norm = normalizePathPrefix(rootPath);
  const ignoredRoots = Array.from(new Set([...snap.ignoredRoots, rootPath]));
  // 备注追加而非覆盖，保留最初的扫描路径列表
  const finalNote = snap.note
    ? `${snap.note}\n[已忽略] ${rootPath}：${note || '已删除'}`
    : `[已忽略] ${rootPath}：${note || '已删除'}`;
  const files = snap.files.filter(f => !normalizePathPrefix(f.path).startsWith(norm + '/'));
  const keptIds = new Set(files.map(f => f.id));
  const filterGroup = (g: MediaGroup) => {
    const members = g.members.filter(m => keptIds.has(m));
    return { ...g, members, representativeId: members.includes(g.representativeId) ? g.representativeId : members[0] };
  };
  const groups = snap.groups.map(filterGroup).filter(g => g.members.length >= 2);
  const personGroups = snap.personGroups.map(filterGroup).filter(g => g.members.length >= 2);
  const personRecords = snap.personRecords.filter(p => keptIds.has(p.fileId));
  const payload = snapshotPayload(files, groups, personGroups, personRecords, snap.roots, finalNote, ignoredRoots);
  getDb().prepare('UPDATE scan_snapshots SET note = ?, ignored_roots = ?, file_count = ?, group_count = ?, payload = ? WHERE id = ?')
    .run(finalNote, JSON.stringify(ignoredRoots), files.length, groups.length, payload, id);
  return { changed: snap.files.length - files.length, total: snap.files.length, root: snap.root, roots: snap.roots };
}

export function deleteScanSnapshot(id: number): void {
  const d = getDb();
  d.transaction(() => {
    deleteAudioLinksForSnapshot(id);
    clearAudioAnalysisProgress(id);
    d.prepare('DELETE FROM scan_snapshots WHERE id = ?').run(id);
  })();
}

/** 批量删除扫描记录；只删关联，共享的音频分析记录保留 */
export function deleteScanSnapshots(ids: number[]): void {
  if (!ids.length) return;
  const d = getDb();
  const stmt = d.prepare('DELETE FROM scan_snapshots WHERE id = ?');
  d.transaction((items: number[]) => {
    for (const id of items) {
      deleteAudioLinksForSnapshot(id);
      clearAudioAnalysisProgress(id);
      stmt.run(id);
    }
  })(ids);
}

/** 重命名扫描记录 */
export function renameScanSnapshot(id: number, name: string): ScanSnapshot | null {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('记录名称不能为空');
  const d = getDb();
  const info = d.prepare('UPDATE scan_snapshots SET name = ? WHERE id = ?').run(clean, id);
  if (!info.changes) return null;
  return rowToSnapshot(d.prepare('SELECT * FROM scan_snapshots WHERE id = ?').get(id) as any);
}

/** 合并同目录重复扫描：更新已有记录的名称/时间/内容，并清空其旧人物绑定 */
export function updateScanSnapshot(
  id: number, name: string, files: MediaFile[], groups: MediaGroup[],
  personGroups: MediaGroup[] = [], personRecords: PersonRecord[] = [],
  roots: string[] = [], note = '',
): ScanSnapshot | null {
  const existing = getDb().prepare('SELECT id FROM scan_snapshots WHERE id = ?').get(id) as { id: number } | undefined;
  if (!existing) return null;
  const prev = getScanSnapshot(id);
  const createdAt = Date.now();
  const allRoots = roots.length ? roots : (prev?.roots ?? []);
  const finalNote = note || prev?.note || '';
  const ignoredRoots = prev?.ignoredRoots ?? [];
  const payload = snapshotPayload(files, groups, personGroups, personRecords, allRoots, finalNote, ignoredRoots);
  getDb().prepare(`UPDATE scan_snapshots
    SET name = ?, root = ?, roots = ?, note = ?, created_at = ?, file_count = ?, group_count = ?, payload = ?
    WHERE id = ?`)
    .run(name, allRoots[0] ?? '', JSON.stringify(allRoots), finalNote,
      createdAt, files.length, groups.length, payload, id);
  linkAudioRecordsToSnapshot(id, files.map(f => f.path));
  clearPersonRecordsForSnapshot(id);
  setActiveSnapshot(id);
  return {
    id, name, root: allRoots[0] ?? '', roots: allRoots, note: finalNote, ignoredRoots, createdAt,
    fileCount: files.length, groupCount: groups.length,
    personGroupCount: personGroups.length, personRecordCount: personRecords.length,
  };
}

/** 人物分析结果写回当前绑定的扫描记录 */
export function updateSnapshotPersonData(
  id: number, personGroups: Omit<MediaGroup, 'id' | 'createdAt'>[], personRecords: PersonRecord[],
): void {
  const snap = getScanSnapshot(id);
  if (!snap) return;
  const payload = snapshotPayload(snap.files, snap.groups, personGroups, personRecords,
    snap.roots, snap.note, snap.ignoredRoots);
  getDb().prepare(`UPDATE scan_snapshots
    SET group_count = ?, payload = ? WHERE id = ?`)
    .run(snap.groups.length + personGroups.length, payload, id);
}

export function clearPersonRecordsForSnapshot(snapshotId: number): void {
  getDb().prepare('DELETE FROM person_records WHERE snapshot_id = ?').run(snapshotId);
}

export function getPersonRecordsForSnapshot(snapshotId: number): PersonRecord[] {
  const rows = getDb().prepare('SELECT * FROM person_records WHERE snapshot_id = ? ORDER BY time_sec').all(snapshotId) as any[];
  return rows.map(rowToPersonRecord);
}

/** 导出多条扫描记录绑定的人物数据库记录 */
export function getPersonRecordsBySnapshotIds(ids: number[]): PersonRecord[] {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = getDb().prepare(
    `SELECT * FROM person_records WHERE snapshot_id IN (${placeholders}) ORDER BY snapshot_id, file_id, time_sec`,
  ).all(...ids) as any[];
  return rows.map(rowToPersonRecord);
}

/** 导入备份中的人物记录，并重新绑定到新快照 ID */
export function insertImportedPersonRecords(snapshotId: number, records: PersonRecord[]): number {
  const d = getDb();
  const stmt = d.prepare(`INSERT INTO person_records
    (file_id, snapshot_id, file_key, signature, detect_type, time_sec, bbox, embedding, motion, confidence, cluster_id, created_at)
    VALUES (@fileId, @snapshotId, @fileKey, @signature, @detectType, @timeSec, @bbox, @embedding, @motion, @confidence, @clusterId, @createdAt)`);
  d.transaction((items: PersonRecord[]) => {
    d.prepare('DELETE FROM person_records WHERE snapshot_id = ?').run(snapshotId);
    for (const r of items) {
      stmt.run({
        fileId: r.fileId,
        snapshotId,
        fileKey: r.fileKey || '',
        signature: r.signature || '',
        detectType: r.detectType || 'none',
        timeSec: r.timeSec ?? 0,
        bbox: JSON.stringify(r.bbox ?? []),
        embedding: JSON.stringify(r.embedding ?? []),
        motion: JSON.stringify(r.motion ?? []),
        confidence: r.confidence ?? 0,
        clusterId: r.clusterId ?? 0,
        createdAt: r.createdAt || Date.now(),
      });
    }
  })(records);
  return records.length;
}

/** 用指定数据替换当前文件/分组/人物记录（显式 ID，保证成员引用不丢） */
export function replaceCurrentData(
  files: MediaFile[], groups: MediaGroup[], personRecords: PersonRecord[] = [],
): void {
  const d = getDb();
  d.transaction(() => {
    d.exec('DELETE FROM groups; DELETE FROM media_files; DELETE FROM person_records;');
    const insertFile = d.prepare(`INSERT INTO media_files
      (id, path, name, kind, size, mtime_ms, width, height, duration, sha256, phash, dhash, thumbnail,
       frame_hashes, frame_times, content_start_sec, fps, bitrate, data_rate, format, codec, analyzed_at)
      VALUES (@id, @path, @name, @kind, @size, @mtimeMs, @width, @height, @duration, @sha256, @phash, @dhash,
       @thumbnail, @frameHashes, @frameTimes, @contentStartSec, @fps, @bitrate, @dataRate, @format, @codec, @analyzedAt)`);
    for (const f of files) {
      insertFile.run({
        ...f,
        frameHashes: JSON.stringify(f.frameHashes ?? []),
        frameTimes: JSON.stringify(f.frameTimes ?? []),
        contentStartSec: f.contentStartSec ?? 0,
        analyzedAt: f.analyzedAt || Date.now(),
      });
    }
    const insertGroup = d.prepare(`INSERT INTO groups
      (id, kind, label, score, members, representative_id, created_at)
      VALUES (@id, @kind, @label, @score, @members, @representativeId, @createdAt)`);
    for (const g of groups) {
      insertGroup.run({ ...g, members: JSON.stringify(g.members ?? []), createdAt: g.createdAt || Date.now() });
    }
    const insertPerson = d.prepare(`INSERT INTO person_records
      (id, file_id, snapshot_id, file_key, signature, detect_type, time_sec, bbox, embedding, motion, confidence, cluster_id, created_at)
      VALUES (@id, @fileId, @snapshotId, @fileKey, @signature, @detectType, @timeSec, @bbox, @embedding, @motion, @confidence, @clusterId, @createdAt)`);
    for (const p of personRecords) {
      insertPerson.run({
        ...p,
        snapshotId: p.snapshotId ?? 0,
        bbox: JSON.stringify(p.bbox ?? []),
        embedding: JSON.stringify(p.embedding ?? []),
        motion: JSON.stringify(p.motion ?? []),
        clusterId: p.clusterId ?? 0,
        createdAt: p.createdAt || Date.now(),
      });
    }
  })();
}

/** 把某次扫描快照恢复为当前结果（保留原文件/分组 ID，成员引用不变） */
export function restoreScanSnapshot(id: number): ScanSnapshotDetail | null {
  const snap = getScanSnapshot(id);
  if (!snap) return null;
  const d = getDb();
  d.transaction(() => {
    d.exec('DELETE FROM groups; DELETE FROM media_files;');
    const insertFile = d.prepare(`INSERT INTO media_files
      (id, path, name, kind, size, mtime_ms, width, height, duration, sha256, phash, dhash, thumbnail,
       frame_hashes, frame_times, content_start_sec, fps, bitrate, data_rate, format, codec, analyzed_at)
      VALUES (@id, @path, @name, @kind, @size, @mtimeMs, @width, @height, @duration, @sha256, @phash, @dhash,
       @thumbnail, @frameHashes, @frameTimes, @contentStartSec, @fps, @bitrate, @dataRate, @format, @codec, @analyzedAt)`);
    for (const f of snap.files) {
      insertFile.run({
        ...f,
        frameHashes: JSON.stringify(f.frameHashes ?? []),
        frameTimes: JSON.stringify(f.frameTimes ?? []),
        contentStartSec: f.contentStartSec ?? 0,
        analyzedAt: f.analyzedAt || Date.now(),
      });
    }
    const insertGroup = d.prepare(`INSERT INTO groups
      (id, kind, label, score, members, representative_id, created_at)
      VALUES (@id, @kind, @label, @score, @members, @representativeId, @createdAt)`);
    for (const g of snap.groups) {
      insertGroup.run({ ...g, members: JSON.stringify(g.members ?? []), createdAt: g.createdAt || Date.now() });
    }
  })();
  return snap;
}

export function insertMoveRecord(rec: Omit<MoveRecord, 'id'>): void {
  getDb().prepare(`INSERT INTO move_log (batch_id, source_path, target_path, sha256, moved_at, overwritten)
    VALUES (@batchId, @sourcePath, @targetPath, @sha256, @movedAt, @overwritten)`)
    .run({ ...rec, overwritten: rec.overwritten ?? 0 });
}

export function getAllMoveRecords(): MoveRecord[] {
  const rows = getDb().prepare('SELECT * FROM move_log ORDER BY id DESC').all() as any[];
  return rows.map(r => ({
    id: r.id, batchId: r.batch_id, sourcePath: r.source_path,
    targetPath: r.target_path, sha256: r.sha256, movedAt: r.moved_at,
    overwritten: r.overwritten ?? 0,
  }));
}

export function deleteMoveRecordsByBatch(batchId: string): void {
  getDb().prepare('DELETE FROM move_log WHERE batch_id = ?').run(batchId);
}

export function insertDeleteRecord(rec: Omit<DeleteRecord, 'id'>): void {
  getDb().prepare(`INSERT INTO delete_log (batch_id, path, name, sha256, deleted_at)
    VALUES (@batchId, @path, @name, @sha256, @deletedAt)`).run(rec);
}

export function getAllDeleteRecords(): DeleteRecord[] {
  const rows = getDb().prepare('SELECT * FROM delete_log ORDER BY id DESC').all() as any[];
  return rows.map(r => ({
    id: r.id, batchId: r.batch_id, path: r.path, name: r.name,
    sha256: r.sha256, deletedAt: r.deleted_at,
  }));
}
