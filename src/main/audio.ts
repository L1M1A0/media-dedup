import { spawn, execFile } from 'child_process';
import type { ChildProcess } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import ffmpegPath from 'ffmpeg-static';
import ffprobePath from 'ffprobe-static';
import type { AudioRecord, MediaFile, MediaGroup } from '../shared/types';

const execFileAsync = promisify(execFile);

/**
 * 打包后原生可执行文件被 electron-builder 放进 app.asar.unpacked，
 * 而 ffmpeg-static/ffprobe-static 返回的仍是 app.asar 内路径。
 * Electron 只对 execFile 隐式映射 asar 路径，spawn 不会，直接用会 ENOENT。
 * 这里统一显式映射，保证 spawn 也能执行到真实的 exe。
 */
function executablePath(bin: string): string {
  if (!bin) return bin;
  const unpacked = bin.replace(/app\.asar([\\/])/g, 'app.asar.unpacked$1');
  if (unpacked !== bin && fs.existsSync(unpacked)) return unpacked;
  return bin;
}

/** 指纹算法版本：改算法时升版本，旧缓存自动失效 */
export const AUDIO_SIGNATURE = 'afp1|sr=11025|fft=2048|hop=512|bands=24';

const SAMPLE_RATE = 11025;
const FFT_SIZE = 2048;
const HOP_SIZE = 512;
const BAND_COUNT = 24;
const BIT_COUNT = 32;
const MAX_FRAMES = 12000;
const STRIDE = 5;

let cancelRequested = false;
let activeChild: ChildProcess | null = null;

export function requestAudioCancel(): void { cancelRequested = true; }
export function resetAudioCancel(): void { cancelRequested = false; activeChild = null; }
export function isAudioCancelled(): boolean { return cancelRequested; }

export interface AudioStreamInfo {
  bitrate: number;
  codec: string;
  sampleRate: number;
  channels: number;
}

/** 音轨码率/编码只用于展示与统计，不参与相似度判断 */
export async function probeAudioStream(filePath: string): Promise<AudioStreamInfo | null> {
  const probePath = typeof ffprobePath === 'string' ? ffprobePath : (ffprobePath as any)?.path;
  const probe = executablePath(probePath);
  if (!probe) return null;
  try {
    const { stdout } = await execFileAsync(probe, [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,bit_rate,sample_rate,channels',
      '-of', 'json', filePath,
    ], { windowsHide: true, maxBuffer: 2 * 1024 * 1024, timeout: 30000 });
    const data = JSON.parse(stdout);
    const s = (data.streams ?? [])[0];
    if (!s) return null;
    return {
      bitrate: Number(s.bit_rate) || 0,
      codec: String(s.codec_name ?? ''),
      sampleRate: Number(s.sample_rate) || 0,
      channels: Number(s.channels) || 0,
    };
  } catch {
    return null;
  }
}

function fft(real: Float64Array, imag: Float64Array): void {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = real[i]; real[i] = real[j]; real[j] = tr;
      const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half;
        const vr = real[b] * cr - imag[b] * ci;
        const vi = real[b] * ci + imag[b] * cr;
        real[b] = real[a] - vr; imag[b] = imag[a] - vi;
        real[a] += vr; imag[a] += vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

function bandEdges(): number[] {
  const edges: number[] = [];
  const lo = 180, hi = 4000;
  for (let i = 0; i <= BAND_COUNT; i++) {
    const f = lo * Math.pow(hi / lo, i / BAND_COUNT);
    edges.push(Math.min(FFT_SIZE / 2 - 1, Math.max(1, Math.round(f / (SAMPLE_RATE / FFT_SIZE)))));
  }
  return edges;
}

function bitsToHex(bits: number[]): string {
  let out = '';
  for (let i = 0; i < bits.length; i += 4) {
    out += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
  }
  return out;
}

/** 每帧 32 位指纹压成一个字，汉明距离只需两次查表 */
const POPCOUNT16 = new Uint8Array(1 << 16);
for (let i = 1; i < POPCOUNT16.length; i++) {
  POPCOUNT16[i] = POPCOUNT16[i >> 1] + (i & 1);
}

function popcount32(x: number): number {
  return POPCOUNT16[x & 0xffff] + POPCOUNT16[(x >>> 16) & 0xffff];
}

function fingerprintWords(fingerprints: string[]): Uint32Array {
  const words = new Uint32Array(fingerprints.length);
  for (let i = 0; i < fingerprints.length; i++) {
    const hex = fingerprints[i];
    let v = 0;
    for (let k = 0; k < hex.length; k++) v = ((v << 4) | parseInt(hex[k], 16)) >>> 0;
    words[i] = v;
  }
  return words;
}

/** 分组时同一条记录会参与多次比对，指纹解码与哈希桶只构建一次 */
export interface AudioIndex {
  words: Uint32Array;
  buckets: Map<number, number[]>;
}

export function buildAudioIndex(record: AudioRecord): AudioIndex | null {
  if (!record.fingerprints.length) return null;
  const words = fingerprintWords(record.fingerprints);
  const buckets = new Map<number, number[]>();
  for (let i = 0; i < words.length; i++) {
    const key = words[i] & 0xffff;
    const list = buckets.get(key);
    if (list) { if (list.length < 12) list.push(i); } else buckets.set(key, [i]);
  }
  return { words, buckets };
}

function fingerprintFromPcm(pcm: Buffer): string[] {
  const total = Math.floor(pcm.length / 2);
  const edges = bandEdges();
  const frames: string[] = [];
  let prev = new Array(BAND_COUNT).fill(0);
  let started = false;

  for (let start = 0; start + FFT_SIZE <= total; start += HOP_SIZE) {
    if (cancelRequested) throw new Error('AUDIO_CANCELLED');
    const real = new Float64Array(FFT_SIZE);
    const imag = new Float64Array(FFT_SIZE);
    for (let i = 0; i < FFT_SIZE; i++) {
      // 复用现有 ffmpeg 输出时已转成 11.025 kHz 单声道，这里直接按小端读取
      real[i] = pcm.readInt16LE((start + i) * 2) / 32768;
    }
    fft(real, imag);
    const bands: number[] = [];
    let energy = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      let sum = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) {
        sum += real[k] * real[k] + imag[k] * imag[k];
      }
      const e = Math.log10(sum / Math.max(1, edges[b + 1] - edges[b]) + 1e-12);
      bands.push(e);
      energy += sum;
    }
    if (energy < 1e-8) { prev = bands; continue; }
    started = true;
    const bits: number[] = [];
    for (let i = 0; i < BIT_COUNT; i++) {
      const a = i % BAND_COUNT;
      const b = (i + 1) % BAND_COUNT;
      // 相邻频带的能量差，再与上一帧作差：抵消整体音量变化
      const value = (bands[a] - bands[b]) - (prev[a] - prev[b]);
      bits.push(value > 0 ? 1 : 0);
    }
    prev = bands;
    frames.push(bitsToHex(bits));
  }
  if (!started) return [];

  // 索引用稀疏序列即可；验证阶段仍以完整序列为准
  const stride = Math.max(STRIDE, Math.ceil(frames.length / MAX_FRAMES));
  return frames.filter((_f, i) => i % stride === 0);
}

/** 解码音轨并生成子指纹序列；无音轨或解码失败返回 null */
export async function computeAudioFingerprint(
  filePath: string,
  pathKey: string,
  fileKey: string,
  stream: AudioStreamInfo | null,
): Promise<AudioRecord | null> {
  if (cancelRequested) throw new Error('AUDIO_CANCELLED');
  if (!ffmpegPath || !stream) return null;
  const bin = executablePath(ffmpegPath as string);
  const child = spawn(bin, [
    '-y', '-loglevel', 'error', '-i', filePath,
    '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  activeChild = child;
  const chunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  try {
    child.stdout?.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    child.stderr?.on('data', (c: Buffer) => errChunks.push(Buffer.from(c)));
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        if (cancelRequested || code !== 0) {
          const detail = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 500);
          reject(new Error(cancelRequested ? 'AUDIO_CANCELLED' : `ffmpeg 退出码 ${code}${detail ? `：${detail}` : ''}`));
        } else resolve();
      });
    });
    if (cancelRequested) throw new Error('AUDIO_CANCELLED');
    const fingerprints = fingerprintFromPcm(Buffer.concat(chunks));
    if (fingerprints.length < 4) return null;
    return {
      pathKey, path: filePath, fileKey,
      signature: AUDIO_SIGNATURE,
      bitrate: stream.bitrate,
      codec: stream.codec,
      sampleRate: stream.sampleRate || SAMPLE_RATE,
      duration: 0,
      fingerprints,
      analyzedAt: Date.now(),
    };
  } finally {
    activeChild = null;
  }
}

export function cancelActiveAudioProcess(): void {
  try { activeChild?.kill(); } catch { /* ignore */ }
}

export interface AudioSimilarity {
  score: number;
  offsetSec: number;
  matched: number;
  total: number;
}

/** 每帧 32 位指纹中最多允许 5 位差异仍算匹配 */
const MATCH_BITS = 5;

interface OffsetMatch { score: number; matched: number; total: number; }

/** 均匀采样估算某偏移的匹配分，用于快速淘汰不可能成为最佳的偏移 */
function sampleScore(a: Uint32Array, b: Uint32Array, offset: number, den: number, samples: number): number {
  const from = Math.max(0, -offset);
  const to = Math.min(a.length, b.length - offset);
  const span = to - from;
  if (span <= 0) return 0;
  const step = Math.max(1, Math.ceil(span / samples));
  let matched = 0;
  for (let i = from; i < to; i += step) {
    if (popcount32(a[i] ^ b[i + offset]) <= MATCH_BITS) matched++;
  }
  return Math.round((matched / den) * 100);
}

/** 全帧比对一个偏移；剩余帧不可能超过当前最佳分时提前结束 */
function fullScore(a: Uint32Array, b: Uint32Array, offset: number, den: number, best: number): OffsetMatch {
  const from = Math.max(0, -offset);
  const to = Math.min(a.length, b.length - offset);
  const total = Math.max(0, to - from);
  let matched = 0;
  const needToBeat = Math.ceil(((best + 1) / 100) * den);
  for (let i = from; i < to; i++) {
    if (popcount32(a[i] ^ b[i + offset]) <= MATCH_BITS) {
      matched++;
      if (matched + (to - i - 1) < needToBeat) break;
    }
  }
  return { score: Math.min(100, Math.round((matched / den) * 100)), matched, total };
}

/**
 * 用 16 位子指纹的偏移直方图找出最可能的对齐位置。
 * 每帧都参与建索引，避免固定取样相位漏掉非整数倍的片头偏移；
 * 每个哈希桶只保留少量位置，防止重复模式导致直方图膨胀。
 */
function offsetCandidates(a: AudioIndex, b: AudioIndex, maxOffset: number): number[] {
  const hist = new Map<number, number>();
  for (let j = 0; j < b.words.length; j++) {
    const list = a.buckets.get(b.words[j] & 0xffff);
    if (!list) continue;
    for (const i of list) {
      const off = j - i;
      if (off >= -maxOffset && off <= maxOffset) hist.set(off, (hist.get(off) ?? 0) + 1);
    }
  }
  const ranked = [...hist.entries()].sort((x, y) => y[1] - x[1]);
  const offsets = new Set<number>([0]);
  for (const [off, count] of ranked.slice(0, 4)) {
    if (count < 3) break;
    // 同一内容的真实偏移会产生远高于随机碰撞的计数；只在其附近做精算
    for (let d = -2; d <= 2; d++) {
      const o = off + d;
      if (o >= -maxOffset && o <= maxOffset) offsets.add(o);
    }
  }
  return [...offsets];
}

/** 带时间偏移的序列对齐；分数只由音频指纹决定，不用文件名/码率/尺寸 */
export function audioSimilarity(
  a: AudioRecord, b: AudioRecord,
  indexA?: AudioIndex | null, indexB?: AudioIndex | null,
): AudioSimilarity {
  const empty = { score: 0, offsetSec: 0, matched: 0, total: 0 };
  if (a.signature !== b.signature || !a.fingerprints.length || !b.fingerprints.length) return empty;
  const left = indexA ?? buildAudioIndex(a);
  const right = indexB ?? buildAudioIndex(b);
  if (!left || !right) return empty;
  const den = Math.min(left.words.length, right.words.length);
  const maxOffset = Math.min(600, Math.floor(den * 0.45));
  const candidates = offsetCandidates(left, right, maxOffset);
  let bestScore = 0, bestOffset = 0, bestMatched = 0, bestTotal = 0;

  for (const offset of candidates) {
    // 采样分明显落后时跳过全帧比对，避免大量无关候选拖慢整体分组
    if (candidates.length > 1 && sampleScore(left.words, right.words, offset, den, 128) + 20 < bestScore) continue;
    const match = fullScore(left.words, right.words, offset, den, bestScore);
    if (match.score > bestScore) {
      bestScore = match.score;
      bestOffset = offset;
      bestMatched = match.matched;
      bestTotal = match.total;
    }
    if (bestScore >= 98) break;
  }
  const secPerFrame = STRIDE * HOP_SIZE / SAMPLE_RATE;
  return { score: Math.min(100, bestScore), offsetSec: Number((bestOffset * secPerFrame).toFixed(2)), matched: bestMatched, total: bestTotal };
}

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

/**
 * 独立的音频相似分组：不写 groups 表，不与视觉/人物分组混在一起。
 * 分批让出主线程，期间可刷新进度并响应停止请求。
 */
export async function computeAudioGroups(
  files: MediaFile[],
  records: AudioRecord[],
  threshold: number,
  onProgress?: (current: number, total: number) => void,
): Promise<MediaGroup[]> {
  const recByPath = new Map(records.map(r => [r.pathKey.toLowerCase(), r]));
  const usable = files.filter(f => recByPath.has(f.path.replace(/\\/g, '/').toLowerCase()));
  const indices = usable.map(f => buildAudioIndex(recByPath.get(f.path.replace(/\\/g, '/').toLowerCase())!));
  const uf = new UnionFind(usable.length);
  const simCache = new Map<string, number>();
  const scoreOf = (rawI: number, rawJ: number): number => {
    const i = Math.min(rawI, rawJ), j = Math.max(rawI, rawJ);
    const key = `${i}-${j}`;
    const hit = simCache.get(key);
    if (hit !== undefined) return hit;
    const a = recByPath.get(usable[i].path.replace(/\\/g, '/').toLowerCase())!;
    const b = recByPath.get(usable[j].path.replace(/\\/g, '/').toLowerCase())!;
    const s = audioSimilarity(a, b, indices[i], indices[j]).score;
    simCache.set(key, s);
    return s;
  };
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      if (scoreOf(i, j) >= threshold) uf.union(i, j);
    }
    if (onProgress && (i % 4 === 3 || i === usable.length - 1)) {
      onProgress(i + 1, usable.length);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (cancelRequested) return [];
  }
  const buckets = new Map<number, number[]>();
  usable.forEach((_f, i) => {
    const root = uf.find(i);
    const list = buckets.get(root) ?? [];
    list.push(i);
    buckets.set(root, list);
  });
  const groups: MediaGroup[] = [];
  for (const indices of buckets.values()) {
    if (indices.length < 2) continue;
    const rep = indices[0];
    const others = indices.slice(1);
    const score = Math.round(others.reduce((s, i) => s + scoreOf(rep, i), 0) / others.length);
    groups.push({
      id: groups.length + 1,
      kind: 'audio',
      label: score >= 97 ? '音轨相同' : '音频相似',
      score,
      members: indices.map(i => usable[i].id),
      representativeId: usable[rep].id,
      createdAt: Date.now(),
    });
  }
  return groups;
}
