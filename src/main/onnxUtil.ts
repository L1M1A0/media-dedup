import * as path from 'path';
import * as fs from 'fs';
import { app } from 'electron';

/** 模型根目录：打包后走 resources/models，开发时走 <app>/models */
export function modelRoot(): string {
  const packaged = path.join(process.resourcesPath || '', 'models');
  const dev = path.join(app.getAppPath(), 'models');
  if (fs.existsSync(path.join(packaged, 'person'))) return packaged;
  return dev;
}

export function personModelDir(): string {
  return path.join(modelRoot(), 'person');
}

const sessions = new Map<string, any>();

/** 复用已加载的 ONNX 会话，避免每张图重复加载模型 */
export async function getSession(name: 'det' | 'rec' | 'yolo' | 'reid'): Promise<any> {
  if (sessions.has(name)) return sessions.get(name);
  const ort = require('onnxruntime-node');
  const file = path.join(personModelDir(), `${name}.onnx`);
  if (!fs.existsSync(file)) throw new Error(`缺少模型文件：${file}`);
  // OSNet 用同目录的 osnet.data 外部权重，onnruntime-node 会自动加载，无需额外选项
  const s = await ort.InferenceSession.create(file);
  sessions.set(name, s);
  return s;
}

export function ortTensor(): any {
  return require('onnxruntime-node').Tensor;
}

/** 通道优先(HWC→CHW) + 减均值除方差，返回 Float32Array [1,3,H,W] */
export function toChwTensor(
  rgb: Buffer,
  width: number,
  height: number,
  mean: number[],
  std: number[],
  scale = 1 / 255,
): Float32Array {
  const out = new Float32Array(3 * width * height);
  const plane = width * height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 3;
      const dst = y * width + x;
      out[dst] = (rgb[src] * scale - mean[0]) / std[0];
      out[plane + dst] = (rgb[src + 1] * scale - mean[1]) / std[1];
      out[2 * plane + dst] = (rgb[src + 2] * scale - mean[2]) / std[2];
    }
  }
  return out;
}

export function l2normalize(v: Float32Array | number[]): number[] {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum) || 1;
  const out = new Array<number>(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

export function cosine(a: number[] | Float32Array, b: number[] | Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/** IoU，用于 NMS */
export function iou(a: number[], b: number[]): number {
  const ix1 = Math.max(a[0], b[0]), iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]), iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1), ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

export function nms(boxes: { bbox: number[]; score: number; [k: string]: any }[], threshold: number): typeof boxes {
  const order = boxes.slice().sort((a, b) => b.score - a.score);
  const keep: typeof boxes = [];
  while (order.length) {
    const cur = order.shift()!;
    keep.push(cur);
    for (let i = order.length - 1; i >= 0; i--) {
      if (iou(cur.bbox, order[i].bbox) > threshold) order.splice(i, 1);
    }
  }
  return keep;
}
