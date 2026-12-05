import { app, BrowserWindow, Menu, dialog } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { setupIpc } from './ipc';

let mainWindow: BrowserWindow | null = null;

interface BuildInfo { version: string; buildDate: string; buildDateISO: string }

/** 读取打包时写入的构建信息（dist/build-info.json），开发模式返回回退值 */
function readBuildInfo(): BuildInfo {
  const fallback: BuildInfo = {
    version: app.getVersion(),
    buildDate: '开发模式（未打包）',
    buildDateISO: '',
  };
  try {
    const candidates = [
      path.join(__dirname, '..', 'build-info.json'),
      path.join(process.resourcesPath || '', 'app.asar', 'dist', 'build-info.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (data && data.version) return { version: data.version, buildDate: data.buildDate || '', buildDateISO: data.buildDateISO || '' };
      }
    }
  } catch { /* 读取失败时用回退值 */ }
  return fallback;
}

function setupAppMenu(): void {
  const isMac = process.platform === 'darwin';
  const about = () => {
    const info = readBuildInfo();
    dialog.showMessageBox({
      type: 'info',
      title: '关于 MediaDedup',
      message: 'MediaDedup - 相似图片与视频整理',
      detail: `版本号：${info.version}\n打包日期：${info.buildDate}\n\n本地识别，数据不上传。`,
      buttons: ['确定'],
    });
  };
  const helpSubmenu: Electron.MenuItemConstructorOptions[] = [
    { label: '关于 MediaDedup', click: about },
  ];
  if (!isMac) helpSubmenu.push({ type: 'separator' });

  const template: Electron.MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: app.getName(),
      submenu: [
        { role: 'about', label: '关于本应用', click: about },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '显示全部' },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    });
  }
  template.push({
    label: '编辑',
    submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
    ],
  });
  template.push({
    label: '视图',
    submenu: [
      { role: 'reload', label: '重新加载' },
      { role: 'toggleDevTools', label: '开发者工具' },
      { type: 'separator' },
      { role: 'resetZoom', label: '重置缩放' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '全屏' },
    ],
  });
  if (!isMac) helpSubmenu.push({ label: '退出', role: 'quit' });
  template.push({ label: '帮助', submenu: helpSubmenu });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'MediaDedup - 相似图片与视频整理',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const isDev = !app.isPackaged;
  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  setupAppMenu();
  setupIpc(() => mainWindow);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
