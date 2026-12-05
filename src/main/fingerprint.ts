import * as crypto from 'crypto';
import * as fs from 'fs';
import sharp from 'sharp';

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function pixelsToGray(raw: Buffer, width: number, height: number): Float64Array {
  const gray = new Float64Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 3) {
    gray[i] = 0.299 * raw[p] + 0.587 * raw[p + 1] + 0.114 * raw[p + 2];
  }
  return gray;
}

function dct2D(input: Float64Array, size: number): Float64Array {
  const output = new Float64Array(size * size);
  const PI = Math.PI;
  for (let u = 0; u < size; u++) {
    for (let v = 0; v < size; v++) {
      let sum = 0;
      for (let x = 0; x < size; x++) {
        for (let y = 0; y < size; y++) {
          const value = input[x * size + y];
          sum += value * Math.cos(((2 * x + 1) * u * PI) / (2 * size)) * Math.cos(((2 * y + 1) * v * PI) / (2 * size));
        }
      }
      const cu = u === 0 ? 1 / Math.sqrt(2) : 1;
      const cv = v === 0 ? 1 / Math.sqrt(2) : 1;
      output[u * size + v] = (1 / 4) * cu * cv * sum;
    }
  }
  return output;
}

function bitsToHex(bits: number[]): string {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    let n = 0;
    for (let j = 0; j < 4; j++) n = (n << 1) | (bits[i + j] ?? 0);
    hex += n.toString(16);
  }
  return hex;
}

export async function computeHashes(
  filePath: string,
  thumbSize = 256,
  sizeOverride?: { width: number; height: number },
): Promise<{
  phash: string; dhash: string; width: number; height: number; thumbnail: string;
}> {
  const size = 32;
  // 一次解码同时产出：低分辨率灰度像素（算 pHash/dHash）+ 元数据 + 缩略图，
  // 避免原来对同一文件三次 sharp 解码（原图各开一次）。
  const image = sharp(filePath, { limitInputPixels: false });
  const metaPromise = image.metadata();
  const rawPromise = image.clone().resize(size + 1, size, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const thumbBufPromise = image.clone().resize(thumbSize, thumbSize, { fit: 'cover' }).jpeg({ quality: 72 }).toBuffer();
  const [{ data, info }, meta, thumbBuf] = await Promise.all([rawPromise, metaPromise, thumbBufPromise]);

  const gray = pixelsToGray(data, info.width, info.height);

  const lowFreq = new Float64Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) lowFreq[y * size + x] = gray[y * (size + 1) + x];
  }
  const dct = dct2D(lowFreq, size);
  const values: number[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) values.push(dct[y * size + x]);
  const median = [...values].sort((a, b) => a - b)[32];
  const phashBits = values.map(v => (v > median ? 1 : 0));

  const dhashBits: number[] = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const a = gray[y * (size + 1) + x];
      const b = gray[y * (size + 1) + x + 1];
      dhashBits.push(a > b ? 1 : 0);
    }
  }

  return {
    phash: bitsToHex(phashBits),
    dhash: bitsToHex(dhashBits),
    width: sizeOverride?.width ?? meta.width ?? 0,
    height: sizeOverride?.height ?? meta.height ?? 0,
    thumbnail: `data:image/jpeg;base64,${thumbBuf.toString('base64')}`,
  };
}

export interface FrameFeatures {
  phash: string;
  dhash: string;
  brightness: number;
  detail: number;
  histogram: number[];
}

export async function computeFrameFeatures(filePath: string): Promise<FrameFeatures> {
  const size = 32;
  const { data, info } = await sharp(filePath, { limitInputPixels: false })
    .resize(size + 1, size, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const gray = pixelsToGray(data, info.width, info.height);

  const lowFreq = new Float64Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) lowFreq[y * size + x] = gray[y * (size + 1) + x];
  }
  const dct = dct2D(lowFreq, size);
  const values: number[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) values.push(dct[y * size + x]);
  const median = [...values].sort((a, b) => a - b)[32];
  const phashBits = values.map(v => (v > median ? 1 : 0));

  const dhashBits: number[] = [];
  let brightness = 0;
  const histogram = new Array(64).fill(0);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const g = gray[y * (size + 1) + x];
      brightness += g;
      const bucket = Math.min(63, Math.floor(g / 4));
      histogram[bucket]++;
      dhashBits.push(g > gray[y * (size + 1) + x + 1] ? 1 : 0);
    }
  }
  brightness /= size * size;
  const nonzero = histogram.filter(v => v > 0).length;
  const detail = Math.log2(Math.max(1, nonzero)) / 6;

  return { phash: bitsToHex(phashBits), dhash: bitsToHex(dhashBits), brightness, detail, histogram };
}

export function histogramDistance(a: number[], b: number[]): number {
  const total = a.reduce((s, v) => s + v, 0) || 1;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
  return diff / (2 * total);
}

export function hammingDistance(a: string, b: string): number {
  if (a.length !== b.length) return 64;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    let v = x;
    while (v) { distance += v & 1; v >>>= 1; }
  }
  return distance;
}
