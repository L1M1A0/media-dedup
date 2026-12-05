import sharp from 'sharp';
import { getSession, ortTensor, toChwTensor, nms } from './onnxUtil';

export interface Detection {
  bbox: number[];        // [x1, y1, x2, y2] 原图坐标
  score: number;
  landmarks?: number[];  // 5 点 (x,y)*5 原图坐标（人脸）
  keypoints?: number[];  // 人体关键点（预留）
}

interface Letterbox { image: Buffer; scaleX: number; scaleY: number; padX: number; padY: number; width: number; height: number }

/**
 * 拉伸缩放到目标方形（SCRFD / YOLO 训练时均用 warp 拉伸，非 letterbox）。
 * 记录 x/y 方向缩放比，用于把检测坐标还原到原图。
 */
async function letterbox(input: Buffer, target = 640): Promise<Letterbox> {
  const meta = await sharp(input).metadata();
  const w = meta.width || target, h = meta.height || target;
  const image = await sharp(input).resize(target, target, { fit: 'fill' }).png().toBuffer();
  return { image, scaleX: w / target, scaleY: h / target, padX: 0, padY: 0, width: w, height: h };
}

function restoreBox(box: number[], lb: Letterbox): number[] {
  return [
    Math.max(0, (box[0] - lb.padX) * lb.scaleX),
    Math.max(0, (box[1] - lb.padY) * lb.scaleY),
    Math.min(lb.width, (box[2] - lb.padX) * lb.scaleX),
    Math.min(lb.height, (box[3] - lb.padY) * lb.scaleY),
  ];
}

function restorePoints(pts: number[], lb: Letterbox): number[] {
  return pts.map((v, i) => (i % 2 === 0 ? (v - lb.padX) * lb.scaleX : (v - lb.padY) * lb.scaleY));
}

/** 生成 SCRFD 的 anchor 中心点：每个 stride 上 feat 网格 (i+0.5)*stride */
function makeAnchors(stride: number): number[] {
  const feat = 640 / stride; // 80 / 40 / 20
  const pts: number[] = [];
  for (let y = 0; y < feat; y++) {
    for (let x = 0; x < feat; x++) {
      const cx = (x + 0.5) * stride, cy = (y + 0.5) * stride;
      // 每个位置 2 个 anchor（SCRFD 的 anchor centering 2x）
      pts.push(cx, cy, cx, cy);
    }
  }
  return pts;
}

const STRIDES = [8, 16, 32];
const OUTPUT_IDS = [
  ['443', '446', '449'],
  ['468', '471', '474'],
  ['493', '496', '499'],
];

/** SCRFD 人脸检测：输出框 + 5 点关键点 */
export async function detectFaces(input: Buffer, threshold = 0.5): Promise<Detection[]> {
  const sess = await getSession('det');
  const T = ortTensor();
  const lb = await letterbox(input, 640);
  const raw = await sharp(lb.image).resize(640, 640).removeAlpha().raw().toBuffer();
  const data = toChwTensor(raw, 640, 640, [127.5, 127.5, 127.5], [127.5, 127.5, 127.5], 1);
  const feeds: any = { [sess.inputNames[0]]: new T('float32', data, [1, 3, 640, 640]) };
  const outputs = await sess.run(feeds);

  const detections: Detection[] = [];
  for (let s = 0; s < STRIDES.length; s++) {
    const stride = STRIDES[s];
    const [scoreId, bboxId, kpsId] = OUTPUT_IDS[s];
    const scores = (outputs[scoreId].data as Float32Array);
    const bboxes = (outputs[bboxId].data as Float32Array);
    const kpss = (outputs[kpsId].data as Float32Array);
    const anchors = makeAnchors(stride);
    const n = scores.length;
    for (let i = 0; i < n; i++) {
      const score = scores[i];
      if (score < threshold) continue;
      const ax = anchors[i * 2], ay = anchors[i * 2 + 1];
      // SCRFD 的 bbox/kps 输出是相对 stride 的偏移量，必须乘 stride
      const bbox = [
        ax - bboxes[i * 4] * stride, ay - bboxes[i * 4 + 1] * stride,
        ax + bboxes[i * 4 + 2] * stride, ay + bboxes[i * 4 + 3] * stride,
      ];
      const pts: number[] = [];
      for (let k = 0; k < 5; k++) {
        pts.push(ax + kpss[i * 10 + k * 2] * stride, ay + kpss[i * 10 + k * 2 + 1] * stride);
      }
      detections.push({ bbox: restoreBox(bbox, lb), score, landmarks: restorePoints(pts, lb) });
    }
  }
  return nms(detections, 0.4).slice(0, 20);
}

/** YOLO11n 人体检测：只取 person 类（index 0），输出框 + 置信度 */
export async function detectPersons(input: Buffer, threshold = 0.5): Promise<Detection[]> {
  const sess = await getSession('yolo');
  const T = ortTensor();
  const lb = await letterbox(input, 640);
  const raw = await sharp(lb.image).resize(640, 640).removeAlpha().raw().toBuffer();
  const data = toChwTensor(raw, 640, 640, [0, 0, 0], [1, 1, 1], 1 / 255);
  const outName = sess.outputNames[0];
  const output = await sess.run({ [sess.inputNames[0]]: new T('float32', data, [1, 3, 640, 640]) });
  const arr = output[outName].data as Float32Array;
  const anchors = 8400;
  const detections: Detection[] = [];
  // 输出布局 [84, 8400]：row0-3 = cx,cy,w,h；row4-83 = 80 个类别分数；person 为 class 0 → row4
  for (let a = 0; a < anchors; a++) {
    const personScore = arr[4 * anchors + a];
    if (personScore < threshold) continue;
    const cx = arr[0 * anchors + a];
    const cy = arr[1 * anchors + a];
    const bw = arr[2 * anchors + a];
    const bh = arr[3 * anchors + a];
    const x1 = cx - bw / 2, y1 = cy - bh / 2, x2 = cx + bw / 2, y2 = cy + bh / 2;
    detections.push({ bbox: restoreBox([x1, y1, x2, y2], lb), score: personScore });
  }
  return nms(detections, 0.45).slice(0, 20);
}
