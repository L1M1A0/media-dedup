interface PathRelocationDetail {
  id: number;
  oldPath: string;
  newPath: string;
  name: string;
  sha256: string;
}

interface ScanResult {
  scanned: number;
  failed: number;
  reused: number;
  skipped: number;
  relocated: number;
  relocations?: PathRelocationDetail[];
  syncedMerged?: number;
  removedStale?: number;
  keptMoved?: number;
  removedDuplicateRefs?: number;
  audioAnalyzed?: number;
  cancelled: boolean;
}

export interface ElectronAPI {
  authStatus: () => Promise<{ hasPassword: boolean; unlocked: boolean }>;
  authSetPassword: (password: string) => Promise<{ ok: boolean }>;
  authUnlock: (password: string) => Promise<{ ok: boolean }>;
  authChangePassword: (oldPassword: string, newPassword: string) => Promise<{ ok: boolean }>;
  authRemovePassword: () => Promise<{ ok: boolean }>;
  authLock: () => Promise<{ ok: boolean }>;
  pickDirectory: () => Promise<string | null>;
  scan: (roots: string | string[], options?: any) => Promise<ScanResult>;
  scanIncremental: (roots: string | string[], threshold?: number, options?: any) => Promise<ScanResult & {
    snapshot: any; snapshots: any[]; files: any[]; groups: any[]; updatedExisting: boolean;
  }>;
  cancelScan: () => Promise<{ requested: boolean; wasCancelled: boolean }>;
  clearScanData: () => Promise<{ files: number; frameRecords: number; personRecords: number; audioRecords: number; groups: number; dbPath: string }>;
  getScanStats: () => Promise<{ files: number; frameRecords: number; personRecords: number; audioRecords: number; groups: number; dbPath: string }>;
  getFrameRecords: () => Promise<any[]>;
  getFiles: () => Promise<any[]>;
  group: (threshold?: number) => Promise<any[]>;
  refreshGroups: () => Promise<{ groups: any[]; removedGroups: number; removedFiles: number }>;
  saveScanSnapshot: (roots: string | string[]) => Promise<any>;
  mergeScanSnapshot: (roots: string | string[]) => Promise<any>;
  mergeScanSnapshots: (ids: number[], mode: 'groups' | 'person') => Promise<{ files: any[]; groups: any[]; roots: string[]; audio?: AudioFillStats }>;
  findCrossSimilar: (ids: number[], threshold?: number) => Promise<{ files: any[]; groups: any[]; sourceByFile: Record<number, string[]>; roots: string[]; audio?: AudioFillStats }>;
  getScanSnapshots: () => Promise<any[]>;
  checkSnapshotPaths: (id: number) => Promise<{ roots: { path: string; exists: boolean; ignored: boolean; fileCount: number }[] } | null>;
  remapSnapshotPath: (id: number, oldPrefix: string, newPrefix: string) => Promise<{ changed: number; total: number; root: string; roots: string[] } | null>;
  ignoreSnapshotRoot: (id: number, rootPath: string, note: string) => Promise<{ changed: number; total: number; root: string; roots: string[] } | null>;
  loadScanSnapshot: (id: number) => Promise<{ files: any[]; groups: any[]; roots: string[]; name: string } | null>;
  deleteScanSnapshot: (id: number) => Promise<any[]>;
  deleteScanSnapshots: (ids: number[]) => Promise<any[]>;
  renameScanSnapshot: (id: number, name: string) => Promise<any[]>;
  mergeScanSnapshotsPersistent: (ids: number[], name?: string, keepOriginals?: boolean) => Promise<{
    snapshot: any; snapshots: any[]; keptOriginals: number; audio?: AudioFillStats;
  }>;
  exportScanRecords: (ids: number[], password: string) => Promise<{ canceled: boolean; path: string; count: number }>;
  importScanRecords: (password: string) => Promise<{
    canceled: boolean; imported: number; skipped: number; snapshots: any[];
  }>;
  getGroups: () => Promise<any[]>;
  clusterFaces: (threshold?: number) => Promise<any[]>;
  personModelsReady: () => Promise<{ ready: boolean; dir: string; missing: string[] }>;
  analyzePersons: (options?: any) => Promise<{ analyzed: number; reused: number; records: number; failed: number; cancelled: boolean; clusters: any[]; snapshotId?: number }>;
  cancelPersonAnalyze: () => Promise<{ requested: boolean; wasCancelled: boolean }>;
  getPersonRecords: () => Promise<any[]>;
  analyzeAudio: (threshold?: number, options?: { resume?: boolean; skipSuccessful?: boolean }) => Promise<{
    analyzed: number; reused: number; skipped: number; failed: number; groups: number;
    cancelled: boolean; resumed: boolean; startAt: number; total: number;
  }>;
  cancelAudioAnalyze: () => Promise<{ requested: boolean; wasCancelled: boolean }>;
  getAudioRecords: () => Promise<any[]>;
  getAudioGroups: () => Promise<any[]>;
  getAudioForSnapshot: (id: number) => Promise<{ records: any[]; groups: any[] }>;
  getAudioProgress: () => Promise<{
    snapshotId: number; cursor: number; total: number; analyzed: number; reused: number;
    skipped: number; failed: number; status: string; updatedAt: number;
  } | null>;
  resetAudioProgress: () => Promise<{ ok: boolean }>;
  onPersonProgress: (callback: (progress: any) => void) => void;
  onAudioProgress: (callback: (progress: any) => void) => void;
  buildOrganizePlan: (options: any) => Promise<any[]>;
  executeOrganize: (plan: any[]) => Promise<{ batchId: string; moved: number; overwritten: number; failed: any[] }>;
  undoBatch: (batchId: string) => Promise<{ restored: number; failed: any[] }>;
  getMoveHistory: () => Promise<any[]>;
  openFile: (filePath: string) => Promise<string | null>;
  openFileWith: (filePath: string, playerPath: string) => Promise<string | null>;
  revealFile: (filePath: string) => Promise<string | null>;
  pickPlayer: () => Promise<string | null>;
  deleteFiles: (fileIds: number[]) => Promise<{ batchId: string; deleted: number; failed: any[] }>;
  getDeleteHistory: () => Promise<any[]>;
  onScanProgress: (callback: (progress: any) => void) => void;
}

declare global {
  interface AudioFillStats {
    analyzed: number;
    reused: number;
    skipped: number;
    failed: number;
    cancelled: boolean;
  }

  interface Window {
    electronAPI: ElectronAPI;
  }
}
