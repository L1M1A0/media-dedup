import * as path from 'path';
import * as fs from 'fs';
import sharp from 'sharp';
import type { MediaFile, PersonRecord, PersonCluster, PersonAnalyzeOptions, DetectType } from '../shared/types';
import { getAllFiles, getFileById, insertPersonRecord, findPersonRecords, clearPersonRecordsForFile, getAllPersonRecords, updatePersonCluster, updatePersonMotion } from './db';
import { detectFaces, detectPersons } from './detector';
import { faceEmbedding, bodyEmbedding } from './embedding';
import { cosine } from './onnxUtil';

let cancelRequested = false;
export function requestPersonCancel(): void { cancelRequested = true; }
export function resetPersonCancel(): void { cancelRequested = false; }
export function isPersonCancelled(): boolean { return cancelRequested; }

/** 分析签名：模型与阈值变化时让旧缓存失效 */
export function personSignature(opts: PersonAnalyzeOptions): string {
  return `face=${opts.face ? 1 : 0}|body=${opts.body ? 1 : 0}|motion=${opts.motion ? 1 : 0}|ft=${opts.faceThreshold}|bt=${opts.bodyThreshold}|mc=${opts.minConfidence}|m=v2`;
}

function fileKey(f: MediaFile): string {
  return `${f.kind}|${f.size}|${Math.round(f.mtimeMs)}`;
}

/** 从视频抽取用于人物分析的帧（时间点 + 图像 buffer）；图片直接返回自身在第 0 秒 */
async function extractFramesForPerson(file: MediaFile, count: number): Promise<{ timeSec: number; image: Buffer }[]> {
  if (file.kind === 'image') {
    return [{ timeSec: 0, image: await sharp(file.path).resize({ width: 640 }).png().toBuffer() }];
  }
  const ffmpegPath: string | null = require('ffmpeg-static');
  if (!ffmpegPath) return [];
  const os = require('os');
  const { execFile } = require('child_process');
  const { promisify } = require('util');
  const execFileAsync = promisify(execFile);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedup-person-'));
  try {
    const start = file.contentStartSec || 0;
    const duration = Math.max(0, file.duration - start);
    const n = Math.max(1, Math.min(count, 24));
    // 一次 ffmpeg 进程批量抽 n 帧（原来每帧单独启动一次 ffmpeg，冷启动是主要开销）。
    // 用 fps = n/duration 均匀采样；再把实际抽到的帧时间按索引还原，保持与原来一致。
    const fps = duration > 0 ? n / duration : 2;
    const pattern = path.join(tempDir, 'f_%03d.png');
    try {
      await execFileAsync(ffmpegPath, [
        '-y', '-loglevel', 'error', '-ss', start.toFixed(3), '-i', file.path,
        '-vf', `fps=${fps.toFixed(5)},scale=640:-2`,
        '-frames:v', String(n), pattern,
      ], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
    } catch { return []; }
    const files = fs.readdirSync(tempDir)
      .filter(f => /^f_\d+\.png$/.test(f))
      .sort();
    const results: { timeSec: number; image: Buffer }[] = [];
    for (let i = 0; i < files.length; i++) {
      try {
        const buf = await sharp(path.join(tempDir, files[i])).png().toBuffer();
        const t = duration > 0 ? start + (duration * (i + 0.5)) / n : start + i;
        results.push({ timeSec: t, image: buf });
      } catch { /* 跳过坏帧 */ }
    }
    return results;
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 计算一组时间点的运动特征：相邻框中心的位移方向 + 速度（轻量，不做步态模型） */
function motionFeature(chain: { t: number; bbox: number[] }[]): number[] {
  if (chain.length < 2) return [];
  const feats: number[] = [];
  for (let i = 1; i < chain.length; i++) {
    const ax = (chain[i - 1].bbox[0] + chain[i - 1].bbox[2]) / 2;
    const ay = (chain[i - 1].bbox[1] + chain[i - 1].bbox[3]) / 2;
    const bx = (chain[i].bbox[0] + chain[i].bbox[2]) / 2;
    const by = (chain[i].bbox[1] + chain[i].bbox[3]) / 2;
    const dt = Math.max(0.001, chain[i].t - chain[i - 1].t);
    const dx = (bx - ax) / dt, dy = (by - ay) / dt;
    const speed = Math.sqrt(dx * dx + dy * dy);
    feats.push(Math.atan2(dy, dx), Math.min(1, speed / 500));
  }
  return feats;
}

export interface AnalyzeProgress {
  (p: { phase: string; current: number; total: number; message: string }): void;
}

/** 对全部已扫描文件做人物分析，结果落库；命中缓存则复用 */
export async function analyzePersons(
  opts: PersonAnalyzeOptions,
  onProgress?: AnalyzeProgress,
): Promise<{ analyzed: number; reused: number; records: number; failed: number; cancelled: boolean }> {
  resetPersonCancel();
  const signature = personSignature(opts);
  const files = getAllFiles();
  let analyzed = 0, reused = 0, records = 0, failed = 0;

  for (let i = 0; i < files.length; i++) {
    if (cancelRequested) {
      onProgress?.({ phase: 'cancelled', current: i, total: files.length, message: '已停止，保留已分析的记录' });
      break;
    }
    const file = files[i];
    onProgress?.({ phase: 'person', current: i + 1, total: files.length, message: file.name });
    const key = fileKey(file);

    // 命中历史记录：直接复用已存的人脸/身体向量，免于重新抽帧与跑模型
    if (opts.useHistory) {
      const cached = findPersonRecords(key, signature);
      if (cached.length) { reused++; continue; }
    }

    try {
      clearPersonRecordsForFile(file.id);
      const frames = await extractFramesForPerson(file, 12);
      const bodyChain: { t: number; bbox: number[]; id: number }[] = [];
      let detectedThisFile = 0;

      for (const frame of frames) {
        let handledFace = false;
        if (opts.face) {
          const faces = await detectFaces(frame.image, opts.minConfidence);
          for (const face of faces) {
            const embedding = await faceEmbedding(frame.image, face);
            insertPersonRecord({
              fileId: file.id, fileKey: key, signature, detectType: 'face',
              timeSec: frame.timeSec, bbox: face.bbox, embedding, motion: [], confidence: face.score,
            });
            records++; detectedThisFile++; handledFace = true;
          }
        }
        // 无人脸时才分析身体（分层降级）
        if (opts.body && !handledFace) {
          const persons = await detectPersons(frame.image, opts.minConfidence);
          for (const person of persons) {
            const embedding = await bodyEmbedding(frame.image, person);
            const id = insertPersonRecord({
              fileId: file.id, fileKey: key, signature, detectType: 'body',
              timeSec: frame.timeSec, bbox: person.bbox, embedding, motion: [], confidence: person.score,
            });
            bodyChain.push({ t: frame.timeSec, bbox: person.bbox, id });
            records++; detectedThisFile++;
          }
        }
      }

      // 运动特征：把该文件的轨迹附加到每条身体记录上（下次可直接复用）
      if (opts.motion && bodyChain.length >= 2) {
        const motion = motionFeature(bodyChain);
        for (const item of bodyChain) updatePersonMotion(item.id, motion);
      }
      // 无任何发现的文件也写一条 none 标记，避免下次重复分析
      if (detectedThisFile === 0) {
        insertPersonRecord({
          fileId: file.id, fileKey: key, signature, detectType: 'none',
          timeSec: 0, bbox: [], embedding: [], motion: [], confidence: 0,
        });
      }
      analyzed++;
    } catch (e) {
      failed++;
    }
  }
  return { analyzed, reused, records, failed, cancelled: cancelRequested };
}

/** 分层聚类：先人脸后身体，跨文件按向量聚合；同一人可跨多文件多时间点 */
export function clusterPersons(opts: PersonAnalyzeOptions): PersonCluster[] {
  const records = getAllPersonRecords();
  // 建立 (fileId + timeSec + detectType) → 记录 的索引，避免聚类时对 sightings 反复线性 find
  const recIndex = new Map<string, typeof records[number]>();
  for (const r of records) {
    recIndex.set(`${r.fileId}|${r.timeSec.toFixed(2)}|${r.detectType}`, r);
  }
  const clusters: PersonCluster[] = [];
  const assign = (type: DetectType, threshold: number) => {
    const subset = records.filter(r => r.detectType === type && r.clusterId === 0);
    for (const rec of subset) {
      // 找已有同类型簇中是否有匹配
      let target: PersonCluster | null = null;
      for (const c of clusters) {
        if (c.evidence !== type && c.evidence !== 'mixed') continue;
        for (const s of c.sightings) {
          const other = recIndex.get(`${s.fileId}|${s.timeSec.toFixed(2)}|${s.detectType}`);
          if (!other) continue;
          if (cosine(rec.embedding, other.embedding) >= threshold) { target = c; break; }
        }
        if (target) break;
      }
      if (!target) {
        target = {
          id: clusters.length + 1,
          label: type === 'face' ? `人物 ${clusters.length + 1}` : `疑似人物 ${clusters.length + 1}`,
          evidence: type, members: [], representativeId: rec.fileId, score: 100, sightings: [],
        };
        clusters.push(target);
      }
      target.members = Array.from(new Set([...target.members, rec.fileId]));
      target.sightings.push({ fileId: rec.fileId, timeSec: rec.timeSec, detectType: type });
      updatePersonCluster(rec.id, target.id);
    }
  };
  if (opts.face) assign('face', opts.faceThreshold);
  if (opts.body) assign('body', opts.bodyThreshold);

  // 只保留至少跨 2 个文件或 2 次出现的簇
  return clusters.filter(c => c.sightings.length >= 2);
}
