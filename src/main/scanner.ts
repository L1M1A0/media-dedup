import * as fs from 'fs';
import * as path from 'path';
import type { MediaKind, MediaFile, PathRelocation, ScanOptions, ScanProgress, ScanResult, FrameRecord } from '../shared/types';
import { sha256File, computeHashes } from './fingerprint';
import { probeVideoMeta, extractThumbnail } from './video';
import { AUDIO_SIGNATURE, probeAudioStream, computeAudioFingerprint } from './audio';
import {
  upsertFile, clearAll, findFrameRecord, findAnyFrameRecord, upsertFrameRecord,
  relocateFileByContent, normalizeFilePath, getAllFiles,
  findAudioRecordByPath, upsertAudioRecord, audioPathKey,
} from './db';
import type { FrameRecordInput } from './db';

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.avif', '.heic', '.heif']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm', '.wmv', '.flv', '.ts']);

let cancelRequested = false;
export function requestCancel(): void { cancelRequested = true; }
export function resetCancel(): void { cancelRequested = false; }
export function isCancelled(): boolean { return cancelRequested; }

export interface FoundFile {
  path: string;
  name: string;
  kind: MediaKind;
  size: number;
  mtimeMs: number;
}

export function enumerateFiles(root: string, options: ScanOptions): FoundFile[] {
  const results: FoundFile[] = [];
  const walk = (dir: string) => {
    if (cancelRequested) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (cancelRequested) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (options.recursive) walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const kind: MediaKind | null = IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : null;
        if (!kind) continue;
        if (kind === 'image' && !options.includeImages) continue;
        if (kind === 'video' && !options.includeVideos) continue;
        try {
          const stat = fs.statSync(full);
          results.push({ path: full, name: entry.name, kind, size: stat.size, mtimeMs: stat.mtimeMs });
        } catch { /* ignore unreadable */ }
      }
    }
  };
  walk(root);
  return results;
}

function fileKeyOf(f: FoundFile): string {
  return `${f.kind}|${f.size}|${Math.round(f.mtimeMs)}`;
}

const FRAME_ALGO_PREFIX = 'hv2';

function signatureOf(options: ScanOptions): string {
  // hv2：候选帧从 96x96 带黑边改为保持宽高比，帧哈希算法变化，旧缓存需失效
  return `${FRAME_ALGO_PREFIX}|si=${options.skipIntro ? 1 : 0}|sf=${options.sampleFrames}|ts=${options.thumbnailSize}`;
}

function recordToInput(rec: FrameRecord, f: FoundFile): FrameRecordInput {
  return {
    fileKey: rec.fileKey, signature: rec.signature, path: f.path, name: f.name, kind: f.kind,
    size: rec.size, duration: rec.duration, width: rec.width, height: rec.height,
    fps: rec.fps, bitrate: rec.bitrate, dataRate: rec.dataRate,
    format: rec.format, codec: rec.codec, sha256: rec.sha256,
    phash: rec.phash, dhash: rec.dhash, thumbnail: rec.thumbnail,
    frameHashes: rec.frameHashes, frameTimes: rec.frameTimes, contentStartSec: rec.contentStartSec,
  };
}

/** 已记录文件转为帧缓存输入，路径更正后复用全部内容指纹 */
function fileToFrameInput(file: MediaFile, fileKey: string, signature: string, f: FoundFile): FrameRecordInput {
  return {
    fileKey, signature, path: f.path, name: f.name, kind: file.kind,
    size: file.size, duration: file.duration, width: file.width, height: file.height,
    fps: file.fps, bitrate: file.bitrate, dataRate: file.dataRate,
    format: file.format || path.extname(f.name).slice(1).toLowerCase(),
    codec: file.codec, sha256: file.sha256, phash: file.phash, dhash: file.dhash,
    thumbnail: file.thumbnail, frameHashes: file.frameHashes, frameTimes: file.frameTimes,
    contentStartSec: file.contentStartSec,
  };
}

interface ProcessContext {
  /** 常规扫描清空当前表后，用清空前的基底识别“原路径 → 新路径” */
  baseline?: MediaFile[];
  /** 已被其它并发任务更正的记录 id，避免同内容多个新路径反复改同一条历史记录 */
  relocatedIds: Set<number>;
  onRelocated?: (r: PathRelocation) => void;
}

type ProcessOutcome = { reused: number; scanned: number; failed: number; relocated: number; audio: number };

/** 音轨分析与内容指纹分开：有音轨才入库，按路径缓存，失败不影响图片/视频主体扫描 */
async function ensureAudioRecord(f: FoundFile, options: ScanOptions): Promise<number> {
  if (f.kind !== 'video' || !options.analyzeAudio || cancelRequested) return 0;
  const fileKey = fileKeyOf(f);
  const existing = findAudioRecordByPath(f.path);
  if (existing && existing.signature === AUDIO_SIGNATURE && existing.fileKey === fileKey) return 0;
  try {
    const stream = await probeAudioStream(f.path);
    if (!stream || cancelRequested) return 0;
    const rec = await computeAudioFingerprint(f.path, audioPathKey(f.path), fileKey, stream);
    if (!rec) return 0;
    upsertAudioRecord(rec);
    return 1;
  } catch (err: any) {
    if (err?.message === 'AUDIO_CANCELLED') return 0;
    console.warn(`[audio] 分析失败 ${f.path}:`, err);
    return 0;
  }
}

/** 命中内容一致且旧路径消失的历史记录：更正路径、复用指纹，不再抽帧/算特征 */
function applyRelocation(
  reloc: (PathRelocation & { file: MediaFile }) | null,
  fileKey: string, signature: string, f: FoundFile, ctx: ProcessContext,
): boolean {
  if (!reloc) return false;
  ctx.relocatedIds.add(reloc.id);
  const { id: _id, ...fileData } = reloc.file;
  upsertFile({ ...fileData, path: f.path, name: f.name, mtimeMs: f.mtimeMs, analyzedAt: Date.now() });
  upsertFrameRecord(fileToFrameInput(reloc.file, fileKey, signature, f));
  ctx.onRelocated?.(reloc);
  return true;
}

function tryRelocate(
  sha256: string, f: FoundFile, fileKey: string, signature: string, ctx: ProcessContext,
): boolean {
  const reloc = relocateFileByContent({
    sha256, newPath: f.path, newName: f.name, mtimeMs: f.mtimeMs,
    preferName: f.name, excludeIds: ctx.relocatedIds,
  }, ctx.baseline);
  // 同内容的新路径出现多次时，每条历史记录只更正一次，其余按新文件正常入库
  return applyRelocation(reloc, fileKey, signature, f, ctx);
}

/** 处理单个文件：命中缓存则复用，否则重新分析并落库。返回统计。 */
async function processFile(
  f: FoundFile,
  options: ScanOptions,
  signature: string,
  ctx: ProcessContext,
): Promise<ProcessOutcome> {
  const fileKey = fileKeyOf(f);
  let cached: FrameRecord | null = null;
  if (options.useHistory) {
    cached = findFrameRecord(fileKey, signature);
    if (!cached) {
      const anyRec = findAnyFrameRecord(fileKey);
      // 只复用同一代哈希算法的记录；跨算法代（如 hv1→hv2）必须重算，否则新旧哈希混用会误判
      if (anyRec && anyRec.signature.startsWith(FRAME_ALGO_PREFIX + '|')) {
        cached = recordToInput(anyRec, f) as FrameRecord;
      }
    }
  }

  if (cached) {
    // 文件键相同但路径变了：先按内容确认是不是同一个文件被移动，避免留下失效旧路径
    if (cached.sha256 && normalizeFilePath(cached.path) !== normalizeFilePath(f.path)
      && !fs.existsSync(cached.path) && !ctx.relocatedIds.has(cached.id)) {
      const reloc = relocateFileByContent({
        sha256: cached.sha256, newPath: f.path, newName: f.name,
        mtimeMs: f.mtimeMs, preferName: f.name, excludeIds: ctx.relocatedIds,
      }, ctx.baseline);
      if (applyRelocation(reloc, fileKey, signature, f, ctx)) {
        return { reused: 1, scanned: 1, failed: 0, relocated: 1, audio: 0 };
      }
    }
    upsertFile({
      path: f.path, name: f.name, kind: f.kind, size: cached.size || f.size, mtimeMs: f.mtimeMs,
      width: cached.width, height: cached.height, duration: cached.duration,
      sha256: cached.sha256, phash: cached.phash, dhash: cached.dhash, thumbnail: cached.thumbnail,
      frameHashes: cached.frameHashes, frameTimes: cached.frameTimes,
      contentStartSec: cached.contentStartSec,
      fps: cached.fps, bitrate: cached.bitrate, dataRate: cached.dataRate,
      format: cached.format || path.extname(f.name).slice(1).toLowerCase(),
      codec: cached.codec, analyzedAt: Date.now(),
    });
    if (cached.signature !== signature) {
      upsertFrameRecord({ ...recordToInput(cached, f), signature });
    }
    const audio = await ensureAudioRecord(f, options);
    return { reused: 1, scanned: 1, failed: 0, relocated: 0, audio };
  }

  const sha256 = await sha256File(f.path);
  if (cancelRequested) return { reused: 0, scanned: 0, failed: 0, relocated: 0, audio: 0 };
  // 文件名只作为多候选排序提示；判定依据是内容 sha256
  if (tryRelocate(sha256, f, fileKey, signature, ctx)) {
    return { reused: 1, scanned: 1, failed: 0, relocated: 1, audio: 0 };
  }
  const meta = f.kind === 'video' ? await probeVideoMeta(f.path) : null;
  if (cancelRequested) return { reused: 0, scanned: 0, failed: 0, relocated: 0, audio: 0 };
  let fingerprint;
  if (f.kind === 'image') {
    const h = await computeHashes(f.path, options.thumbnailSize);
    fingerprint = {
      width: h.width, height: h.height, phash: h.phash, dhash: h.dhash,
      thumbnail: h.thumbnail, frameHashes: [h.phash], frameTimes: [0], contentStartSec: 0,
    };
  } else {
    fingerprint = await extractThumbnail(f.path, options.thumbnailSize, {
      skipIntro: options.skipIntro, sampleFrames: options.sampleFrames, meta,
    });
  }
  if (cancelRequested) return { reused: 0, scanned: 0, failed: 0, relocated: 0, audio: 0 };

  upsertFile({
    path: f.path, name: f.name, kind: f.kind, size: f.size, mtimeMs: f.mtimeMs,
    width: fingerprint.width, height: fingerprint.height, duration: meta ? meta.duration : 0,
    sha256, phash: fingerprint.phash, dhash: fingerprint.dhash,
    thumbnail: fingerprint.thumbnail,
    frameHashes: fingerprint.frameHashes, frameTimes: fingerprint.frameTimes,
    contentStartSec: fingerprint.contentStartSec,
    fps: meta?.fps ?? 0, bitrate: meta?.bitrate ?? 0, dataRate: meta?.dataRate ?? 0,
    format: meta?.format ?? path.extname(f.name).slice(1).toLowerCase(),
    codec: meta?.codec ?? '', analyzedAt: Date.now(),
  });
  upsertFrameRecord({
    fileKey, signature, path: f.path, name: f.name, kind: f.kind, size: f.size,
    duration: meta ? meta.duration : 0,
    width: fingerprint.width, height: fingerprint.height,
    fps: meta?.fps ?? 0, bitrate: meta?.bitrate ?? 0, dataRate: meta?.dataRate ?? 0,
    format: meta?.format ?? path.extname(f.name).slice(1).toLowerCase(),
    codec: meta?.codec ?? '', sha256,
    phash: fingerprint.phash, dhash: fingerprint.dhash, thumbnail: fingerprint.thumbnail,
    frameHashes: fingerprint.frameHashes, frameTimes: fingerprint.frameTimes,
    contentStartSec: fingerprint.contentStartSec,
  });
  const audio = await ensureAudioRecord(f, options);
  return { reused: 0, scanned: 1, failed: 0, relocated: 0, audio };
}

/** 增量扫描参数：保留当前数据库作为基底，并跳过基底里已有的文件路径 */
export interface IncrementalScanContext {
  /** 归一化的已记录路径集合，命中即跳过，不分析 */
  skipPaths: Set<string>;
  /** 旧记录的文件基底：增量模式下用于按内容识别“换到其它路径”的文件 */
  baseline?: MediaFile[];
}

/** 多路径一起扫描：合并去重后统一并发处理，取消/缓存/分组逻辑与单路径一致 */
export async function scanDirectories(
  roots: string[],
  options: ScanOptions,
  onProgress: (p: ScanProgress) => void,
  incremental?: IncrementalScanContext,
): Promise<ScanResult> {
  resetCancel();
  const seen = new Set<string>();
  const found: FoundFile[] = [];
  let skipped = 0;
  for (const root of roots) {
    for (const f of enumerateFiles(root, options)) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      if (incremental && incremental.skipPaths.has(normalizeFilePath(f.path))) { skipped++; continue; }
      found.push(f);
    }
  }
  // 增量模式：当前数据库已由上一步载入上次记录的基底，绝不能清空，
  // 只把新增文件 upsert 进去；常规扫描才清空旧结果。
  // 常规扫描先留一份清空前的基底，用于识别“同内容从旧路径移到新路径”。
  const baseline = incremental ? incremental.baseline : getAllFiles();
  if (!incremental) clearAll();
  const total = found.length;
  let failed = 0, reused = 0, scanned = 0, relocated = 0, audioAnalyzed = 0, completed = 0;
  const relocations: PathRelocation[] = [];
  const processCtx: ProcessContext = {
    baseline,
    relocatedIds: new Set<number>(),
    onRelocated: (r) => relocations.push(r),
  };
  const signature = signatureOf(options);
  // 视频抽帧为 CPU 密集，并发过高反而变慢；限制上限并保底 1
  const concurrency = Math.max(1, Math.min(8, options.concurrency || 2));
  let cursor = 0;

  const worker = async () => {
    while (true) {
      if (cancelRequested) return;
      const idx = cursor++;
      if (idx >= total) return;
      const f = found[idx];
      onProgress({ phase: 'fingerprint', current: completed + 1, total, message: f.name });
      try {
        const r = await processFile(f, options, signature, processCtx);
        reused += r.reused; scanned += r.scanned; failed += r.failed; relocated += r.relocated; audioAnalyzed += r.audio;
      } catch (err) {
        // 不要静默吞掉错误：入库/解码失败必须能在控制台看到，否则用户只会看到
        // "扫描完成 0 文件" 却无从排查。
        console.error(`[scan] 处理失败 ${f.path}:`, err);
        failed++;
      }
      completed++;
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, total)) }, () => worker());
  await Promise.all(workers);

  const skipNote = skipped ? `，跳过已记录 ${skipped}` : '';
  const relocateNote = relocated ? `，更正路径 ${relocated}` : '';
  const audioNote = audioAnalyzed ? `，新增音频指纹 ${audioAnalyzed}` : '';
  const result: ScanResult = {
    scanned, failed, reused, skipped, relocated, audioAnalyzed, relocations, cancelled: true,
  };
  if (cancelRequested) {
    onProgress({ phase: 'cancelled', current: scanned, total, message: `已停止，保留了 ${scanned} 个已分析文件${skipNote}${relocateNote}${audioNote}` });
    return result;
  }
  onProgress({ phase: 'done', current: total, total, message: `扫描完成，成功 ${scanned}，复用 ${reused}${skipNote}${relocateNote}${audioNote}，失败 ${failed}` });
  return { ...result, cancelled: false };
}

/** 单路径扫描入口（保留兼容） */
export function scanDirectory(
  root: string,
  options: ScanOptions,
  onProgress: (p: ScanProgress) => void,
): Promise<ScanResult> {
  return scanDirectories([root], options, onProgress);
}
