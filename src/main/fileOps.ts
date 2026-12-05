import * as fs from 'fs';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import type {
  OrganizeOptions, OrganizePlanItem, OrganizeResult,
} from '../shared/types';
import { getFileById, insertMoveRecord, getAllMoveRecords, deleteMoveRecordsByBatch } from './db';

function hashOf(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function nameParts(name: string): { base: string; ext: string } {
  const ext = path.extname(name);
  return { base: path.basename(name, ext), ext };
}

function uniqueNumbered(targetDir: string, base: string, ext: string, start: number, reserved: Set<string>): { name: string; n: number } {
  let n = start;
  let candidate = `${base}_${n}${ext}`;
  while (fs.existsSync(path.join(targetDir, candidate)) || reserved.has(candidate.toLowerCase())) {
    n++;
    candidate = `${base}_${n}${ext}`;
  }
  reserved.add(candidate.toLowerCase());
  return { name: candidate, n };
}

export function buildOrganizePlan(options: OrganizeOptions): OrganizePlanItem[] {
  const base = getFileById(options.baseFileId);
  if (!base) return [];
  const targetDir = path.dirname(base.path);
  const baseName = nameParts(base.name);
  const reserved = new Set<string>();
  const plan: OrganizePlanItem[] = [];
  let seq = 0;

  for (const id of options.fileIds) {
    if (id === options.baseFileId) continue;
    const file = getFileById(id);
    if (!file || path.resolve(file.path) === path.resolve(base.path)) continue;
    const sourceName = nameParts(file.name);
    const sameName = sourceName.base.toLowerCase() === baseName.base.toLowerCase();
    let finalName: string;
    let nameRule: OrganizePlanItem['nameRule'];

    if (sameName) {
      const numbered = uniqueNumbered(targetDir, baseName.base, sourceName.ext || baseName.ext, seq + 1, reserved);
      finalName = numbered.name;
      seq = numbered.n;
      nameRule = 'same-name-numbered';
    } else {
      finalName = `${baseName.base}_${file.name}`;
      nameRule = 'different-name-prefixed';
    }

    const collision = fs.existsSync(path.join(targetDir, finalName)) || reserved.has(finalName.toLowerCase());
    const decision = options.overwriteDecisions?.[id];
    const willOverwrite = collision && (
      options.collisionPolicy === 'overwrite' ||
      (options.collisionPolicy === 'ask' && decision === true)
    );

    if (collision && options.collisionPolicy === 'rename' && !sameName) {
      const prefixedBase = `${baseName.base}_${sourceName.base}`;
      const numbered = uniqueNumbered(targetDir, prefixedBase, sourceName.ext, 1, reserved);
      finalName = numbered.name;
    }
    if (collision && options.collisionPolicy === 'skip') continue;
    reserved.add(finalName.toLowerCase());

    plan.push({
      fileId: id,
      sourcePath: file.path,
      targetPath: path.join(targetDir, finalName),
      originalName: file.name,
      finalName,
      nameRule,
      collision,
      willOverwrite,
    });
  }
  return plan;
}

export function executeOrganizePlan(plan: OrganizePlanItem[]): OrganizeResult {
  const batchId = randomUUID();
  const failed: OrganizeResult['failed'] = [];
  let moved = 0, overwritten = 0;

  for (const item of plan) {
    try {
      if (!fs.existsSync(item.sourcePath)) throw new Error('源文件不存在');
      const sourceHash = hashOf(item.sourcePath);
      if (fs.existsSync(item.targetPath)) {
        if (!item.willOverwrite) throw new Error('目标文件已存在，未覆盖');
        fs.unlinkSync(item.targetPath);
        overwritten++;
      }
      fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
      const sameVolume = path.parse(item.sourcePath).root.toLowerCase() === path.parse(item.targetPath).root.toLowerCase();
      if (sameVolume) {
        fs.renameSync(item.sourcePath, item.targetPath);
      } else {
        fs.copyFileSync(item.sourcePath, item.targetPath);
        if (hashOf(item.targetPath) !== sourceHash) {
          try { fs.unlinkSync(item.targetPath); } catch { /* ignore */ }
          throw new Error('复制后哈希校验失败');
        }
        fs.unlinkSync(item.sourcePath);
      }
      if (hashOf(item.targetPath) !== sourceHash) throw new Error('移动后哈希校验失败');
      insertMoveRecord({
        batchId, sourcePath: item.sourcePath, targetPath: item.targetPath,
        sha256: sourceHash, movedAt: Date.now(), overwritten: item.willOverwrite ? 1 : 0,
      });
      moved++;
    } catch (err: any) {
      failed.push({ path: item.sourcePath, reason: err?.message ?? String(err) });
    }
  }
  return { batchId, moved, overwritten, failed };
}

export function undoBatch(batchId: string): { restored: number; failed: { path: string; reason: string }[] } {
  const records = getAllMoveRecords().filter(r => r.batchId === batchId);
  const failed: { path: string; reason: string }[] = [];
  let restored = 0;

  for (const rec of records.sort((a, b) => b.id - a.id)) {
    try {
      if (!fs.existsSync(rec.targetPath)) throw new Error('目标文件不存在');
      if (hashOf(rec.targetPath) !== rec.sha256) throw new Error('文件已变更，拒绝回滚');
      fs.mkdirSync(path.dirname(rec.sourcePath), { recursive: true });
      let source = rec.sourcePath;
      if (fs.existsSync(source)) {
        const ext = path.extname(source);
        const base = path.basename(source, ext);
        let n = 1;
        while (fs.existsSync(source)) source = path.join(path.dirname(rec.sourcePath), `${base} (${n++})${ext}`);
      }
      fs.renameSync(rec.targetPath, source);
      restored++;
    } catch (err: any) {
      failed.push({ path: rec.targetPath, reason: err?.message ?? String(err) });
    }
  }
  if (failed.length === 0) deleteMoveRecordsByBatch(batchId);
  return { restored, failed };
}
