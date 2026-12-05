import * as path from 'path';
import * as fs from 'fs';
import { app } from 'electron';
import type { FaceCluster } from '../shared/types';
import { getAllFiles, getFilesByIds } from './db';

let session: any = null;

function modelPath(): string {
  const packaged = path.join(process.resourcesPath || '', 'models', 'buffalo_s');
  const dev = path.join(app.getAppPath(), 'models', 'buffalo_s');
  return fs.existsSync(packaged) ? packaged : dev;
}

export function isFaceModelAvailable(): boolean {
  const p = modelPath();
  return fs.existsSync(path.join(p, 'det.onnx')) && fs.existsSync(path.join(p, 'rec.onnx'));
}

async function getSession(): Promise<any> {
  if (session) return session;
  if (!isFaceModelAvailable()) throw new Error('人脸模型未安装，请将 buffalo_s 模型放到 models/buffalo_s 目录');
  const ort = require('onnxruntime-node');
  session = await ort.InferenceSession.create(path.join(modelPath(), 'rec.onnx'));
  return session;
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function dataUrlToBuffer(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
}

export async function clusterFaces(threshold = 0.4): Promise<FaceCluster[]> {
  const sess = await getSession();
  const ort = require('onnxruntime-node');
  const files = getAllFiles().filter(f => f.thumbnail);

  const embeddings: { id: number; vector: Float32Array }[] = [];
  for (const f of files) {
    try {
      const img = require('sharp')(dataUrlToBuffer(f.thumbnail))
        .resize(112, 112, { fit: 'cover' })
        .removeAlpha()
        .raw()
        .toBufferSync();
      const input = new Float32Array(112 * 112 * 3);
      for (let i = 0; i < input.length / 3; i++) {
        input[i * 3] = (img[i * 3] / 255 - 0.5) / 0.5;
        input[i * 3 + 1] = (img[i * 3 + 1] / 255 - 0.5) / 0.5;
        input[i * 3 + 2] = (img[i * 3 + 2] / 255 - 0.5) / 0.5;
      }
      const inputName = sess.inputNames[0];
      const tensor = new ort.Tensor('float32', input, [1, 3, 112, 112]);
      const output = await sess.run({ [inputName]: tensor });
      const vec = Object.values(output)[0] as any;
      embeddings.push({ id: f.id, vector: new Float32Array(Array.from(vec.data as Float32Array)) });
    } catch { /* skip */ }
  }

  const clusters: FaceCluster[] = [];
  const assigned = new Set<number>();
  for (let i = 0; i < embeddings.length; i++) {
    if (assigned.has(embeddings[i].id)) continue;
    const members = [embeddings[i].id];
    assigned.add(embeddings[i].id);
    for (let j = i + 1; j < embeddings.length; j++) {
      if (assigned.has(embeddings[j].id)) continue;
      if (cosine(embeddings[i].vector, embeddings[j].vector) >= threshold) {
        members.push(embeddings[j].id);
        assigned.add(embeddings[j].id);
      }
    }
    if (members.length >= 2) {
      clusters.push({
        id: clusters.length + 1,
        label: `人物 ${clusters.length + 1}`,
        members,
        representativeId: members[0],
      });
    }
  }
  return clusters;
}
