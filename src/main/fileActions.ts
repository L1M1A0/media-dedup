import * as fs from 'fs';
import { shell, dialog } from 'electron';
import { randomUUID, createHash } from 'crypto';
import type { DeleteRecord, DeleteResult } from '../shared/types';
import { getFileById, insertDeleteRecord, getAllDeleteRecords, deleteFilesByPaths } from './db';

export async function openFile(filePath: string): Promise<string | null> {
  if (!fs.existsSync(filePath)) return '文件不存在或已被移动';
  const err = await shell.openPath(filePath);
  return err || null;
}

export async function openFileWith(filePath: string, playerPath: string): Promise<string | null> {
  if (!fs.existsSync(filePath)) return '文件不存在或已被移动';
  if (!fs.existsSync(playerPath)) return '播放器路径不存在';
  const { spawn } = require('child_process') as typeof import('child_process');
  try {
    spawn(playerPath, [filePath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return null;
  } catch (e: any) {
    return e?.message ?? String(e);
  }
}

/**
 * spawn 文件管理器用的选项。
 * 关键：绝不能带 windowsHide —— Windows 上它等价于 CREATE_NO_WINDOW，
 * 会让 explorer 的新窗口不显示，表现为「点了定位文件却没反应」。
 */
export const REVEAL_SPAWN_OPTIONS = { detached: true, stdio: 'ignore' as const };

/**
 * 构造「在新窗口打开文件所在目录并选中该文件」的系统命令。
 * - Windows: explorer.exe /n, /select, <文件>
 *   /n 强制新窗口（即使该文件夹窗口已存在也并存），/select 在目录中选中文件。
 *   拆成三个独立参数：路径含空格时只有路径被引号包裹，开关不会被一起包进引号导致解析失败。
 * - macOS:   open -n -R <文件>   -n 新窗口，-R 在 Finder 中显示并选中文件。
 * - 其它平台返回 null，由调用方降级到 shell.showItemInFolder。
 *
 * 抽成纯函数便于在不启动图形文件管理器的环境里验证命令是否正确。
 */
export function buildRevealCommand(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } | null {
  if (platform === 'win32') {
    return { cmd: 'explorer.exe', args: ['/n,', '/select,', filePath] };
  }
  if (platform === 'darwin') {
    return { cmd: 'open', args: ['-n', '-R', filePath] };
  }
  return null;
}

export async function revealFile(filePath: string): Promise<string | null> {
  if (!fs.existsSync(filePath)) return '文件不存在或已被移动';
  try {
    const spec = buildRevealCommand(filePath);
    if (spec) {
      const { spawn } = require('child_process') as typeof import('child_process');
      const child = spawn(spec.cmd, spec.args, REVEAL_SPAWN_OPTIONS);
      // explorer.exe 通常以「转发给已运行实例后自身退出」的方式工作，
      // 若连启动都失败则降级到 Electron 自带的定位能力。
      child.on('error', () => {
        try { shell.showItemInFolder(filePath); } catch (_) { /* 兜底也失败则忽略 */ }
      });
      child.unref();
    } else {
      await shell.showItemInFolder(filePath);
    }
    return null;
  } catch (e: any) {
    return e?.message ?? String(e);
  }
}

export async function pickPlayer(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: '选择视频播放器',
    properties: ['openFile'],
    filters: [
      { name: '可执行文件', extensions: ['exe', 'app', 'sh', 'bat', 'cmd'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  return result.canceled ? null : result.filePaths[0];
}

export async function deleteFiles(fileIds: number[]): Promise<DeleteResult> {
  const batchId = randomUUID();
  const failed: DeleteResult['failed'] = [];
  let deleted = 0;
  const removedPaths: string[] = [];

  for (const id of fileIds) {
    const file = getFileById(id);
    if (!file) continue;
    if (!fs.existsSync(file.path)) {
      failed.push({ path: file.path, reason: '文件不存在或已被移动' });
      continue;
    }
    try {
      let sha256 = file.sha256;
      if (!sha256 || sha256.length !== 64) {
        sha256 = createHash('sha256').update(fs.readFileSync(file.path)).digest('hex');
      }
      await shell.trashItem(file.path);
      insertDeleteRecord({
        batchId, path: file.path, name: file.name,
        sha256, deletedAt: Date.now(),
      });
      removedPaths.push(file.path);
      deleted++;
    } catch (e: any) {
      failed.push({ path: file.path, reason: e?.message ?? String(e) });
    }
  }

  if (removedPaths.length) deleteFilesByPaths(removedPaths);
  return { batchId, deleted, failed };
}

export function getDeleteHistory(): DeleteRecord[] {
  return getAllDeleteRecords();
}
