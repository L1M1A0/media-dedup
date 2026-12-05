import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  authStatus: () => ipcRenderer.invoke('auth-status'),
  authSetPassword: (password: string) => ipcRenderer.invoke('auth-set-password', password),
  authUnlock: (password: string) => ipcRenderer.invoke('auth-unlock', password),
  authChangePassword: (oldPassword: string, newPassword: string) =>
    ipcRenderer.invoke('auth-change-password', oldPassword, newPassword),
  authRemovePassword: () => ipcRenderer.invoke('auth-remove-password'),
  authLock: () => ipcRenderer.invoke('auth-lock'),
  pickDirectory: () => ipcRenderer.invoke('pick-directory'),
  scan: (roots: string | string[], options?: any) => ipcRenderer.invoke('scan', roots, options),
  scanIncremental: (roots: string | string[], threshold?: number, options?: any) =>
    ipcRenderer.invoke('scan-incremental', roots, threshold, options),
  cancelScan: () => ipcRenderer.invoke('cancel-scan'),
  clearScanData: () => ipcRenderer.invoke('clear-scan-data'),
  getScanStats: () => ipcRenderer.invoke('get-scan-stats'),
  getFrameRecords: () => ipcRenderer.invoke('get-frame-records'),
  getFiles: () => ipcRenderer.invoke('get-files'),
  group: (threshold?: number) => ipcRenderer.invoke('group', threshold),
  refreshGroups: () => ipcRenderer.invoke('refresh-groups'),
  saveScanSnapshot: (roots: string | string[]) => ipcRenderer.invoke('save-scan-snapshot', roots),
  mergeScanSnapshot: (roots: string | string[]) => ipcRenderer.invoke('merge-scan-snapshot', roots),
  mergeScanSnapshots: (ids: number[], mode: 'groups' | 'person') => ipcRenderer.invoke('merge-scan-snapshots', ids, mode),
  findCrossSimilar: (ids: number[], threshold?: number) => ipcRenderer.invoke('find-cross-similar', ids, threshold),
  getScanSnapshots: () => ipcRenderer.invoke('get-scan-snapshots'),
  checkSnapshotPaths: (id: number) => ipcRenderer.invoke('check-snapshot-paths', id),
  remapSnapshotPath: (id: number, oldPrefix: string, newPrefix: string) =>
    ipcRenderer.invoke('remap-snapshot-path', id, oldPrefix, newPrefix),
  ignoreSnapshotRoot: (id: number, rootPath: string, note: string) =>
    ipcRenderer.invoke('ignore-snapshot-root', id, rootPath, note),
  loadScanSnapshot: (id: number) => ipcRenderer.invoke('load-scan-snapshot', id),
  deleteScanSnapshot: (id: number) => ipcRenderer.invoke('delete-scan-snapshot', id),
  deleteScanSnapshots: (ids: number[]) => ipcRenderer.invoke('delete-scan-snapshots', ids),
  renameScanSnapshot: (id: number, name: string) => ipcRenderer.invoke('rename-scan-snapshot', id, name),
  mergeScanSnapshotsPersistent: (ids: number[], name?: string, keepOriginals?: boolean) =>
    ipcRenderer.invoke('merge-scan-snapshots-persistent', ids, name, keepOriginals),
  exportScanRecords: (ids: number[], password: string) => ipcRenderer.invoke('export-scan-records', ids, password),
  importScanRecords: (password: string) => ipcRenderer.invoke('import-scan-records', password),
  getGroups: () => ipcRenderer.invoke('get-groups'),
  clusterFaces: (threshold?: number) => ipcRenderer.invoke('cluster-faces', threshold),
  personModelsReady: () => ipcRenderer.invoke('person-models-ready'),
  analyzePersons: (options?: any) => ipcRenderer.invoke('analyze-persons', options),
  cancelPersonAnalyze: () => ipcRenderer.invoke('cancel-person-analyze'),
  getPersonRecords: () => ipcRenderer.invoke('get-person-records'),
  analyzeAudio: (threshold?: number, options?: { resume?: boolean; skipSuccessful?: boolean }) =>
    ipcRenderer.invoke('analyze-audio', threshold, options),
  cancelAudioAnalyze: () => ipcRenderer.invoke('cancel-audio-analyze'),
  getAudioRecords: () => ipcRenderer.invoke('get-audio-records'),
  getAudioGroups: () => ipcRenderer.invoke('get-audio-groups'),
  getAudioForSnapshot: (id: number) => ipcRenderer.invoke('get-audio-for-snapshot', id),
  getAudioProgress: () => ipcRenderer.invoke('get-audio-progress'),
  resetAudioProgress: () => ipcRenderer.invoke('reset-audio-progress'),
  buildOrganizePlan: (options: any) => ipcRenderer.invoke('build-organize-plan', options),
  executeOrganize: (plan: any[]) => ipcRenderer.invoke('execute-organize', plan),
  undoBatch: (batchId: string) => ipcRenderer.invoke('undo-batch', batchId),
  getMoveHistory: () => ipcRenderer.invoke('get-move-history'),
  openFile: (filePath: string) => ipcRenderer.invoke('open-file', filePath),
  openFileWith: (filePath: string, playerPath: string) => ipcRenderer.invoke('open-file-with', filePath, playerPath),
  revealFile: (filePath: string) => ipcRenderer.invoke('reveal-file', filePath),
  pickPlayer: () => ipcRenderer.invoke('pick-player'),
  deleteFiles: (fileIds: number[]) => ipcRenderer.invoke('delete-files', fileIds),
  getDeleteHistory: () => ipcRenderer.invoke('get-delete-history'),
  onScanProgress: (callback: (progress: any) => void) => {
    ipcRenderer.on('scan-progress', (_event, progress) => callback(progress));
  },
  onPersonProgress: (callback: (progress: any) => void) => {
    ipcRenderer.on('person-progress', (_event, progress) => callback(progress));
  },
  onAudioProgress: (callback: (progress: any) => void) => {
    ipcRenderer.on('audio-progress', (_event, progress) => callback(progress));
  },
});
