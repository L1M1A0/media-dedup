export type MediaKind = 'image' | 'video';

/** 音频分析记录：按归一化路径唯一，供所有扫描记录/合并记录按路径关联引用 */
export interface AudioRecord {
  pathKey: string;
  path: string;
  fileKey: string;
  signature: string;
  bitrate: number;
  codec: string;
  sampleRate: number;
  duration: number;
  fingerprints: string[];
  analyzedAt: number;
}

export interface MediaFile {
  id: number;
  path: string;
  name: string;
  kind: MediaKind;
  size: number;
  mtimeMs: number;
  width: number;
  height: number;
  duration: number;
  sha256: string;
  phash: string;
  dhash: string;
  thumbnail: string;
  frameHashes: string[];
  frameTimes: number[];
  contentStartSec: number;
  fps: number;
  bitrate: number;
  dataRate: number;
  format: string;
  codec: string;
  analyzedAt: number;
}

export interface FrameRecord {
  id: number;
  fileKey: string;
  signature: string;
  path: string;
  name: string;
  kind: MediaKind;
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
  createdAt: number;
}

export interface MediaGroup {
  id: number;
  kind: 'visual' | 'exact' | 'face' | 'person' | 'audio';
  label: string;
  score: number;
  members: number[];
  representativeId: number;
  createdAt: number;
}

export interface ScanOptions {
  recursive: boolean;
  includeImages: boolean;
  includeVideos: boolean;
  sampleFrames: number;
  thumbnailSize: number;
  skipIntro: boolean;
  useHistory: boolean;
  /** 扫描时顺带分析音轨（视频无音轨则跳过），音频数据按路径独立入库 */
  analyzeAudio: boolean;
  /** 增量重扫时移除已确认失效（不在路径下、也未按内容找到移动位置）的记录 */
  removeMissing?: boolean;
  concurrency: number;
}

export interface ScanProgress {
  phase: 'scan' | 'hash' | 'fingerprint' | 'group' | 'done' | 'cancelled' | 'error';
  current: number;
  total: number;
  message: string;
}

export interface ScanResult {
  scanned: number;
  failed: number;
  reused: number;
  /** 因命中“跳过已记录文件”而被跳过的数量 */
  skipped: number;
  /** 按内容识别为已移动文件并更正路径的数量 */
  relocated: number;
  /** 路径更正明细（旧路径 → 新路径） */
  relocations?: PathRelocation[];
  /** 本次重新扫描自动同步到的合并记录数量 */
  syncedMerged?: number;
  /** 本次按内容排查后仍确认失效、已移除的记录数 */
  removedStale?: number;
  /** 本次按内容识别为移动到其它位置、因此保留的记录数 */
  keptMoved?: number;
  /** 本次移除的“指向同一真实文件的幽灵记录”数（候选路径已被另一条真实记录占用） */
  removedDuplicateRefs?: number;
  /** 本次新增分析的音轨数量 */
  audioAnalyzed?: number;
  cancelled: boolean;
}

/** 内容一致但路径变化的文件更正记录 */
export interface PathRelocation {
  id: number;
  oldPath: string;
  newPath: string;
  name: string;
  sha256: string;
}

/** 一次扫描结果的快照，命名为 文件名_日期_时间，可直接载入复用 */
export interface ScanSnapshot {
  id: number;
  name: string;
  root: string;
  roots: string[];
  note: string;
  ignoredRoots: string[];
  createdAt: number;
  fileCount: number;
  groupCount: number;
  personGroupCount: number;
  personRecordCount: number;
  /** 由多条记录合并而来，重新扫描其中某条路径时会自动同步 */
  isMerged?: boolean;
  /** 合并来源记录 ID，保留原记录模式下才有意义 */
  sourceSnapshotIds?: number[];
}

export interface ScanSnapshotDetail extends ScanSnapshot {
  files: MediaFile[];
  groups: MediaGroup[];
  personGroups: MediaGroup[];
  personRecords: PersonRecord[];
}

export interface ScanStats {
  files: number;
  frameRecords: number;
  personRecords: number;
  audioRecords: number;
  groups: number;
  dbPath: string;
}

export type CollisionPolicy = 'rename' | 'skip' | 'overwrite' | 'ask';

export interface OrganizeOptions {
  baseFileId: number;
  fileIds: number[];
  collisionPolicy: CollisionPolicy;
  overwriteDecisions?: Record<number, boolean>;
}

export interface OrganizePlanItem {
  fileId: number;
  sourcePath: string;
  targetPath: string;
  originalName: string;
  finalName: string;
  nameRule: 'same-name-numbered' | 'different-name-prefixed';
  collision: boolean;
  willOverwrite: boolean;
}

export interface OrganizeResult {
  batchId: string;
  moved: number;
  overwritten: number;
  failed: { path: string; reason: string }[];
}

export interface MoveRecord {
  id: number;
  batchId: string;
  sourcePath: string;
  targetPath: string;
  sha256: string;
  movedAt: number;
  overwritten: number;
}

export interface MoveResult {
  batchId: string;
  moved: number;
  failed: { path: string; reason: string }[];
}

export interface DeleteRecord {
  id: number;
  batchId: string;
  path: string;
  name: string;
  sha256: string;
  deletedAt: number;
}

export interface DeleteResult {
  batchId: string;
  deleted: number;
  failed: { path: string; reason: string }[];
}

export interface FaceCluster {
  id: number;
  label: string;
  members: number[];
  representativeId: number;
}

/** 人物识别采用的证据类型 */
export type DetectType = 'face' | 'body' | 'none';

/** 分层识别开关 */
export interface PersonAnalyzeOptions {
  face: boolean;
  body: boolean;
  motion: boolean;
  faceThreshold: number;
  bodyThreshold: number;
  minConfidence: number;
  useHistory: boolean;
}

/** 单条人物分析记录（持久化，供下次扫描复用比对） */
export interface PersonRecord {
  id: number;
  fileId: number;
  /** 绑定的扫描记录 ID，0 表示未绑定 */
  snapshotId?: number;
  fileKey: string;
  signature: string;
  detectType: DetectType;
  timeSec: number;
  bbox: number[];
  embedding: number[];
  motion: number[];
  confidence: number;
  clusterId: number;
  createdAt: number;
}

/** 人物聚类分组 */
export interface PersonCluster {
  id: number;
  label: string;
  evidence: DetectType | 'mixed';
  members: number[];
  representativeId: number;
  score: number;
  sightings: { fileId: number; timeSec: number; detectType: DetectType }[];
}

export const DEFAULT_PERSON_OPTIONS: PersonAnalyzeOptions = {
  face: true,
  body: true,
  motion: false,
  faceThreshold: 0.3,
  bodyThreshold: 0.5,
  minConfidence: 0.5,
  useHistory: true,
};

export const DEFAULT_SCAN_OPTIONS: ScanOptions = {
  recursive: true,
  includeImages: true,
  includeVideos: true,
  sampleFrames: 12,
  thumbnailSize: 256,
  skipIntro: true,
  useHistory: true,
  analyzeAudio: true,
  concurrency: 2,
};
