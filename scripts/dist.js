const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const pkgPath = path.join(root, 'package.json');
const originalPkg = fs.readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(originalPkg);

const parts = String(pkg.version || '0.0.0').split('.').map(Number);
const major = parts[0] || 0;
const minor = parts[1] || 0;
const nextVersion = `${major}.${minor + 1}.0`;

pkg.version = nextVersion;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

const outputDir = `release_${nextVersion}`;
console.log(`版本号：${parts.join('.')} -> ${nextVersion}`);
console.log(`输出目录：${outputDir}`);

// 写入构建信息，供应用「帮助」菜单显示版本号与打包日期
function writeBuildInfo() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const info = { version: nextVersion, buildDate: local, buildDateISO: now.toISOString() };
  const distDir = path.join(root, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'build-info.json'), JSON.stringify(info, null, 2), 'utf8');
  console.log(`构建信息：${local}`);
}

const target = process.argv[2] || '';
const builderArgs = ['electron-builder'];

if (target === 'win') {
  builderArgs.push('--win', '--x64');
} else if (target === 'mac') {
  builderArgs.push('--mac', '--universal');
}

builderArgs.push(`--config.directories.output=${outputDir}`);

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败，退出码 ${result.status}`);
  }
}

try {
  run('npm', ['run', 'build']);
  writeBuildInfo();
  run('npx', builderArgs);
} catch (error) {
  fs.writeFileSync(pkgPath, originalPkg, 'utf8');
  console.error(`打包失败，已恢复 package.json 版本：${error.message}`);
  process.exit(1);
}

console.log(`打包完成：${outputDir}`);
