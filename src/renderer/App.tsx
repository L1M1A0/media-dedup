import React, { useEffect, useState, useCallback } from 'react';

interface Progress { phase: string; current: number; total: number; message: string; analyzed?: number; reused?: number; skipped?: number; failed?: number }
interface Group { id: number; kind: string; label: string; score: number; members: number[]; representativeId: number; crossPaths?: string[] }
interface FileInfo {
  id: number; name: string; path: string; kind: string; size: number;
  thumbnail: string; width: number; height: number; duration: number;
  fps?: number; bitrate?: number; dataRate?: number; format?: string; codec?: string;
  frameHashes?: string[]; frameTimes?: number[]; contentStartSec?: number;
}
interface ScanStats { files: number; frameRecords: number; personRecords: number; groups: number; dbPath: string }

function audioFillNote(audio?: AudioFillStats): string {
  if (!audio) return '';
  return `${audio.cancelled ? '音轨补齐已停止（保留已分析结果）' : '音轨按路径补齐'}：新分析 ${audio.analyzed}、跳过已有 ${audio.reused}、无音轨 ${audio.skipped}、失败 ${audio.failed}`;
}
interface PersonRecord {
  id: number; fileId: number; detectType: string; timeSec: number; bbox: number[];
  confidence: number; clusterId: number; createdAt: number;
}
interface PlanItem {
  fileId: number; sourcePath: string; targetPath: string; originalName: string;
  finalName: string; nameRule: string; collision: boolean; willOverwrite: boolean;
}
interface MoveResult { batchId: string; moved: number; overwritten: number; failed: { path: string; reason: string }[] }
interface DeleteResult { batchId: string; deleted: number; failed: { path: string; reason: string }[] }
type CollisionPolicy = 'rename' | 'skip' | 'overwrite' | 'ask';

const fmtSize = (n: number) => n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} KB`;
const fmtBitrate = (n: number) => n > 1e6 ? `${(n / 1e6).toFixed(1)} Mbps` : n ? `${(n / 1000).toFixed(0)} kbps` : '—';

/** 取文件所在目录（兼容 Windows 反斜杠和 POSIX 斜杠） */
const folderOf = (filePath: string): string => {
  const i = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return i > 0 ? filePath.slice(0, i) : '';
};
/** 同一目录不同写法归一，用于识别重复扫描 */
const normalizeRoot = (root: string): string => root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 扫描记录悬浮提示：显示主文件夹路径（可能多条）与备注 */
const snapshotTooltip = (s: any): string => {
  const roots: string[] = Array.isArray(s?.roots) && s.roots.length
    ? s.roots
    : (s?.root ? [s.root] : []);
  const lines = ['主文件夹：', ...(roots.length ? roots : ['（无）'])];
  if (s?.note) lines.push(`备注：${s.note}`);
  return lines.join('\n');
};

/** 只取末级文件夹名，用于人物分组下的小分组标题 */
const folderNameOf = (folder: string): string => {
  if (!folder) return '根目录';
  const i = Math.max(folder.lastIndexOf('/'), folder.lastIndexOf('\\'));
  return i >= 0 ? (folder.slice(i + 1) || folder) : folder;
};

/**
 * 判断文件归属于哪个主文件夹（roots 中最长的匹配前缀）。
 * 用归一化比较但返回原始路径，便于悬浮显示。
 */
const rootOfFile = (filePath: string, roots: string[]): string => {
  const n = normalizeRoot(filePath);
  let best = '';
  for (const r of roots || []) {
    const rk = normalizeRoot(r);
    if (!rk) continue;
    if ((n === rk || n.startsWith(`${rk}/`)) && rk.length > best.length) best = rk;
  }
  return best;
};

/** 相似组成员涉及的主文件夹（去重），超过 1 个即为跨路径相似组 */
const crossPathsOfGroup = (g: Group, fileMap: Map<number, FileInfo>, roots: string[]): string[] => {
  if (!roots.length) return [];
  const paths = new Set<string>();
  for (const id of g.members) {
    const f = fileMap.get(id);
    if (!f) continue;
    const r = rootOfFile(f.path, roots);
    if (r) paths.add(r);
  }
  return Array.from(paths);
};

function App() {
  const [roots, setRoots] = useState<string[]>([]);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [threshold, setThreshold] = useState(10);
  const [skipIntro, setSkipIntro] = useState(true);
  const [useHistory, setUseHistory] = useState(true);
  const [incrementalScan, setIncrementalScan] = useState(false);
  const [removeMissingOnRescan, setRemoveMissingOnRescan] = useState(false);
  const [concurrency, setConcurrency] = useState(2);
  const [scanStats, setScanStats] = useState<ScanStats | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [baseByGroup, setBaseByGroup] = useState<Record<number, number>>({});
  const [collisionPolicy, setCollisionPolicy] = useState<CollisionPolicy>('rename');
  const [plan, setPlan] = useState<PlanItem[]>([]);
  const [planBaseId, setPlanBaseId] = useState(0);
  const [askDecisions, setAskDecisions] = useState<Record<number, boolean>>({});
  const [result, setResult] = useState<MoveResult | null>(null);
  const [delResult, setDelResult] = useState<DeleteResult | null>(null);
  const [pendingDelete, setPendingDelete] = useState<number[]>([]);
  const [tab, setTab] = useState<'groups' | 'files' | 'history' | 'persons' | 'audio'>('groups');
  const [personFace, setPersonFace] = useState(true);
  const [personBody, setPersonBody] = useState(true);
  const [personMotion, setPersonMotion] = useState(false);
  const [faceThreshold, setFaceThreshold] = useState(0.3);
  const [bodyThreshold, setBodyThreshold] = useState(0.5);
  const [personProgress, setPersonProgress] = useState<Progress | null>(null);
  const [personRecords, setPersonRecords] = useState<PersonRecord[]>([]);
  /** 音频相似分组独立于视觉/人物分组，音频库按路径共享，不复制进扫描记录 */
  const [audioGroups, setAudioGroups] = useState<Group[]>([]);
  const [audioRecords, setAudioRecords] = useState<any[]>([]);
  const [audioThreshold, setAudioThreshold] = useState(85);
  const [audioProgress, setAudioProgress] = useState<Progress | null>(null);
  /** 音频分析断点续传：跳过已成功分析、上次保存的进度 */
  const [audioSkipSuccessful, setAudioSkipSuccessful] = useState(true);
  const [audioSavedProgress, setAudioSavedProgress] = useState<{
    snapshotId: number; cursor: number; total: number; analyzed: number; reused: number;
    skipped: number; failed: number; status: string; updatedAt: number;
  } | null>(null);
  const [modelsReady, setModelsReady] = useState<{ ready: boolean; missing: string[] } | null>(null);
  const [history, setHistory] = useState<any[]>([]);
  const [deleteHistory, setDeleteHistory] = useState<any[]>([]);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [snapshotId, setSnapshotId] = useState(0);
  const [scanRecordMode, setScanRecordMode] = useState<'new' | 'merge'>('new');
  const [snapshotIds, setSnapshotIds] = useState<number[]>([]);
  const [crossSources, setCrossSources] = useState<Record<number, string[]>>({});
  /** 当前视图涉及的主文件夹；合并/跨记录查找时用于识别相似组是否跨路径 */
  const [viewRoots, setViewRoots] = useState<string[]>([]);
  const [manageSnapshots, setManageSnapshots] = useState(false);
  const [pendingSnapshotDelete, setPendingSnapshotDelete] = useState<number[]>([]);
  const [renameTarget, setRenameTarget] = useState<{ id: number; name: string } | null>(null);
  const [mergeDialog, setMergeDialog] = useState<{ ids: number[]; name: string; keepOriginals: boolean } | null>(null);
  const [exportDialog, setExportDialog] = useState<{ ids: number[]; password: string; confirm: string } | null>(null);
  const [importDialog, setImportDialog] = useState<{ password: string } | null>(null);
  interface PathFixRoot {
    path: string; exists: boolean; ignored: boolean; fileCount: number;
    newPath: string; ignore: boolean; note: string;
  }
  const [pathFix, setPathFix] = useState<{ id: number; name: string; roots: PathFixRoot[] } | null>(null);
  const [message, setMessage] = useState('');
  const [relocationDetail, setRelocationDetail] = useState('');
  const [player, setPlayer] = useState(() => localStorage.getItem('mediadedup-player') || '');

  // 启动门禁：未确认解锁前，既不加载数据也不渲染主界面（含扫描记录名字）
  const [authReady, setAuthReady] = useState(false);
  const [authHasPassword, setAuthHasPassword] = useState(false);
  const [authUnlocked, setAuthUnlocked] = useState(false);
  const [authPwd, setAuthPwd] = useState('');
  const [authPwd2, setAuthPwd2] = useState('');
  const [authOldPwd, setAuthOldPwd] = useState('');
  const [authError, setAuthError] = useState('');
  const [authMode, setAuthMode] = useState<'unlock' | 'setup' | 'change'>('unlock');

  const refreshAudioView = useCallback(async () => {
    const [groups, records, savedProgress] = await Promise.all([
      window.electronAPI.getAudioGroups(),
      window.electronAPI.getAudioRecords(),
      window.electronAPI.getAudioProgress(),
    ]);
    setAudioGroups(groups as Group[]);
    setAudioRecords(records);
    setAudioSavedProgress(savedProgress);
  }, []);

  const loadCoreData = useCallback(async () => {
    window.electronAPI.getScanStats().then(setScanStats).catch(() => {});
    window.electronAPI.personModelsReady().then(setModelsReady).catch(() => {});
    window.electronAPI.getAudioGroups().then(list => setAudioGroups(list as Group[])).catch(() => {});
    window.electronAPI.getAudioRecords().then(setAudioRecords).catch(() => {});
    window.electronAPI.getScanSnapshots().then(list => {
      setSnapshots(list);
      if (list[0]) setSnapshotId(list[0].id);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    // 进度事件监听不涉及记录内容，可提前注册
    window.electronAPI.onScanProgress((p: Progress) => setProgress(p));
    window.electronAPI.onPersonProgress((p: Progress) => setPersonProgress(p));
    window.electronAPI.onAudioProgress((p: Progress) => setAudioProgress(p));
    window.electronAPI.authStatus().then(s => {
      setAuthHasPassword(s.hasPassword);
      setAuthUnlocked(s.unlocked);
      setAuthMode(s.hasPassword ? 'unlock' : 'setup');
      setAuthReady(true);
      if (s.unlocked) loadCoreData();
    }).catch(() => {
      // 认证通道异常时按未解锁处理，绝不显示数据
      setAuthReady(true);
      setAuthMode('unlock');
    });
  }, [loadCoreData]);

  const doAuthSetup = async () => {
    setAuthError('');
    if (!authPwd) { setAuthError('请输入密码'); return; }
    if (authPwd !== authPwd2) { setAuthError('两次输入的密码不一致'); return; }
    try {
      await window.electronAPI.authSetPassword(authPwd);
      setAuthHasPassword(true);
      setAuthUnlocked(true);
      setAuthPwd(''); setAuthPwd2('');
      await loadCoreData();
    } catch (e: any) { setAuthError(e.message || '设置失败'); }
  };

  const doAuthUnlock = async () => {
    setAuthError('');
    try {
      const r = await window.electronAPI.authUnlock(authPwd);
      if (!r.ok) { setAuthError('密码错误，请重试'); return; }
      setAuthUnlocked(true);
      setAuthPwd('');
      await loadCoreData();
    } catch (e: any) { setAuthError(e.message || '解锁失败'); }
  };

  const doAuthChange = async () => {
    setAuthError('');
    if (authPwd !== authPwd2) { setAuthError('两次输入的新密码不一致'); return; }
    try {
      const r = await window.electronAPI.authChangePassword(authOldPwd, authPwd);
      if (!r.ok) { setAuthError('旧密码错误'); return; }
      setAuthOldPwd(''); setAuthPwd(''); setAuthPwd2('');
      setAuthMode('unlock');
      setMessage('启动密码已修改');
    } catch (e: any) { setAuthError(e.message || '修改失败'); }
  };

  const doAuthRemove = async () => {
    setAuthError('');
    try {
      await window.electronAPI.authRemovePassword();
      setAuthHasPassword(false);
      setAuthMode('setup');
      setMessage('已关闭启动密码');
    } catch (e: any) { setAuthError(e.message || '关闭失败'); }
  };

  const doLock = async () => {
    try { await window.electronAPI.authLock(); } catch { /* ignore */ }
    // 清空内存中的敏感数据，锁屏后不留任何记录内容
    setAuthUnlocked(false);
    setAuthMode('unlock');
    setAuthPwd('');
    setFiles([]); setGroups([]); setPersonRecords([]); setAudioGroups([]); setAudioRecords([]);
    setSnapshots([]); setSnapshotId(0); setSnapshotIds([]);
    setScanStats(null); setResult(null); setDelResult(null); setPlan([]);
    setHistory([]); setDeleteHistory([]); setCrossSources({}); setViewRoots([]);
    setMessage(''); setProgress(null); setPersonProgress(null);
  };

  const pickDir = async () => {
    const dir = await window.electronAPI.pickDirectory();
    if (dir) {
      setRoots(prev => prev.some(r => normalizeRoot(r) === normalizeRoot(dir)) ? prev : [...prev, dir]);
      setMessage('');
    }
  };

  const choosePlayer = async () => {
    const p = await window.electronAPI.pickPlayer();
    if (p) { setPlayer(p); localStorage.setItem('mediadedup-player', p); setMessage(`已设置播放器：${p}`); }
  };

  const doScan = async () => {
    if (!roots.length) { setMessage('请先选择目录'); return; }
    const opts = { skipIntro, useHistory, concurrency, removeMissing: removeMissingOnRescan };
    setBusy(true); setResult(null); setGroups([]); setSelected([]); setBaseByGroup({}); setCrossSources({});
    setViewRoots(roots);
    try {
      let r: { scanned: number; failed: number; reused: number; skipped: number; relocated: number; relocations?: { oldPath: string; newPath: string }[]; removedStale?: number; keptMoved?: number; removedDuplicateRefs?: number; syncedMerged?: number; audioAnalyzed?: number; cancelled: boolean };
      let g;
      let modeNote: string;
      if (incrementalScan) {
        // 增量模式：沿用上次记录的数据库，只分析新增文件，并更新同一条记录
        const ir = await window.electronAPI.scanIncremental(roots, threshold, opts);
        r = ir;
        setFiles(ir.files);
        setGroups(ir.groups);
        setSnapshots(ir.snapshots);
        setSnapshotId(ir.snapshot.id);
        g = ir.groups;
        modeNote = ir.updatedExisting
          ? `已更新原扫描记录「${ir.snapshot.name}」（新增文件并入同一记录）`
          : `未找到同路径的历史记录，已新建扫描记录「${ir.snapshot.name}」`;
      } else {
        r = await window.electronAPI.scan(roots, opts);
        setFiles(await window.electronAPI.getFiles());
        g = await window.electronAPI.group(threshold);
        setGroups(g);
        const key = roots.map(normalizeRoot).sort().join('|');
        const sameRoot = snapshots.find(s => (s.roots?.length ? s.roots : [s.root]).map(normalizeRoot).sort().join('|') === key);
        const merged = scanRecordMode === 'merge' && !!sameRoot;
        const snap = merged
          ? await window.electronAPI.mergeScanSnapshot(roots)
          : await window.electronAPI.saveScanSnapshot(roots);
        setSnapshots(await window.electronAPI.getScanSnapshots());
        setSnapshotId(snap.id);
        modeNote = `${merged ? '已合并到同目录记录' : '已新建扫描记录'}「${snap.name}」`;
      }
      setScanStats(await window.electronAPI.getScanStats());
      await refreshAudioView();
      const prefix = r.cancelled ? '已停止' : '扫描完成';
      const skipNote = r.skipped ? `，跳过已记录 ${r.skipped} 个（未重复分析）` : '';
      const relocateNote = r.relocated ? `，按内容更正路径 ${r.relocated} 个（非文件名判断）` : '';
      const syncNote = r.syncedMerged ? `，自动同步 ${r.syncedMerged} 条合并记录` : '';
      const staleNote = r.removedStale ? `，移除确认失效 ${r.removedStale} 个` : '';
      const movedNote = r.keptMoved ? `，按内容保留已移动 ${r.keptMoved} 个` : '';
      const dupNote = r.removedDuplicateRefs ? `，移除指向同一真实文件的重复记录 ${r.removedDuplicateRefs} 个` : '';
      const audioNote = r.audioAnalyzed ? `，新增音频指纹 ${r.audioAnalyzed}` : '';
      setRelocationDetail((r.relocations ?? []).map(x => `${x.oldPath}  →  ${x.newPath}`).join('\n'));
      setMessage(`${prefix}：新增分析 ${r.scanned} 个（复用记录 ${r.reused}${skipNote}${relocateNote}${movedNote}${dupNote}${staleNote}${syncNote}${audioNote}），${g.length} 组相似内容${r.failed ? `，${r.failed} 个失败` : ''}；${modeNote}`);
    } catch (e: any) { setMessage(`扫描失败：${e.message}`); }
    setBusy(false);
  };

  const doCancelScan = async () => {
    await window.electronAPI.cancelScan();
    setMessage('已请求停止，正在收尾…');
  };

  const doClearData = async () => {
    setBusy(true);
    try {
      const stats = await window.electronAPI.clearScanData();
      setScanStats(stats);
      setFiles([]); setGroups([]); setSelected([]); setProgress(null); setViewRoots([]);
      setSnapshots([]); setSnapshotId(0);
      setMessage(`已清空扫描数据：文件 ${stats.files}、人物记录 ${stats.personRecords}（操作记录已保留）`);
    } catch (e: any) { setMessage(`清空失败：${e.message}`); }
    setBusy(false);
    setConfirmClear(false);
  };

  const doGroup = async () => {
    setBusy(true);
    try { setGroups(await window.electronAPI.group(threshold)); }
    catch (e: any) { setMessage(e.message); }
    setBusy(false);
  };

  const doRefreshGroups = async () => {
    setBusy(true);
    try {
      const r = await window.electronAPI.refreshGroups();
      setGroups(r.groups);
      setSelected(prev => prev.filter(id => r.groups.some(g => g.members.includes(id))));
      setBaseByGroup({});
      setScanStats(await window.electronAPI.getScanStats());
      setMessage(r.removedGroups || r.removedFiles
        ? `已刷新：移除 ${r.removedGroups} 个已处理分组、${r.removedFiles} 个已不存在的文件成员`
        : '已刷新：分组中的文件都还在');
    } catch (e: any) { setMessage(`刷新失败：${e.message}`); }
    setBusy(false);
  };

  const loadSnapshotNow = async (id: number) => {
    const r = await window.electronAPI.loadScanSnapshot(id);
    if (!r) { setMessage('该扫描记录已不存在'); return; }
    setFiles(r.files);
    setGroups(r.groups);
    setViewRoots(r.roots ?? []);
    setSelected([]);
    setBaseByGroup({});
    setCrossSources({});
    setPlan([]);
    setResult(null);
    setDelResult(null);
    setScanStats(await window.electronAPI.getScanStats());
    await refreshAudioView();
    const snap = snapshots.find(s => s.id === id);
    setMessage(`已载入扫描记录「${snap?.name ?? ''}」：${r.files.length} 个文件、${r.groups.length} 组`);
  };

  const toPathFixRoots = (roots: { path: string; exists: boolean; ignored: boolean; fileCount: number }[]): PathFixRoot[] =>
    roots.map(r => ({ ...r, newPath: '', ignore: false, note: '该路径已删除，后续不再载入' }));

  const doLoadSnapshot = async () => {
    if (!snapshotId) { setMessage('请先选择一条扫描记录'); return; }
    setBusy(true);
    try {
      const chk = await window.electronAPI.checkSnapshotPaths(snapshotId);
      const missing = chk?.roots.filter(r => !r.exists && !r.ignored) ?? [];
      if (missing.length) {
        const snap = snapshots.find(s => s.id === snapshotId);
        setPathFix({ id: snapshotId, name: snap?.name ?? '', roots: toPathFixRoots(chk!.roots) });
        setMessage(`记录「${snap?.name ?? ''}」有 ${missing.length} 条主路径找不到，请变更或忽略`);
        return;
      }
      await loadSnapshotNow(snapshotId);
    } catch (e: any) { setMessage(`载入失败：${e.message}`); }
    finally { setBusy(false); }
  };

  /** 主动变更某条扫描记录里保存的各条主路径 */
  const openPathFix = async () => {
    if (!snapshotId) { setMessage('请先选择一条扫描记录'); return; }
    setBusy(true);
    try {
      const chk = await window.electronAPI.checkSnapshotPaths(snapshotId);
      if (!chk) { setMessage('该扫描记录已不存在'); return; }
      const snap = snapshots.find(s => s.id === snapshotId);
      setPathFix({ id: snapshotId, name: snap?.name ?? '', roots: toPathFixRoots(chk.roots) });
    } catch (e: any) { setMessage(`检查路径失败：${e.message}`); }
    finally { setBusy(false); }
  };

  const confirmPathFix = async (loadAfter: boolean) => {
    if (!pathFix) return;
    const id = pathFix.id;
    const roots = pathFix.roots;
    // 每条主路径必须二选一：给出新路径，或勾选忽略
    const undecided = roots.filter(r => !r.exists && !r.ignored && !r.ignore && !r.newPath.trim());
    if (undecided.length) { setMessage(`还有 ${undecided.length} 条丢失的路径未处理（请填新路径或勾选忽略）`); return; }
    setBusy(true);
    try {
      let changed = 0;
      for (const r of roots) {
        if (r.ignored) continue;
        if (r.ignore) {
          const res = await window.electronAPI.ignoreSnapshotRoot(id, r.path, r.note.trim() || '已删除');
          changed += res?.changed ?? 0;
        } else if (r.newPath.trim() && normalizeRoot(r.newPath.trim()) !== normalizeRoot(r.path)) {
          const res = await window.electronAPI.remapSnapshotPath(id, r.path, r.newPath.trim());
          changed += res?.changed ?? 0;
        }
      }
      setSnapshots(await window.electronAPI.getScanSnapshots());
      setPathFix(null);
      if (loadAfter) {
        await loadSnapshotNow(id);
        setMessage(`已处理扫描记录路径（${changed} 个文件受影响）并载入`);
      } else {
        setMessage(`已处理扫描记录路径（${changed} 个文件受影响）`);
      }
    } catch (e: any) { setMessage(`路径处理失败：${e.message}`); }
    finally { setBusy(false); }
  };

  const doDeleteSnapshot = () => {
    if (!snapshotId) { setMessage('请先选择一条扫描记录'); return; }
    setPendingSnapshotDelete([snapshotId]);
  };

  const doDeleteSnapshots = () => {
    if (!snapshotIds.length) { setMessage('请先勾选要删除的扫描记录'); return; }
    setPendingSnapshotDelete(snapshotIds.slice());
  };

  const confirmDeleteSnapshots = async () => {
    const ids = pendingSnapshotDelete.slice();
    if (!ids.length) return;
    setBusy(true);
    try {
      const list = await window.electronAPI.deleteScanSnapshots(ids);
      setSnapshots(list);
      setSnapshotId(list[0]?.id ?? 0);
      setSnapshotIds([]);
      setManageSnapshots(false);
      setMessage(ids.length === 1 ? '已删除该扫描记录' : `已批量删除 ${ids.length} 条扫描记录`);
    } catch (e: any) { setMessage(`删除失败：${e.message}`); }
    setBusy(false);
    setPendingSnapshotDelete([]);
  };

  const doExportSnapshots = () => {
    if (!snapshotIds.length) { setMessage('请先勾选要导出的扫描记录'); return; }
    setExportDialog({ ids: snapshotIds.slice(), password: '', confirm: '' });
  };

  const confirmExportSnapshots = async () => {
    if (!exportDialog) return;
    if (!exportDialog.password) { setMessage('请设置导出密码'); return; }
    if (exportDialog.password !== exportDialog.confirm) { setMessage('两次输入的密码不一致'); return; }
    setBusy(true);
    try {
      const r = await window.electronAPI.exportScanRecords(exportDialog.ids, exportDialog.password);
      setMessage(r.canceled
        ? '已取消导出'
        : `已导出并加密 ${r.count} 条扫描记录（含人物分组数据库）到：${r.path}`);
      setExportDialog(null);
    } catch (e: any) { setMessage(`导出失败：${e.message}`); }
    setBusy(false);
  };

  const doImportSnapshots = () => {
    setImportDialog({ password: '' });
  };

  const confirmImportSnapshots = async () => {
    if (!importDialog) return;
    setBusy(true);
    try {
      const r = await window.electronAPI.importScanRecords(importDialog.password);
      if (r.canceled) {
        setMessage('已取消导入');
      } else {
        setSnapshots(r.snapshots);
        setSnapshotId(r.snapshots[0]?.id ?? 0);
        setSnapshotIds([]);
        setMessage(r.imported
          ? `已导入 ${r.imported} 条扫描记录（含人物分组数据库），跳过 ${r.skipped} 条重复记录`
          : `未导入新记录，跳过 ${r.skipped} 条重复记录`);
      }
      setImportDialog(null);
    } catch (e: any) { setMessage(`导入失败：${e.message}`); }
    setBusy(false);
  };

  const doRenameSnapshot = () => {
    if (!snapshotId) { setMessage('请先选择一条扫描记录'); return; }
    const s = snapshots.find(x => x.id === snapshotId);
    setRenameTarget({ id: snapshotId, name: s?.name ?? '' });
  };

  const confirmRenameSnapshot = async () => {
    if (!renameTarget) return;
    setBusy(true);
    try {
      const list = await window.electronAPI.renameScanSnapshot(renameTarget.id, renameTarget.name.trim());
      setSnapshots(list);
      setMessage('已重命名扫描记录');
      setRenameTarget(null);
    } catch (e: any) { setMessage(`重命名失败：${e.message}`); }
    setBusy(false);
  };

  const doMergePersistent = (keepOriginals = false) => {
    if (snapshotIds.length < 2) { setMessage('请至少勾选两条扫描记录后再合并'); return; }
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const name = `${keepOriginals ? '合并结果' : '合并记录'}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    setMergeDialog({ ids: snapshotIds.slice(), name, keepOriginals });
  };

  const confirmMergePersistent = async () => {
    if (!mergeDialog) return;
    setBusy(true); setAudioProgress(null);
    try {
      const r = await window.electronAPI.mergeScanSnapshotsPersistent(
        mergeDialog.ids, mergeDialog.name.trim(), mergeDialog.keepOriginals,
      );
      setSnapshots(r.snapshots);
      setSnapshotId(r.snapshot.id);
      setSnapshotIds([]);
      setManageSnapshots(false);
      setFiles(await window.electronAPI.getFiles());
      setGroups(await window.electronAPI.getGroups());
      setViewRoots(r.snapshot?.roots ?? []);
      setPersonRecords(await window.electronAPI.getPersonRecords());
      setScanStats(await window.electronAPI.getScanStats());
      await refreshAudioView();
      setTab('groups');
      const audioNote = audioFillNote(r.audio);
      setMessage((mergeDialog.keepOriginals
        ? `已生成合并结果「${r.snapshot.name}」：识别出相似文件与人物分组，原 ${r.keptOriginals} 条记录保留，可随时从扫描记录中载入`
        : `已合并 ${mergeDialog.ids.length} 条记录为「${r.snapshot.name}」，原记录已删除，当前数据库已更新`) + (audioNote ? `；${audioNote}` : ''));
      setMergeDialog(null);
    } catch (e: any) { setMessage(`合并失败：${e.message}`); }
    setBusy(false); setAudioProgress(null);
  };

  const doMergeSnapshots = async (mode: 'groups' | 'person') => {
    if (snapshotIds.length < 2) { setMessage('请至少勾选两条扫描记录后再合并查看'); return; }
    setBusy(true); setAudioProgress(null);
    try {
      const r = await window.electronAPI.mergeScanSnapshots(snapshotIds, mode);
      setFiles(r.files);
      setGroups(r.groups);
      setViewRoots(r.roots ?? []);
      setSelected([]);
      setBaseByGroup({});
      setCrossSources({});
      setTab(mode === 'person' ? 'persons' : 'groups');
      setScanStats(await window.electronAPI.getScanStats());
      await refreshAudioView();
      const audioNote = audioFillNote(r.audio);
      setMessage((mode === 'person'
        ? `已合并 ${snapshotIds.length} 条记录的人物分组：${r.groups.length} 组`
        : `已合并 ${snapshotIds.length} 条记录的相似分组：${r.groups.length} 组（同一记录内部与跨记录的相似内容已合并展示）`) + (audioNote ? `；${audioNote}` : ''));
      setManageSnapshots(false);
    } catch (e: any) { setMessage(`合并失败：${e.message}`); }
    setBusy(false); setAudioProgress(null);
  };

  const doCrossCompare = async () => {
    if (snapshotIds.length < 2) { setMessage('请至少勾选两条扫描记录后再查找相似文件'); return; }
    setBusy(true); setAudioProgress(null);
    try {
      const r = await window.electronAPI.findCrossSimilar(snapshotIds, threshold);
      setFiles(r.files);
      setGroups(r.groups);
      setViewRoots(r.roots ?? []);
      setCrossSources(r.sourceByFile ?? {});
      setSelected([]);
      setBaseByGroup({});
      setTab('groups');
      setScanStats(await window.electronAPI.getScanStats());
      await refreshAudioView();
      const audioNote = audioFillNote(r.audio);
      setMessage((r.groups.length
        ? `相似查找完成：${snapshotIds.length} 条记录中发现 ${r.groups.length} 组相似内容`
        : '相似查找完成：所选记录之间没有发现相似文件') + (audioNote ? `；${audioNote}` : ''));
      setManageSnapshots(false);
    } catch (e: any) { setMessage(`相似查找失败：${e.message}`); }
    setBusy(false); setAudioProgress(null);
  };

  const doFaceCluster = async () => {
    setBusy(true);
    try {
      const g = await window.electronAPI.clusterFaces(0.4);
      setGroups(prev => [...prev.filter(x => x.kind !== 'face'), ...g]);
      setMessage(`人脸分组完成：${g.length} 组`);
    } catch (e: any) { setMessage(`人脸分组失败：${e.message}`); }
    setBusy(false);
  };

  const doAnalyzePersons = async () => {
    setBusy(true); setPersonProgress(null);
    try {
      const r = await window.electronAPI.analyzePersons({
        face: personFace, body: personBody, motion: personMotion,
        faceThreshold, bodyThreshold, useHistory: true,
      });
      const personGroups = (r.clusters ?? []).map((c: any, i: number) => ({
        id: 900000 + i, kind: 'person', label: c.label, score: c.score,
        members: c.members, representativeId: c.representativeId,
      }));
      setGroups(prev => [...prev.filter(x => x.kind !== 'person'), ...personGroups]);
      setPersonRecords((await window.electronAPI.getPersonRecords()).filter((r: PersonRecord) => r.detectType !== 'none'));
      setScanStats(await window.electronAPI.getScanStats());
      setSnapshots(await window.electronAPI.getScanSnapshots());
      if (r.snapshotId) setSnapshotId(r.snapshotId);
      setMessage(`${r.cancelled ? '人物分析已停止' : '人物分析完成'}：新分析 ${r.analyzed}、复用 ${r.reused}、记录 ${r.records}、识别 ${r.clusters.length} 人${r.cancelled ? '（保留已分析结果）' : ''}${r.snapshotId ? '，结果已绑定到当前扫描记录' : ''}`);
    } catch (e: any) { setMessage(`人物分析失败：${e.message}`); }
    setBusy(false); setPersonProgress(null);
  };

  const doCancelPersonAnalyze = async () => {
    await window.electronAPI.cancelPersonAnalyze();
    setMessage('已请求停止人物分析，将在当前文件分析完成后停止并保留已有结果');
  };

  const showPersonRecords = async () => {
    setPersonRecords((await window.electronAPI.getPersonRecords()).filter((r: PersonRecord) => r.detectType !== 'none'));
    setTab('persons');
  };

  const doAnalyzeAudio = async (resume = false) => {
    setBusy(true); setAudioProgress(null);
    try {
      const r = await window.electronAPI.analyzeAudio(audioThreshold, {
        resume, skipSuccessful: audioSkipSuccessful,
      });
      await refreshAudioView();
      setScanStats(await window.electronAPI.getScanStats());
      setTab('audio');
      const prefix = r.cancelled ? '音频分析已停止（进度已保存，可继续）' : '音频分析完成';
      const resumeNote = r.resumed ? `，从上次第 ${r.startAt + 1}/${r.total} 个继续` : '';
      const skipNote = audioSkipSuccessful ? '（已跳过成功分析的文件）' : '';
      setMessage(`${prefix}${resumeNote}${skipNote}：新分析 ${r.analyzed}、复用 ${r.reused}、无音轨 ${r.skipped}、失败 ${r.failed}，识别 ${r.groups} 组音频相似；音频库按路径关联到当前扫描记录`);
    } catch (e: any) { setMessage(`音频分析失败：${e.message}`); }
    setBusy(false); setAudioProgress(null);
  };

  const doCancelAudioAnalyze = async () => {
    await window.electronAPI.cancelAudioAnalyze();
    setMessage('已请求停止音频分析，已分析的音轨与进度会保留，可继续分析');
  };

  const doResetAudioProgress = async () => {
    await window.electronAPI.resetAudioProgress();
    await refreshAudioView();
    setMessage('已清除当前扫描记录的音频分析进度，下次将从头分析');
  };

  const openWith = useCallback(async (f: FileInfo) => {
    const err = player && f.kind === 'video'
      ? await window.electronAPI.openFileWith(f.path, player)
      : await window.electronAPI.openFile(f.path);
    if (err) setMessage(`打开失败：${err}`);
  }, [player]);

  const reveal = useCallback(async (f: FileInfo) => {
    const err = await window.electronAPI.revealFile(f.path);
    if (err) setMessage(`定位失败：${err}`);
  }, []);

  const toggleSelect = (id: number) => {
    setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  };

  const setBase = (groupId: number, fileId: number) => {
    setBaseByGroup(prev => ({ ...prev, [groupId]: fileId }));
    setSelected(prev => prev.filter(x => x !== fileId));
  };

  const doPreviewOrganize = async (group: Group) => {
    const baseId = baseByGroup[group.id] ?? group.representativeId;
    const ids = selected.filter(id => group.members.includes(id));
    if (!ids.length) { setMessage('请先勾选要移动的文件（基准文件不会被移动）'); return; }
    const p = await window.electronAPI.buildOrganizePlan({
      baseFileId: baseId, fileIds: ids, collisionPolicy,
    });
    setPlan(p);
    setPlanBaseId(baseId);
    setAskDecisions({});
    const collisions = p.filter(x => x.collision).length;
    setMessage(`${collisions ? `其中 ${collisions} 个存在同名冲突；` : ''}目标目录为基准文件所在目录`);
  };

  const doOrganize = async () => {
    if (!plan.length) return;
    const needsDecision = plan.some(p => p.collision && !p.willOverwrite) && collisionPolicy === 'ask' && !Object.keys(askDecisions).length;
    if (needsDecision) { setMessage('请先在冲突列表中决定每个文件是否覆盖'); return; }
    setBusy(true);
    try {
      const r = await window.electronAPI.executeOrganize(plan);
      setResult(r);
      setMessage(`已移动 ${r.moved} 个文件${r.overwritten ? `，覆盖 ${r.overwritten} 个` : ''}${r.failed.length ? `，${r.failed.length} 个失败` : ''}`);
      setPlan([]); setSelected([]);
      setFiles(await window.electronAPI.getFiles());
      setGroups(await window.electronAPI.getGroups());
    } catch (e: any) { setMessage(e.message); }
    setBusy(false);
  };

  const doUndo = async () => {
    if (!result) return;
    const r = await window.electronAPI.undoBatch(result.batchId);
    setMessage(`已恢复 ${r.restored} 个文件${r.failed.length ? `，${r.failed.length} 个失败（被覆盖的原文件需从回收站手动找回）` : ''}`);
    setResult(null);
    setFiles(await window.electronAPI.getFiles());
    setGroups(await window.electronAPI.getGroups());
  };

  const confirmDelete = async () => {
    if (!pendingDelete.length) return;
    const ids = pendingDelete.slice();
    setBusy(true); setPendingDelete([]);
    try {
      const r = await window.electronAPI.deleteFiles(ids);
      setDelResult(r);
      setMessage(`已将 ${r.deleted} 个文件移入回收站${r.failed.length ? `，${r.failed.length} 个失败` : ''}`);
      setSelected([]);
      setFiles(await window.electronAPI.getFiles());
      setGroups(await window.electronAPI.getGroups());
    } catch (e: any) { setMessage(e.message); }
    setBusy(false);
  };

  const loadHistory = async () => {
    setHistory(await window.electronAPI.getMoveHistory());
    setDeleteHistory(await window.electronAPI.getDeleteHistory());
  };

  const fileMap = new Map(files.map(f => [f.id, f]));

  const renderThumb = (f: FileInfo, group?: Group) => {
    const isBase = group ? (baseByGroup[group.id] ?? group.representativeId) === f.id : false;
    const fileRoot = viewRoots.length ? rootOfFile(f.path, viewRoots) : '';
    return (
      <div className={`thumb ${selected.includes(f.id) ? 'checked' : ''} ${isBase ? 'base' : ''}`} key={f.id}>
        <div className="thumb-image" onClick={() => openWith(f)} title="点击预览">
          {f.kind === 'image' ? <img src={f.thumbnail} /> : <div className="video-thumb"><img src={f.thumbnail} /><span>▶</span></div>}
        </div>
        {isBase && <div className="base-badge">基准</div>}
        {crossSources[f.id]?.length ? (
          <div className="source-badge" title={`来自扫描记录：${crossSources[f.id].join('、')}`}>
            来自：{crossSources[f.id].join(' / ')}
          </div>
        ) : null}
        {fileRoot && (
          <div className="root-badge" title={`来自主文件夹：${fileRoot}`}>
            路径：{folderNameOf(fileRoot)}
          </div>
        )}
        {group && (
          <label className="thumb-check" onClick={e => e.stopPropagation()}>
            <input type="checkbox" disabled={isBase} checked={selected.includes(f.id)} onChange={() => toggleSelect(f.id)} />
            <span>选中</span>
          </label>
        )}
        <div className="thumb-info" title={f.path}>{f.name}</div>
        <div className="thumb-meta">{f.width}×{f.height} · {fmtSize(f.size)}{f.duration ? ` · ${f.duration.toFixed(1)}s` : ''}</div>
        <div className="thumb-meta">
          {f.format || '—'}{f.fps ? ` · ${f.fps.toFixed(1)}fps` : ''} · {fmtBitrate(f.bitrate || 0)}
        </div>
        {f.contentStartSec ? <div className="thumb-intro">片头跳过 {f.contentStartSec.toFixed(1)}s</div> : null}
        <div className="thumb-actions">
          {group && <button className="link" onClick={() => setBase(group.id, f.id)} disabled={isBase}>设为基准</button>}
          <button className="link" onClick={() => openWith(f)}>打开</button>
          <button className="link" title="在新窗口打开所在文件夹并选中该文件" onClick={() => reveal(f)}>定位文件</button>
        </div>
      </div>
    );
  };

  // 未确认认证状态 / 未解锁：只渲染锁屏，不渲染任何主界面数据（含扫描记录名）
  if (!authReady) {
    return <div className="lock-screen"><div className="lock-card"><div className="lock-brand"><span className="logo" /> MediaDedup</div><div className="hint">正在检查启动状态…</div></div></div>;
  }
  if (!authUnlocked) {
    return (
      <div className="lock-screen">
        <div className="lock-card">
          <div className="lock-brand"><span className="logo" /> MediaDedup</div>
          <div className="lock-title">{authMode === 'setup' ? '设置启动密码' : authMode === 'change' ? '修改启动密码' : '输入密码以查看扫描记录'}</div>
          <p className="hint">
            {authMode === 'setup'
              ? '首次使用请设置密码。密码仅保存在本机（只存哈希），忘记无法找回；每次启动都需要输入。'
              : authMode === 'change'
                ? '修改后请使用新密码解锁。'
                : '扫描记录与人物数据受密码保护，解锁前不会显示。'}
          </p>
          {authMode === 'change' && (
            <input className="lock-input" type="password" placeholder="当前密码" value={authOldPwd}
              onChange={e => setAuthOldPwd(e.target.value)} onKeyDown={e => e.key === 'Enter' && doAuthChange()} />
          )}
          <input className="lock-input" type="password" placeholder={authMode === 'change' ? '新密码' : '密码'}
            value={authPwd} onChange={e => setAuthPwd(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && (authMode === 'setup' ? doAuthSetup() : authMode === 'change' ? doAuthChange() : doAuthUnlock())} />
          {(authMode === 'setup' || authMode === 'change') && (
            <input className="lock-input" type="password" placeholder="再次输入新密码" value={authPwd2}
              onChange={e => setAuthPwd2(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && (authMode === 'setup' ? doAuthSetup() : doAuthChange())} />
          )}
          {authError && <div className="lock-error">{authError}</div>}
          <div className="lock-actions">
            {authMode === 'setup' && <button className="btn primary" onClick={doAuthSetup}>设置密码并进入</button>}
            {authMode === 'unlock' && <button className="btn primary" onClick={doAuthUnlock}>解锁</button>}
            {authMode === 'change' && (
              <>
                <button className="btn primary" onClick={doAuthChange}>确认修改</button>
                <button className="btn" onClick={() => { setAuthMode('unlock'); setAuthError(''); setAuthPwd(''); setAuthPwd2(''); setAuthOldPwd(''); }}>取消</button>
              </>
            )}
          </div>
          {authMode === 'unlock' && authHasPassword && (
            <div className="lock-footer">
              <button className="link" onClick={() => setAuthMode('change')}>修改启动密码</button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="logo" /> MediaDedup</div>
        <span className="subtitle">相似图片与视频整理 · 本地处理</span>
        <div className="topbar-right">
          {authHasPassword && (
            <>
              <button className="btn small" onClick={() => { setAuthMode('change'); setAuthError(''); setAuthPwd(''); setAuthPwd2(''); setAuthOldPwd(''); }}>修改密码</button>
              <button className="btn small" onClick={doLock}>锁定</button>
            </>
          )}
        </div>
      </header>

      <section className="toolbar">
        <div className="dir-row">
          <button className="btn" onClick={pickDir} disabled={busy}>添加扫描目录</button>
          {roots.length === 0 && <span className="path">尚未选择目录（可多次添加）</span>}
          <button className="btn primary" onClick={doScan} disabled={busy || !roots.length}>{busy ? '处理中…' : '开始扫描'}</button>
          <button className="btn" onClick={doCancelScan} disabled={!busy}>停止扫描</button>
        </div>
        {roots.length > 0 && (
          <div className="path-list">
            {roots.map((r, i) => (
              <div className="path-item" key={r}>
                <span className="path" title={r}>{r}</span>
                <button className="btn small" disabled={busy} onClick={() => setRoots(prev => prev.filter(x => x !== r))}>移除</button>
              </div>
            ))}
          </div>
        )}
        <div className="settings-row">
          <label>相似度阈值
            <input type="range" min="2" max="24" value={threshold} onChange={e => setThreshold(+e.target.value)} />
            <b>{threshold}</b>
          </label>
          <label className="check-label">
            <input type="checkbox" checked={skipIntro} onChange={e => setSkipIntro(e.target.checked)} />
            视频跳过片头
          </label>
          <label className="check-label" title="命中历史记录时跳过哈希计算、信息读取和抽帧，大幅提升扫描速度">
            <input type="checkbox" checked={useHistory} onChange={e => setUseHistory(e.target.checked)} />
            复用历史记录加速
          </label>
          <label className="check-label" title="增量扫描：沿用上次扫描记录的数据库，已记录路径直接跳过；新增路径先按内容 SHA-256 比对，内容一致且旧路径已消失时更正路径并复用特征（不靠文件名判断），最后更新同一条记录">
            <input type="checkbox" checked={incrementalScan} onChange={e => setIncrementalScan(e.target.checked)} />
            跳过已记录文件（增量更新同一记录）
          </label>
          <label className="check-label" title="仅在增量重扫时生效：先按内容 SHA-256 排查文件是否被移动到其它路径；若候选路径已被另一条磁盘真实存在的记录占用（两条记录指向同一真实文件），保留真实记录、删除幽灵记录；只有旧路径不存在、且全库/历史快照里都找不到同内容文件时，才移除失效的路径和文件记录，并同步合并记录。视觉/人物/音频分组中的引用也会同步清理">
            <input type="checkbox" checked={removeMissingOnRescan} disabled={!incrementalScan}
              onChange={e => setRemoveMissingOnRescan(e.target.checked)} />
            移除不在路径下的失效记录（先排查移动）
          </label>
          <label className="check-label" title="同时分析的文件数。视频抽帧较吃 CPU，建议 2-4；纯图片可调到 4-8">
            并发数
            <select value={concurrency} onChange={e => setConcurrency(+e.target.value)}>
              {[1, 2, 3, 4, 6, 8].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="check-label">同名冲突
            <select value={collisionPolicy} onChange={e => setCollisionPolicy(e.target.value as CollisionPolicy)}>
              <option value="rename">自动加序号</option>
              <option value="skip">跳过不移动</option>
              <option value="overwrite">覆盖</option>
              <option value="ask">逐个询问</option>
            </select>
          </label>
          <label className="check-label" title="同目录重复扫描时，可选择合并到上一次扫描记录并把名称/时间更新为本次">
            扫描记录
            <select value={scanRecordMode} onChange={e => setScanRecordMode(e.target.value as 'new' | 'merge')}>
              <option value="new">每次新建记录</option>
              <option value="merge">同目录合并上次记录</option>
            </select>
          </label>
          <button className="btn" onClick={doGroup} disabled={busy || !files.length}>重新分组</button>
          <button className="btn" title="检查分组中的文件是否仍存在，移除已删除或已覆盖的分组" onClick={doRefreshGroups} disabled={busy || !groups.length}>刷新分组</button>
          <button className="btn" onClick={doFaceCluster} disabled={busy || !files.length}>人脸分组</button>
          <button className="btn" onClick={choosePlayer}>{player ? '更换播放器' : '选择播放器'}</button>
          <button className="btn" onClick={loadHistory}>操作记录</button>
          <button className="btn" onClick={showPersonRecords}>人物记录</button>
          <button className="btn danger-outline" onClick={() => setConfirmClear(true)} disabled={busy}>清空扫描数据</button>
        </div>
        <div className="settings-row person-row">
          <span className="row-label">人物识别</span>
          <label className="check-label" title="检测人脸并用 ArcFace 身份向量比对（强证据）">
            <input type="checkbox" checked={personFace} onChange={e => setPersonFace(e.target.checked)} />人脸
          </label>
          <label className="check-label" title="无人脸时检测人体并用 ReID 比对（中证据）">
            <input type="checkbox" checked={personBody} onChange={e => setPersonBody(e.target.checked)} />身体
          </label>
          <label className="check-label" title="记录人体运动轨迹（轻量，可选）">
            <input type="checkbox" checked={personMotion} onChange={e => setPersonMotion(e.target.checked)} />运动
          </label>
          <label>人脸阈值<input type="range" min="0.1" max="0.7" step="0.05" value={faceThreshold} onChange={e => setFaceThreshold(+e.target.value)} /><b>{faceThreshold.toFixed(2)}</b></label>
          <label>身体阈值<input type="range" min="0.2" max="0.8" step="0.05" value={bodyThreshold} onChange={e => setBodyThreshold(+e.target.value)} /><b>{bodyThreshold.toFixed(2)}</b></label>
          <button className="btn primary" onClick={doAnalyzePersons} disabled={busy || !files.length}>分析人物</button>
          <button className="btn danger-outline" onClick={doCancelPersonAnalyze} disabled={!personProgress}>停止分析</button>
          {modelsReady && !modelsReady.ready && <span className="warn-text">缺少模型：{modelsReady.missing.join(', ')}</span>}
        </div>
        <div className="settings-row audio-row">
          <span className="row-label">音频相似</span>
          <label title="按音轨内容指纹判断同源视频；码率仅展示不参与判断">匹配阈值<input type="range" min="60" max="99" step="1" value={audioThreshold} onChange={e => setAudioThreshold(+e.target.value)} /><b>{audioThreshold}%</b></label>
          <label className="check-label" title="已有成功音频指纹且文件未变化的文件直接跳过，不重复分析"><input type="checkbox" checked={audioSkipSuccessful} onChange={e => setAudioSkipSuccessful(e.target.checked)} />跳过已成功</label>
          <button className="btn primary" title="从第一个文件开始分析当前结果的音轨" onClick={() => doAnalyzeAudio(false)} disabled={busy || !files.length}>分析音频</button>
          <button className="btn primary" title="从上次停止的位置继续分析（需先载入扫描记录）" onClick={() => doAnalyzeAudio(true)} disabled={busy || !files.length || !audioSavedProgress || audioSavedProgress.status === 'done' || audioSavedProgress.cursor >= audioSavedProgress.total}>继续上次分析</button>
          <button className="btn danger-outline" onClick={doCancelAudioAnalyze} disabled={!audioProgress}>停止音频分析</button>
          <button className="btn ghost" title="清除当前扫描记录的音频分析进度，下次从头分析" onClick={doResetAudioProgress} disabled={busy || !audioSavedProgress}>清除进度</button>
          {audioSavedProgress && audioSavedProgress.status !== 'done' && audioSavedProgress.cursor < audioSavedProgress.total && (
            <span className="hint-inline saved-progress-hint">上次进度：{audioSavedProgress.cursor}/{audioSavedProgress.total}（{audioSavedProgress.status === 'cancelled' ? '已停止' : '未完成'}）</span>
          )}
          <span className="hint-inline">音频相似分组独立于视觉/人物分组；同一路径的扫描记录与合并记录共用一份音频数据</span>
        </div>
        <div className="settings-row">
          <span className="row-label">扫描记录</span>
          <select value={snapshotId} onChange={e => setSnapshotId(+e.target.value)} disabled={!snapshots.length}>
            <option value={0}>{snapshots.length ? '选择一次扫描结果' : '暂无扫描记录'}</option>
            {snapshots.map(s => (
              <option key={s.id} value={s.id} title={snapshotTooltip(s)}>{s.name}（{s.fileCount} 文件 / {s.groupCount} 组 / 人物 {s.personGroupCount ?? 0}{(s.roots?.length ?? 0) > 1 ? ` / ${s.roots.length} 路径` : ''}）</option>
            ))}
          </select>
          <button className="btn" onClick={doLoadSnapshot} disabled={busy || !snapshotId}>载入该次结果</button>
          <button className="btn" onClick={openPathFix} disabled={busy || !snapshotId}>变更路径</button>
          <button className="btn" onClick={doRenameSnapshot} disabled={busy || !snapshotId}>重命名记录</button>
          <button className="btn danger-outline" onClick={doDeleteSnapshot} disabled={busy || !snapshotId}>删除记录</button>
          <button className="btn" onClick={() => setManageSnapshots(v => !v)} disabled={!snapshots.length}>
            {manageSnapshots ? '收起批量管理' : '批量管理'}
          </button>
          <button className="btn" onClick={doImportSnapshots} disabled={busy}>导入记录</button>
        </div>
        {manageSnapshots && (
          <div className="snapshot-manager">
            <div className="hint">勾选记录后可导出加密备份（含人物分组数据库和按路径关联的音频分析记录）或批量删除；勾选多条后可「合并为一条记录」（删除原记录）或「合并结果为新记录」（保留原记录，结果也会出现在扫描记录里，方便下次载入）、查找相似文件、合并查看分组/人物。载入时会自动隐藏已处理（文件已不存在）的分组。</div>
            <div className="snapshot-list">
              {snapshots.map(s => (
                <label key={s.id} className="check-label snapshot-item">
                  <input
                    type="checkbox"
                    checked={snapshotIds.includes(s.id)}
                    onChange={e => setSnapshotIds(prev =>
                      e.target.checked ? [...prev, s.id] : prev.filter(id => id !== s.id))}
                  />
                  <span title={snapshotTooltip(s)}>{s.name}（{s.fileCount} 文件 / {s.groupCount} 组 / 人物 {s.personGroupCount ?? 0}{(s.roots?.length ?? 0) > 1 ? ` / ${s.roots.length} 路径` : ''}）</span>
                </label>
              ))}
            </div>
            <div className="snapshot-actions">
              <button className="btn small" onClick={() => setSnapshotIds(snapshots.map(s => s.id))}>全选</button>
              <button className="btn small" onClick={() => setSnapshotIds([])}>清空选择</button>
              <button className="btn small" disabled={busy || !snapshotIds.length} onClick={doExportSnapshots}>导出选中记录</button>
              <button className="btn small" disabled={busy || snapshotIds.length < 2} onClick={() => doMergePersistent(false)}>合并为一条记录</button>
              <button className="btn small" disabled={busy || snapshotIds.length < 2} onClick={() => doMergePersistent(true)} title="新增一条包含合并结果的扫描记录，原记录保留，可在下拉框中再次载入">合并结果为新记录（保留原记录）</button>
              <button className="btn small primary" disabled={busy || snapshotIds.length < 2} onClick={doCrossCompare}>
                查找相似文件
              </button>
              <button className="btn small" disabled={busy || snapshotIds.length < 2} onClick={() => doMergeSnapshots('groups')}>
                合并查看相似分组
              </button>
              <button className="btn small" disabled={busy || snapshotIds.length < 2} onClick={() => doMergeSnapshots('person')}>
                合并查看人物分组
              </button>
              <button className="btn small danger-outline" disabled={busy || !snapshotIds.length} onClick={doDeleteSnapshots}>
                删除选中 ({snapshotIds.length})
              </button>
              <button className="btn small" onClick={() => setManageSnapshots(false)}>关闭</button>
            </div>
          </div>
        )}
        {personProgress && (
          <div className="progress">
            <div className="progress-bar" style={{ width: `${personProgress.total ? (personProgress.current / personProgress.total) * 100 : 0}%` }} />
            <span>人物分析 · {personProgress.current}/{personProgress.total} · {personProgress.message}</span>
          </div>
        )}
        {audioProgress && (
          <div className="progress audio-progress">
            <div className="progress-bar" style={{ width: `${audioProgress.total ? (audioProgress.current / audioProgress.total) * 100 : 0}%` }} />
            <span>{audioProgress.phase === 'grouping' ? '音频分组' : '音频分析'} · {audioProgress.current}/{audioProgress.total} · {audioProgress.message}
              {audioProgress.analyzed !== undefined && `（新分析 ${audioProgress.analyzed} · 复用 ${audioProgress.reused} · 无音轨 ${audioProgress.skipped} · 失败 ${audioProgress.failed}）`}
            </span>
          </div>
        )}
        {player && <div className="player-hint">视频播放器：{player}</div>}
        {scanStats && <div className="player-hint">缓存：{scanStats.files} 个文件 · {scanStats.personRecords} 条人物记录 · {scanStats.groups} 组</div>}
        {progress && (
          <div className="progress">
            <div className="progress-bar" style={{ width: `${progress.total ? (progress.current / progress.total) * 100 : 0}%` }} />
            <span>{progress.phase === 'done' ? progress.message : `${progress.phase} · ${progress.current}/${progress.total} · ${progress.message}`}</span>
          </div>
        )}
        {message && <div className="message" title={relocationDetail}>{message}</div>}
      </section>

      <nav className="tabs">
        <button className={tab === 'groups' ? 'active' : ''} onClick={() => setTab('groups')}>相似分组 ({groups.filter(g => g.kind !== 'face' && g.kind !== 'person' && g.kind !== 'audio').length})</button>
        <button className={tab === 'persons' ? 'active' : ''} onClick={showPersonRecords}>人物分组 ({groups.filter(g => g.kind === 'person').length})</button>
        <button className={tab === 'audio' ? 'active' : ''} onClick={() => setTab('audio')}>音频相似 ({audioGroups.length})</button>
        <button className={tab === 'files' ? 'active' : ''} onClick={() => setTab('files')}>全部文件 ({files.length})</button>
        <button className={tab === 'history' ? 'active' : ''} onClick={() => { setTab('history'); loadHistory(); }}>操作记录</button>
      </nav>

      <main className="content">
        {tab === 'groups' && (
          <div className="group-list">
            {Object.keys(crossSources).length > 0 && (
              <p className="hint">当前为多记录相似查找结果：同一记录内部和跨记录的相似分组都会显示，每个缩略图标注了来源记录与所在主文件夹。</p>
            )}
            {viewRoots.length > 1 && !Object.keys(crossSources).length && (
              <p className="hint">当前视图包含多个主文件夹：相似文件会全部显示；跨不同主文件夹的分组标有「跨路径」，每个缩略图标注所在主文件夹。</p>
            )}
            {groups.filter(g => g.kind !== 'face' && g.kind !== 'person' && g.kind !== 'audio').map(g => {
              const baseId = baseByGroup[g.id] ?? g.representativeId;
              const chosen = selected.filter(id => g.members.includes(id));
              const groupCrossPaths = crossPathsOfGroup(g, fileMap, viewRoots);
              return (
                <div className="group-card" key={g.id}>
                  <div className="group-head">
                    <span className="tag">{g.label}</span>
                    {groupCrossPaths.length > 1 && (
                      <span className="tag cross-path-tag" title={`跨路径相似：成员来自 ${groupCrossPaths.length} 个主文件夹\n${groupCrossPaths.join('\n')}`}>
                        跨路径 · {groupCrossPaths.length} 处
                      </span>
                    )}
                    <span className="title">{g.members.length} 个文件</span>
                    <span className="score">画面 {g.score}%</span>
                    <button className="btn small" onClick={() => setSelected(prev => {
                      const movable = g.members.filter(id => id !== baseId);
                      const all = movable.every(id => prev.includes(id));
                      return all ? prev.filter(id => !movable.includes(id)) : Array.from(new Set([...prev, ...movable]));
                    })}>{g.members.filter(id => id !== baseId).every(id => selected.includes(id)) ? '取消全选' : '全选本组'}</button>
                    <button className="btn small primary" disabled={!chosen.length} onClick={() => doPreviewOrganize(g)}>
                      移动选中到基准目录 ({chosen.length})
                    </button>
                  </div>
                  <div className="base-hint">基准：{fileMap.get(baseId)?.name} · 文件保持在原处，其余移动到该目录</div>
                  <div className="thumbs">{g.members.map(id => {
                    const f = fileMap.get(id);
                    return f ? renderThumb(f, g) : null;
                  })}</div>
                </div>
              );
            })}
            {!groups.filter(g => g.kind !== 'face' && g.kind !== 'person' && g.kind !== 'audio').length && <div className="empty">扫描后在这里查看相似内容分组</div>}
          </div>
        )}

        {tab === 'persons' && (
          <div className="group-list">
            <p className="hint">按人物身份分组：人脸为强证据，无人脸时用身体 ReID。同一人物下会按文件所在文件夹拆成小分组，并显示每个文件夹的疑似相似文件数。每条记录都保存在数据库，下次分析自动复用。</p>
            {groups.filter(g => g.kind === 'person').map(g => {
              const byFolder = new Map<string, number[]>();
              for (const id of g.members) {
                const f = fileMap.get(id);
                if (!f) continue;
                const dir = folderOf(f.path);
                if (!byFolder.has(dir)) byFolder.set(dir, []);
                byFolder.get(dir)!.push(id);
              }
              const folderGroups = Array.from(byFolder.entries())
                .map(([dir, ids]) => ({ dir, name: folderNameOf(dir), ids }))
                .sort((a, b) => b.ids.length - a.ids.length || a.name.localeCompare(b.name));
              return (
                <div className="group-card" key={g.id}>
                  <div className="group-head">
                    <span className="tag person-tag">{g.label}</span>
                    <span className="title">{g.members.length} 个文件 · {folderGroups.length} 个文件夹</span>
                    <span className="score">身份匹配 {g.score}%</span>
                  </div>
                  <div className="person-folders">
                    {folderGroups.map(fg => (
                      <div className="person-folder" key={fg.dir || '__root__'}>
                        <div className="person-folder-head">
                          <span className="folder-name">{fg.name}</span>
                          <span className="folder-count">{fg.ids.length} 个疑似相似文件</span>
                          {fg.dir && <span className="path" title={fg.dir}>{fg.dir}</span>}
                        </div>
                        <div className="thumbs">{fg.ids.map(id => {
                          const f = fileMap.get(id);
                          return f ? renderThumb(f, g) : null;
                        })}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
            {!groups.filter(g => g.kind === 'person').length && (
              <div className="empty">点击上方「分析人物」识别相同人物（需先扫描，并确保模型文件齐全）</div>
            )}
            <h3>人物分析记录（{personRecords.length}）</h3>
            <div className="frame-records">
              {personRecords.slice(0, 200).map(r => {
                const f = fileMap.get(r.fileId);
                return (
                  <div className="frame-record" key={r.id}>
                    <div className="frame-record-head">
                      <span className="title">{f?.name ?? `文件 ${r.fileId}`}</span>
                      <span className={`tag ${r.detectType === 'face' ? 'person-tag' : 'body-tag'}`}>
                        {r.detectType === 'face' ? '人脸' : '身体'}
                      </span>
                      <span className="muted">{r.timeSec.toFixed(1)}s</span>
                      <span className="muted">置信度 {(r.confidence * 100).toFixed(0)}%</span>
                      <span className="muted">簇 #{r.clusterId || '—'}</span>
                      <span className="muted">{new Date(r.createdAt).toLocaleString()}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {tab === 'audio' && (
          <div className="group-list">
            <p className="hint">音频相似分组与视觉分组、人物分组完全分开。判定只看音轨内容指纹，不使用文件名、码率、尺寸等元信息；码率只用于展示。音频分析库按归一化路径唯一存储，原扫描记录和合并记录只建立关联，不复制音频数据。</p>
            {audioGroups.map(g => {
              const groupCrossPaths = crossPathsOfGroup(g, fileMap, viewRoots);
              return (
                <div className="group-card" key={g.id}>
                  <div className="group-head">
                    <span className="tag audio-tag">{g.label}</span>
                    <span className="title">{g.members.length} 个文件</span>
                    <span className="score">音频匹配 {g.score}%</span>
                    {groupCrossPaths.length > 1 && (
                      <span className="cross-path-tag" title={groupCrossPaths.join('\n')}>跨路径 · {groupCrossPaths.length} 处</span>
                    )}
                  </div>
                  <div className="thumbs">{g.members.map(id => {
                    const f = fileMap.get(id);
                    return f ? renderThumb(f, g) : null;
                  })}</div>
                </div>
              );
            })}
            {!audioGroups.length && <div className="empty">点击上方「分析音频」查找音轨相同的文件（视频需含音轨）</div>}
            <h3>音频分析记录（{audioRecords.length}）</h3>
            <div className="frame-records">
              {audioRecords.slice(0, 200).map(r => (
                <div className="frame-record" key={r.pathKey}>
                  <div className="frame-record-head">
                    <span className="title" title={r.path}>{r.path.split(/[\\/]/).pop()}</span>
                    <span className="muted">{r.codec || '未知编码'}</span>
                    <span className="muted">{fmtBitrate(r.bitrate)}</span>
                    <span className="muted">{r.sampleRate ? `${r.sampleRate} Hz` : '—'}</span>
                    <span className="muted">{r.fingerprintCount ?? r.fingerprints?.length ?? 0} 帧指纹</span>
                    <span className="muted">{new Date(r.analyzedAt).toLocaleString()}</span>
                  </div>
                </div>
              ))}
              {!audioRecords.length && <div className="empty">暂无音频分析记录</div>}
            </div>
          </div>
        )}

        {tab === 'files' && <div className="file-grid">{files.map(f => renderThumb(f))}</div>}

        {tab === 'history' && (
          <div className="history-wrap">
            <h3>移动记录</h3>
            <div className="history">
              {history.length ? history.map(h => (
                <div className="history-row" key={h.id}>
                  <span>{new Date(h.movedAt).toLocaleString()}</span>
                  <span className="path">{h.targetPath}</span>
                  {h.overwritten ? <span className="badge">曾覆盖</span> : null}
                  <span>{h.sha256.slice(0, 12)}…</span>
                </div>
              )) : <div className="empty">暂无移动记录</div>}
            </div>
            <h3>删除记录</h3>
            <div className="history">
              {deleteHistory.length ? deleteHistory.map(h => (
                <div className="history-row" key={h.id}>
                  <span>{new Date(h.deletedAt).toLocaleString()}</span>
                  <span className="path">{h.path}</span>
                  <span className="muted">已移入回收站</span>
                </div>
              )) : <div className="empty">暂无删除记录</div>}
            </div>
          </div>
        )}
      </main>

      {selected.length > 0 && (
        <div className="selection-bar">
          <span>已选中 {selected.length} 个文件</span>
          <button className="btn small" onClick={() => setSelected([])}>清空选择</button>
          <button className="btn small danger" onClick={() => setPendingDelete(selected.slice())}>删除选中</button>
        </div>
      )}

      {plan.length > 0 && (
        <div className="modal-mask">
          <div className="modal">
            <h2>确认移动 {plan.length} 个文件</h2>
            <p className="hint">目标目录为基准文件所在目录，基准文件本身不移动。同名冲突策略：{collisionPolicy}</p>
            {collisionPolicy === 'ask' && plan.some(p => p.collision) && (
              <div className="ask-box">
                {plan.filter(p => p.collision).map(p => (
                  <div className="plan-row" key={p.fileId}>
                    <span className="path">{p.originalName} → {p.finalName}</span>
                    <label className="check-label"><input type="checkbox" checked={!!askDecisions[p.fileId]} onChange={e => {
                      const next = { ...askDecisions, [p.fileId]: e.target.checked };
                      setAskDecisions(next);
                      window.electronAPI.buildOrganizePlan({
                        baseFileId: planBaseId,
                        fileIds: plan.map(x => x.fileId), collisionPolicy: 'ask', overwriteDecisions: next,
                      }).then(setPlan);
                    }} />覆盖</label>
                  </div>
                ))}
              </div>
            )}
            <div className="plan-list">
              {plan.map(p => (
                <div className="plan-row" key={p.fileId}>
                  <span className="path">{p.sourcePath}</span>
                  <span className="arrow">→</span>
                  <span className="path">{p.finalName}</span>
                  {p.nameRule === 'same-name-numbered' && <span className="badge">同名+序号</span>}
                  {p.nameRule === 'different-name-prefixed' && <span className="badge blue">基准名+原名</span>}
                  {p.willOverwrite && <span className="badge red">将覆盖</span>}
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button className="btn" onClick={() => setPlan([])}>取消</button>
              <button className="btn primary" onClick={doOrganize} disabled={busy}>确认移动</button>
            </div>
          </div>
        </div>
      )}

      {pendingDelete.length > 0 && (
        <div className="modal-mask">
          <div className="modal">
            <h2>确认删除 {pendingDelete.length} 个文件</h2>
            <p className="hint danger-text">这些文件会被移入系统回收站，不是永久删除。你可以随时从回收站恢复。</p>
            <div className="plan-list">
              {pendingDelete.map(id => {
                const f = fileMap.get(id);
                return f ? <div className="plan-row" key={id}><span className="path">{f.path}</span></div> : null;
              })}
            </div>
            <div className="modal-actions">
              <button className="btn" onClick={() => setPendingDelete([])}>取消</button>
              <button className="btn danger" onClick={confirmDelete} disabled={busy}>确认移入回收站</button>
            </div>
          </div>
        </div>
      )}

      {exportDialog && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 480 }}>
            <h2>加密导出扫描记录</h2>
            <p className="hint danger-text">备份将使用 AES-256-GCM 加密，密码不会被保存或写入文件。请牢记密码，丢失后无法恢复备份内容。</p>
            <label className="row-label" style={{ display: 'block', marginTop: 10 }}>导出密码
              <input type="password" value={exportDialog.password}
                onChange={e => setExportDialog({ ...exportDialog, password: e.target.value })}
                placeholder="设置密码" style={{ width: '100%', padding: '8px', boxSizing: 'border-box', marginTop: 4 }} />
            </label>
            <label className="row-label" style={{ display: 'block', marginTop: 10 }}>确认密码
              <input type="password" value={exportDialog.confirm}
                onChange={e => setExportDialog({ ...exportDialog, confirm: e.target.value })}
                placeholder="再次输入密码" style={{ width: '100%', padding: '8px', boxSizing: 'border-box', marginTop: 4 }} />
            </label>
            <div className="modal-actions">
              <button className="btn" onClick={() => setExportDialog(null)}>取消</button>
              <button className="btn primary" disabled={busy || !exportDialog.password || exportDialog.password !== exportDialog.confirm}
                onClick={confirmExportSnapshots}>加密并导出</button>
            </div>
          </div>
        </div>
      )}

      {importDialog && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 480 }}>
            <h2>导入扫描记录</h2>
            <p className="hint">加密备份需要输入密码；早期导出的明文 JSON 备份可留空。</p>
            <label className="row-label" style={{ display: 'block', marginTop: 10 }}>备份密码
              <input type="password" value={importDialog.password}
                onChange={e => setImportDialog({ password: e.target.value })}
                placeholder="加密备份密码" style={{ width: '100%', padding: '8px', boxSizing: 'border-box', marginTop: 4 }} />
            </label>
            <div className="modal-actions">
              <button className="btn" onClick={() => setImportDialog(null)}>取消</button>
              <button className="btn primary" disabled={busy} onClick={confirmImportSnapshots}>选择文件并导入</button>
            </div>
          </div>
        </div>
      )}

      {renameTarget && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 480 }}>
            <h2>重命名扫描记录</h2>
            <input type="text" value={renameTarget.name} onChange={e => setRenameTarget({ ...renameTarget, name: e.target.value })}
              placeholder="输入新的记录名称" style={{ width: '100%', padding: '8px', boxSizing: 'border-box' }} />
            <div className="modal-actions">
              <button className="btn" onClick={() => setRenameTarget(null)}>取消</button>
              <button className="btn primary" disabled={busy || !renameTarget.name.trim()} onClick={confirmRenameSnapshot}>保存</button>
            </div>
          </div>
        </div>
      )}

      {mergeDialog && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 560 }}>
            <h2>{mergeDialog.keepOriginals ? '生成合并结果' : '合并'} {mergeDialog.ids.length} 条扫描记录</h2>
            <p className={mergeDialog.keepOriginals ? 'hint' : 'hint danger-text'}>{mergeDialog.keepOriginals
              ? '将新建一条合并结果记录并保留选中的原记录；当前文件、相似分组、人物分组与人物数据库都会更新为合并结果，原记录仍可从扫描记录列表中载入。磁盘文件不会被移动或删除。'
              : '将新建一条合并记录并删除选中的原记录；当前文件、相似分组、人物分组与人物数据库都会更新为合并结果。磁盘文件不会被移动或删除。'}</p>
            <div className="plan-list">
              {snapshots.filter(s => mergeDialog.ids.includes(s.id)).map(s => (
                <div className="plan-row" key={s.id}>
                  <span>{s.name}</span>
                  <span className="muted" title={snapshotTooltip(s)}>悬浮查看主路径</span>
                </div>
              ))}
            </div>
            <label className="row-label" style={{ display: 'block', marginTop: 12 }}>新记录名称
              <input type="text" value={mergeDialog.name} onChange={e => setMergeDialog({ ...mergeDialog, name: e.target.value })}
                placeholder="合并后的记录名称" style={{ width: '100%', padding: '8px', boxSizing: 'border-box', marginTop: 4 }} />
            </label>
            <div className="modal-actions">
              <button className="btn" onClick={() => setMergeDialog(null)}>取消</button>
              <button className="btn primary" disabled={busy || !mergeDialog.name.trim()} onClick={confirmMergePersistent}>{mergeDialog.keepOriginals ? '生成合并结果' : '确认合并'}</button>
            </div>
          </div>
        </div>
      )}

      {pathFix && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 720 }}>
            <h2>处理扫描记录主路径</h2>
            <p className="hint">记录「{pathFix.name}」包含 {pathFix.roots.length} 条扫描路径。丢失的路径可填写新路径变更，或勾选忽略并备注（标记已删除，后续载入不再需要该路径下的数据）。</p>
            <div className="plan-list" style={{ maxHeight: 360, overflowY: 'auto' }}>
              {pathFix.roots.map((r, i) => {
                const update = (patch: Partial<PathFixRoot>) =>
                  setPathFix(prev => prev ? {
                    ...prev, roots: prev.roots.map((x, idx) => idx === i ? { ...x, ...patch } : x),
                  } : prev);
                return (
                  <div className="path-fix-row" key={`${r.path}-${i}`}>
                    <div className="path-fix-head">
                      <span className="tag">{i + 1}</span>
                      <span className="path" title={r.path}>{r.path}</span>
                      <span className={r.ignored ? 'warn-text' : r.exists ? 'muted' : 'danger-text'}>
                        {r.ignored ? '已忽略' : r.exists ? '存在' : '丢失'} · {r.fileCount} 文件
                      </span>
                    </div>
                    {!r.ignored && (r.exists || !r.ignore) && (
                      <div className="path-fix-controls">
                        <input type="text" value={r.newPath} onChange={e => update({ newPath: e.target.value })}
                          placeholder={r.exists ? '新路径（可选）' : '填写新的主路径'} style={{ flex: 1, minWidth: 0, padding: '6px 8px' }} />
                        <button className="btn small" onClick={async () => {
                          const p = await window.electronAPI.pickDirectory();
                          if (p) update({ newPath: p });
                        }}>浏览…</button>
                      </div>
                    )}
                    {!r.ignored && (
                      <div className="path-fix-controls">
                        <label className="check-label">
                          <input type="checkbox" checked={r.ignore} onChange={e => update({ ignore: e.target.checked })} />忽略该路径（标记已删除）
                        </label>
                        {r.ignore && (
                          <input type="text" value={r.note} onChange={e => update({ note: e.target.value })}
                            placeholder="备注原因" style={{ flex: 1, minWidth: 0, padding: '6px 8px' }} />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="hint">只修改扫描记录里保存的路径与状态，不会移动或删除磁盘文件。</p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setPathFix(null)}>取消</button>
              <button className="btn" disabled={busy} onClick={() => confirmPathFix(false)}>仅保存</button>
              <button className="btn primary" disabled={busy} onClick={() => confirmPathFix(true)}>保存并载入</button>
            </div>
          </div>
        </div>
      )}

      {pendingSnapshotDelete.length > 0 && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 520 }}>
            <h2>确认删除 {pendingSnapshotDelete.length} 条扫描记录</h2>
            <p className="hint danger-text">只删除保存的扫描结果快照，不会删除磁盘文件、人物记录或操作历史。删除后无法恢复。</p>
            <div className="plan-list">
              {snapshots.filter(s => pendingSnapshotDelete.includes(s.id)).map(s => (
                <div className="plan-row" key={s.id}>
                  <span>{s.name}</span>
                  <span className="muted">{s.fileCount} 文件 / {s.groupCount} 组</span>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button className="btn" onClick={() => setPendingSnapshotDelete([])}>取消</button>
              <button className="btn danger" onClick={confirmDeleteSnapshots} disabled={busy}>确认删除</button>
            </div>
          </div>
        </div>
      )}

      {confirmClear && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 480 }}>
            <h2>清空扫描数据</h2>
            <p className="hint danger-text">将删除全部文件分析记录、{scanStats?.personRecords ?? 0} 条人物记录、分组和所有扫描记录，下次扫描需重新分析。移动与删除操作记录不受影响，磁盘上的实际文件不会被删除。</p>
            <div className="modal-actions">
              <button className="btn" onClick={() => setConfirmClear(false)}>取消</button>
              <button className="btn danger" onClick={doClearData}>确认清空</button>
            </div>
          </div>
        </div>
      )}

      {result && (
        <div className="toast">
          <span>已移动 {result.moved} 个文件{result.overwritten ? `，覆盖 ${result.overwritten} 个` : ''}</span>
          <button className="btn small" onClick={doUndo}>一键撤销</button>
          <button className="btn small" onClick={() => setResult(null)}>关闭</button>
        </div>
      )}

      {delResult && (
        <div className="toast">
          <span>已移入回收站 {delResult.deleted} 个文件</span>
          <button className="btn small" onClick={() => setDelResult(null)}>关闭</button>
        </div>
      )}
    </div>
  );
}

export default App;
