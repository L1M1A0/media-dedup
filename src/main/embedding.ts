import sharp from 'sharp';
import { getSession, ortTensor, toChwTensor, l2normalize } from './onnxUtil';
import type { Detection } from './detector';

/** ArcFace 标准 112×112 的 5 点模板（左眼、右眼、鼻尖、左嘴角、右嘴角） */
const ARC_TEMPLATE = [
  38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366,
  41.5493, 92.3655, 70.7299, 92.2041,
];

/** 通过 5 点求相似变换矩阵，把检测到的人脸对齐到标准模板，再裁 112×112 */
async function alignFace(input: Buffer, landmarks: number[]): Promise<Buffer> {
  if (!landmarks || landmarks.length < 10) throw new Error('关键点不足');
  const src = landmarks;
  const dst = ARC_TEMPLATE;
  // 最小二乘相似变换（缩放+旋转+平移）
  let sxMean = 0, syMean = 0, dxMean = 0, dyMean = 0;
  for (let i = 0; i < 5; i++) {
    sxMean += src[i * 2]; syMean += src[i * 2 + 1];
    dxMean += dst[i * 2]; dyMean += dst[i * 2 + 1];
  }
  sxMean /= 5; syMean /= 5; dxMean /= 5; dyMean /= 5;
  let denom = 0, aNum = 0, bNum = 0;
  for (let i = 0; i < 5; i++) {
    const sx = src[i * 2] - sxMean, sy = src[i * 2 + 1] - syMean;
    const dx = dst[i * 2] - dxMean, dy = dst[i * 2 + 1] - dyMean;
    denom += sx * sx + sy * sy;
    aNum += sx * dx + sy * dy;
    bNum += sx * dy - sy * dx;
  }
  const a = aNum / denom, b = bNum / denom;
  const tx = dxMean - a * sxMean + b * syMean;
  const ty = dyMean - b * sxMean - a * syMean;
  // sharp affine 接受 2x2 矩阵 [a, b, c, d]，平移用 translate 选项
  const matrix: [number, number, number, number] = [a, b, -b, a];
  const transformed = await sharp(input)
    .affine(matrix, { odx: tx, ody: ty, background: { r: 0, g: 0, b: 0, alpha: 1 } })
    .png().toBuffer();
  return sharp(transformed).extract({ left: 0, top: 0, width: 112, height: 112 }).png().toBuffer();
}

/** 提取人脸身份向量（512 维，已归一化） */
export async function faceEmbedding(input: Buffer, face: Detection): Promise<number[]> {
  const aligned = await alignFace(input, face.landmarks!);
  const raw = await sharp(aligned).resize(112, 112).removeAlpha().raw().toBuffer();
  const T = ortTensor();
  const sess = await getSession('rec');
  const data = toChwTensor(raw, 112, 112, [127.5, 127.5, 127.5], [127.5, 127.5, 127.5], 1);
  const out: any = await sess.run({ [sess.inputNames[0]]: new T('float32', data, [1, 3, 112, 112]) });
  const vec = (out[sess.outputNames[0]].data as Float32Array);
  return l2normalize(vec);
}

/** 提取人体 ReID 向量（512 维，已归一化），输入 256(H)×128(W) */
export async function bodyEmbedding(input: Buffer, person: Detection): Promise<number[]> {
  const meta = await sharp(input).metadata();
  const iw = meta.width || 1, ih = meta.height || 1;
  const left = Math.max(0, Math.floor(person.bbox[0]));
  const top = Math.max(0, Math.floor(person.bbox[1]));
  const w = Math.max(1, Math.min(iw - left, Math.ceil(person.bbox[2] - person.bbox[0])));
  const h = Math.max(1, Math.min(ih - top, Math.ceil(person.bbox[3] - person.bbox[1])));
  const crop = await sharp(input).extract({ left, top, width: w, height: h })
    .resize(128, 256, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const T = ortTensor();
  const sess = await getSession('reid');
  // OSNet 常用 ImageNet 归一化；模型为 Qualcomm 导出，输入已含归一化时会有差异，这里用常规归一化
  const data = toChwTensor(crop, 128, 256, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225], 1 / 255);
  const out: any = await sess.run({ [sess.inputNames[0]]: new T('float32', data, [1, 3, 256, 128]) });
  const vec = (out[sess.outputNames[0]].data as Float32Array);
  return l2normalize(vec);
}
