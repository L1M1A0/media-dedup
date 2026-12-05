import * as fs from 'fs';
import type { MediaFile, MediaGroup } from '../shared/types';
import { getAllFiles, saveGroups, getAllGroups } from './db';
import { hammingDistance } from './fingerprint';

export interface GroupOptions {
  phashThreshold: number;
  minGroupSize: number;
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
 * 供“多记录相似查找”复用的内容相似度：字节完全相同=100，画面相似=百分比，0=不相似。
 * 逻辑与下面 buildGroups 的 visual/exact 判定保持一致，单独导出避免改动现有分组行为。
 */
export function contentSimilarityScore(a: MediaFile, b: MediaFile, threshold: number): number {
  if (a.sha256 && a.sha256 === b.sha256) return 100;
  if (!a.phash || !b.phash) return 0;
  if (a.kind === 'video' && b.kind === 'video') {
    const af = a.frameHashes ?? [], bf = b.frameHashes ?? [];
    if (af.length >= 2 && bf.length >= 2) {
      let matched = 0, bestTotal = 0;
      for (const hash of af) {
        let best = 64;
        for (const other of bf) best = Math.min(best, hammingDistance(hash, other));
        bestTotal += best;
        if (best <= threshold) matched++;
      }
      const ratio = matched / af.length;
      const avgDist = bestTotal / af.length;
      if (ratio >= 0.34 && avgDist <= 20) {
        return Math.round(Math.max(ratio * 100, (1 - avgDist / 64) * 100));
      }
    }
  }
  const d1 = hammingDistance(a.phash, b.phash);
  const d2 = hammingDistance(a.dhash, b.dhash);
  const maxD = Math.max(d1, d2);
  return maxD <= threshold ? Math.round((1 - maxD / 64) * 100) : 0;
}

function buildGroups(
  files: MediaFile[],
  kind: 'exact' | 'visual',
  threshold: number,
  minSize: number,
): Omit<MediaGroup, 'id'>[] {
  const uf = new UnionFind(files.length);
  const multiFrameSimilarity = (a: MediaFile, b: MediaFile): number => {
    const af = a.frameHashes ?? [], bf = b.frameHashes ?? [];
    if (af.length < 2 || bf.length < 2) return 0;
    let matched = 0, bestTotal = 0;
    for (const hash of af) {
      let best = 64;
      for (const other of bf) best = Math.min(best, hammingDistance(hash, other));
      bestTotal += best;
      if (best <= threshold) matched++;
    }
    const ratio = matched / af.length;
    const avgDist = bestTotal / af.length;
    if (ratio >= 0.34 && avgDist <= 20) return Math.round(Math.max(ratio * 100, (1 - avgDist / 64) * 100));
    return 0;
  };
  const isSimilar = (a: MediaFile, b: MediaFile): number => {
    if (kind === 'exact') return a.sha256 && a.sha256 === b.sha256 ? 100 : 0;
    if (!a.phash || !b.phash) return 0;
    if (a.kind === 'video' && b.kind === 'video') {
      const mf = multiFrameSimilarity(a, b);
      if (mf > 0) return mf;
    }
    const d1 = hammingDistance(a.phash, b.phash);
    const d2 = hammingDistance(a.dhash, b.dhash);
    const maxD = Math.max(d1, d2);
    return maxD <= threshold ? Math.round((1 - maxD / 64) * 100) : 0;
  };

  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      if (isSimilar(files[i], files[j]) > 0) uf.union(i, j);
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < files.length; i++) {
    const root = uf.find(i);
    if (!buckets.has(root)) buckets.set(root, []);
    buckets.get(root)!.push(i);
  }

  const groups: Omit<MediaGroup, 'id'>[] = [];
  for (const indices of buckets.values()) {
    if (indices.length < minSize) continue;
    const members = indices.map(i => files[i].id);
    const repFile = files[indices[0]];
    const others = indices.slice(1).map(i => files[i]);
    const score = others.length
      ? Math.round(others.reduce((sum, f) => sum + isSimilar(repFile, f), 0) / others.length)
      : 100;
    groups.push({
      kind, label: kind === 'exact' ? '完全重复' : '内容相似',
      score, members, representativeId: repFile.id, createdAt: Date.now(),
    });
  }
  return groups;
}

/**
 * 纯函数版内容分组：只根据传入的文件算 exact/visual 组，不读写数据库。
 * 合并记录同步时需要基于“替换后的文件集合”重算分组，又不能破坏当前数据库。
 */
export function computeGroupsForFiles(files: MediaFile[], options: GroupOptions): MediaGroup[] {
  const exact = buildGroups(files, 'exact', 0, 2);
  const visual = buildGroups(files, 'visual', options.phashThreshold, 2);
  const covered = new Set(exact.flatMap(g => g.members));
  const exactReps = new Set(exact.map(g => g.representativeId));
  const visualOnly = visual
    // 完全重复组会单独展示，但不能把其中的代表文件也一起剔除，否则
    // "原图 + 副本 + 重新压缩版" 里的重新压缩版会变成孤儿，谁都组不上。
    .map(g => ({
      ...g,
      members: g.members.filter(id => !covered.has(id) || exactReps.has(id)),
    }))
    .filter(g => g.members.length >= 2)
    .map(g => ({ ...g, representativeId: g.members[0] }));
  return [...exact, ...visualOnly].map((g, i) => ({ ...g, id: i + 1 }));
}

export function computeGroups(options: GroupOptions): MediaGroup[] {
  const files = getAllFiles();
  const groups = computeGroupsForFiles(files, options);
  // 人物/人脸分组是另一套分析结果，重新按内容分组时不能把它们清掉。
  const kept = getAllGroups().filter(g => g.kind === 'person' || g.kind === 'face');
  saveGroups([
    ...groups.map(g => ({
      kind: g.kind, label: g.label, score: g.score,
      members: g.members, representativeId: g.representativeId,
    })),
    ...kept.map(g => ({
      kind: g.kind, label: g.label, score: g.score,
      members: g.members, representativeId: g.representativeId,
    })),
  ]);
  return getAllGroups();
}

export interface RefreshGroupsResult {
  groups: MediaGroup[];
  removedGroups: number;
  removedFiles: number;
}

function fileStillExists(filePath: string): boolean {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

/**
 * 刷新分组：按数据库里记录的实际路径检查文件是否还存在。
 * 用户可能已在外部删除文件、或用覆盖方式处理掉了重复项；这些成员会从分组里剔除，
 * 组内剩余不足 2 个文件时整组移除。只清理分组展示，不删除历史记录，
 * 外部存储临时不可用时也不会误伤文件库。
 */
export function refreshGroups(): RefreshGroupsResult {
  const files = getAllFiles();
  const byId = new Map(files.map(f => [f.id, f]));
  const missingIds = new Set<number>();
  const kept: Omit<MediaGroup, 'id' | 'createdAt'>[] = [];
  const before = getAllGroups().length;

  for (const g of getAllGroups()) {
    const members = g.members.filter(id => {
      const f = byId.get(id);
      if (!f || !fileStillExists(f.path)) {
        missingIds.add(id);
        return false;
      }
      return true;
    });
    if (members.length < 2) continue;
    kept.push({
      kind: g.kind, label: g.label, score: g.score,
      members,
      representativeId: members.includes(g.representativeId) ? g.representativeId : members[0],
    });
  }

  saveGroups(kept);
  return {
    groups: getAllGroups(),
    removedGroups: before - kept.length,
    removedFiles: missingIds.size,
  };
}
