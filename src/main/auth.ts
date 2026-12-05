import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes, pbkdf2Sync, timingSafeEqual } from 'crypto';

/**
 * 应用启动密码：哈希与盐写入 userData/auth.json（只存哈希，不存明文）。
 * 解锁状态只保存在本模块内存，进程重启必然回到锁定态，因此每次启动都要输入密码。
 */
const AUTH_VERSION = 1;
const PBKDF2_ROUNDS = 120000;
const SALT_LEN = 16;
const KEY_LEN = 32;

interface AuthConfig {
  version: number;
  salt: string;
  hash: string;
}

let unlocked = false;

function configPath(): string {
  return path.join(app.getPath('userData'), 'auth.json');
}

function readConfig(): AuthConfig | null {
  try {
    const p = configPath();
    if (!fs.existsSync(p)) return null;
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8')) as AuthConfig;
    if (cfg && cfg.version === AUTH_VERSION && cfg.salt && cfg.hash) return cfg;
    return null;
  } catch {
    return null;
  }
}

function writeConfig(password: string): void {
  const salt = randomBytes(SALT_LEN);
  const hash = pbkdf2Sync(password, salt, PBKDF2_ROUNDS, KEY_LEN, 'sha256');
  const cfg: AuthConfig = {
    version: AUTH_VERSION,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
  };
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(cfg), { mode: 0o600 });
}

/** 是否已设置启动密码 */
export function hasPassword(): boolean {
  return readConfig() !== null;
}

/** 当前是否已解锁（仅内存态，重启为 false） */
export function isUnlocked(): boolean {
  return unlocked;
}

/** 设置或修改密码：写入新的盐与哈希，并保持解锁 */
export function setPassword(password: string): void {
  if (!password) throw new Error('密码不能为空');
  writeConfig(password);
  unlocked = true;
}

/** 校验密码；成功后在内存中解锁 */
export function verifyPassword(password: string): boolean {
  const cfg = readConfig();
  if (!cfg) return false;
  let expected: Buffer;
  let actual: Buffer;
  try {
    expected = Buffer.from(cfg.hash, 'hex');
    actual = pbkdf2Sync(password, Buffer.from(cfg.salt, 'hex'), PBKDF2_ROUNDS, KEY_LEN, 'sha256');
  } catch {
    return false;
  }
  const ok = expected.length === actual.length && timingSafeEqual(expected, actual);
  if (ok) unlocked = true;
  return ok;
}

/** 修改密码：需提供旧密码，校验通过才更新 */
export function changePassword(oldPassword: string, newPassword: string): boolean {
  if (!verifyPassword(oldPassword)) return false;
  setPassword(newPassword);
  return true;
}

/** 锁定：清空内存解锁态，不触碰已保存的密码配置 */
export function lockApp(): void {
  unlocked = false;
}

/** 移除密码配置（关闭启动密码），需先解锁 */
export function removePassword(): void {
  if (!unlocked) throw new Error('请先解锁');
  const p = configPath();
  if (fs.existsSync(p)) fs.unlinkSync(p);
}
