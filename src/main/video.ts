import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegPath from 'ffmpeg-static';
import ffprobePath from 'ffprobe-static';
import sharp from 'sharp';
import { computeHashes, computeFrameFeatures, histogramDistance, hammingDistance } from './fingerprint';
import type { FrameFeatures } from './fingerprint';

const execFileAsync = promisify(execFile);

export interface VideoMeta {
  duration: number;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  dataRate: number;
  format: string;
  codec: string;
}

export async function probeVideoMeta(filePath: string): Promise<VideoMeta> {
  const probe = typeof ffprobePath === 'string' ? ffprobePath : (ffprobePath as any).path;
  const empty: VideoMeta = { duration: 0, width: 0, height: 0, fps: 0, bitrate: 0, dataRate: 0, format: '', codec: '' };
  if (!probe) return empty;
  try {
    const { stdout } = await execFileAsync(probe, [
      '-v', 'error', '-show_entries',
      'format=duration,bit_rate,format_name:stream=codec_name,width,height,r_frame_rate,avg_frame_rate,codec_type',
      '-of', 'json', filePath,
    ], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    const data = JSON.parse(stdout);
    const fmt = data.format ?? {};
    const stream = (data.streams ?? []).find((s: any) => s.codec_type === 'video') ?? {};
    const parseRate = (v: string): number => {
      if (!v || typeof v !== 'string') return 0;
      const parts = v.split('/');
      const n = parseFloat(parts[0]);
      const d = parts.length > 1 ? parseFloat(parts[1]) : 1;
      return n && d ? n / d : 0;
    };
    const duration = parseFloat(fmt.duration) || 0;
    return {
      duration,
      width: Number(stream.width) || 0,
      height: Number(stream.height) || 0,
      fps: parseRate(stream.avg_frame_rate) || parseRate(stream.r_frame_rate),
      bitrate: Number(fmt.bit_rate) || 0,
      dataRate: Number(stream.bit_rate) || 0,
      format: String(fmt.format_name ?? '').split(',')[0],
      codec: String(stream.codec_name ?? ''),
    };
  } catch {
    return empty;
  }
}

export async function probeDuration(filePath: string): Promise<number> {
  return (await probeVideoMeta(filePath)).duration;
}

function changeScore(a: FrameFeatures, b: FrameFeatures): number {
  const h = histogramDistance(a.histogram, b.histogram);
  const p = hammingDistance(a.phash, b.phash) / 64;
  const d = hammingDistance(a.dhash, b.dhash) / 64;
  return Math.max(h, p, d);
}

function isIntroLike(f: FrameFeatures): boolean {
  return f.brightness < 20 || (f.brightness < 45 && f.detail < 0.3);
}

export function findContentStart(
  features: FrameFeatures[],
  duration: number,
  skipIntro: boolean,
): { index: number; seconds: number; reason: string } {
  const n = features.length;
  if (!skipIntro || n < 4) return { index: 0, seconds: 0, reason: '未启用或帧数不足' };

  const changes: number[] = [];
  for (let i = 1; i < n; i++) changes.push(changeScore(features[i - 1], features[i]));

  let staticRun = 0;
  let cut = -1;
  const searchEnd = Math.min(n - 2, Math.floor(n * 0.6));
  for (let i = 1; i <= searchEnd; i++) {
    const ch = changes[i - 1];
    if (ch >= 0.28 && (staticRun >= 2 || isIntroLike(features[i - 1]))) { cut = i; break; }
    staticRun = ch < 0.08 ? staticRun + 1 : 0;
  }

  let index = 0;
  let reason = '';
  if (cut >= 0) {
    index = cut;
    reason = '检测到场景/颜色突变，判为片头结束';
    while (index < n - 1 && isIntroLike(features[index])) index++;
    if (index === cut) reason = '检测到场景/颜色突变';
  } else {
    while (index < n - 1 && isIntroLike(features[index])) index++;
    reason = index > 0 ? '跳过开头黑场/静止画面' : '未发现明显片头';
  }

  if (index >= n - 1) index = Math.max(0, n - 2);
  const seconds = duration ? (index / n) * duration : 0;
  return { index, seconds, reason };
}

export async function extractThumbnail(
  filePath: string,
  thumbSize = 256,
  options?: { skipIntro?: boolean; sampleFrames?: number; meta?: VideoMeta | null },
): Promise<{
  thumbnail: string; width: number; height: number; phash: string; dhash: string;
  frameHashes: string[]; frameTimes: number[]; contentStartSec: number;
}> {
  if (!ffmpegPath) throw new Error('ffmpeg-static 未就绪');
  const skipIntro = options?.skipIntro ?? true;
  const wantFrames = Math.max(4, options?.sampleFrames ?? 12);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-frame-'));
  // 复用外部已探测的 meta（scanner 里已 ffprobe 过一次），避免重复启动 ffprobe。
  const meta0 = options?.meta ?? null;
  const probed = meta0 ? meta0.duration : await probeDuration(filePath);

  try {
    const candidateCount = Math.max(12, wantFrames * 3);
    const fps = probed > 0 ? Math.min(8, candidateCount / probed) : 2;
    const pattern = path.join(tempDir, 'c_%03d.png');
    // 候选帧保持宽高比缩放到 thumbSize：既用于特征计算，也直接作为缩略图来源，
    // 省掉原方案里第二次 ffmpeg 进程（重新解码视频抽缩略图）。
    const frameSide = Math.max(96, Math.min(thumbSize, 320));
    try {
      await execFileAsync(ffmpegPath, [
        '-y', '-loglevel', 'error', '-i', filePath,
        '-vf', `fps=${fps.toFixed(4)},scale=${frameSide}:-2`,
        '-frames:v', String(candidateCount), pattern,
      ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 180000 });
    } catch {
      return fallbackSingleFrame(filePath, thumbSize);
    }

    const frameFiles = fs.readdirSync(tempDir)
      .filter(f => /^c_\d+\.png$/.test(f))
      .sort()
      .map(f => path.join(tempDir, f));
    if (!frameFiles.length) return fallbackSingleFrame(filePath, thumbSize);

    // 帧特征并行计算（各帧独立），保留索引映射以防坏帧过滤后错位
    const computed = await Promise.all(frameFiles.map(async (frame, idx) => {
      try { return { idx, feature: await computeFrameFeatures(frame) }; } catch { return null; }
    }));
    const valid = computed.filter((x): x is { idx: number; feature: FrameFeatures } => x !== null);
    const features = valid.map(v => v.feature);
    if (!features.length) return fallbackSingleFrame(filePath, thumbSize);

    const start = findContentStart(features, probed, skipIntro);
    const chosen = features.slice(start.index);
    const source = chosen.length >= 2 ? chosen : features;

    const step = Math.max(1, Math.floor(source.length / wantFrames));
    const frameHashes: string[] = [];
    const frameTimes: number[] = [];
    for (let i = 0; i < source.length && frameHashes.length < wantFrames; i += step) {
      frameHashes.push(source[i].phash);
      const globalIndex = start.index + i;
      frameTimes.push(fps > 0 ? globalIndex / fps : 0);
    }
    if (!frameHashes.length) {
      frameHashes.push(source[0].phash);
      frameTimes.push(fps > 0 ? start.index / fps : 0);
    }

    // 缩略图直接取片头后的那张候选帧（保持宽高比），不再二次解码视频
    const thumbFrame = frameFiles[valid[Math.min(start.index, valid.length - 1)].idx];
    const hashes = await computeHashes(thumbFrame, thumbSize, {
      width: meta0?.width ?? 0, height: meta0?.height ?? 0,
    });
    return {
      thumbnail: hashes.thumbnail,
      width: meta0?.width || hashes.width,
      height: meta0?.height || hashes.height,
      phash: hashes.phash,
      dhash: hashes.dhash,
      frameHashes,
      frameTimes,
      contentStartSec: start.seconds,
    };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function fallbackSingleFrame(filePath: string, thumbSize: number): Promise<{
  thumbnail: string; width: number; height: number; phash: string; dhash: string;
  frameHashes: string[]; frameTimes: number[]; contentStartSec: number;
}> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-fallback-'));
  try {
    const framePath = path.join(tempDir, 'frame.png');
    await execFileAsync(ffmpegPath as string, [
      '-y', '-loglevel', 'error', '-ss', '1', '-i', filePath,
      '-frames:v', '1', '-vf', `scale=${thumbSize}:-2`, framePath,
    ], { windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
    const hashes = await computeHashes(framePath, thumbSize);
    const meta = await sharp(framePath).metadata();
    return {
      thumbnail: hashes.thumbnail, width: meta.width ?? 0, height: meta.height ?? 0,
      phash: hashes.phash, dhash: hashes.dhash,
      frameHashes: [hashes.phash], frameTimes: [1], contentStartSec: 0,
    };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
