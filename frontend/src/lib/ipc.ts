import { invoke } from "@tauri-apps/api/core";

// 类型与 crates/core 里的同名结构体一一对应，字段名是 camelCase

export interface LibraryOverview {
  all: number;
  recent: number;
  favorites: number;
  uncategorized: number;
  recentlyDeleted: number;
}

export type FixedLibraryView = "all" | "recent" | "favorites" | "uncategorized" | "recentlyDeleted";
export type LibraryView = FixedLibraryView | { category: string };
/** 分页读取能用的筛选。 */
export type StickerPageFilter = "all" | "favorites" | "uncategorized" | { category: string };

export interface Category {
  id: string;
  name: string;
  color: string;
  position: number;
}

export interface CategorySummary extends Category {
  stickerCount: number;
  totalStickerCount: number;
}

export type PreparedDrag = { path: string; iconPath: string };

export interface Sticker {
  id: string;
  name: string;
  width: number;
  height: number;
  byteSize: number;
  animated: boolean;
  addedAt: number;
  favorite: boolean;
  deletedAt: number | null;
  purgeAt: number | null;
  usageCount: number;
  usageDevices: number;
  lastUsedAt: number | null;
  caption: string | null;
  category: Category | null;
  objectPath: string;
  thumbnailPath: string;
}

/** 分页位置：上一页最后一张表情的添加时间和 id。 */
export interface StickerCursor {
  addedAt: number;
  id: string;
}

export interface StickerPage {
  stickers: Sticker[];
  next: StickerCursor | null;
}

export interface ImportFailure {
  path: string;
  message: string;
  /** 这一条代表几项未导入；压缩包超过限制时剩余条目合并成一条。 */
  count: number;
}

export interface ImportReport {
  added: number;
  existing: number;
  restored: number;
  skipped: number;
  failures: ImportFailure[];
  stickerIds: string[];
  cancelled: boolean;
}

export type ClipboardImport = { kind: "imported"; report: ImportReport } | { kind: "empty"; message: string };
export type ExternalDropEvent = { type: "enter" | "leave" | "receiving" | "receivingDone" } | { type: "rejected" | "failed"; message: string };
export interface ImportStatus { batch: number; running: boolean; progress: { processed: number; total: number }; report: ImportReport | null; error: string | null }
export interface RemoteDevice { id: string; name: string; platform: string; lastSyncAt: number; received: Record<string, number> }
export interface StickerSyncInfo { waitingUpload: boolean; deviceCount: number | null }

export interface PreviewSticker {
  name: string;
  usageCount: number;
  category: string | null;
  thumbnailPath: string;
  objectPath: string;
}
export interface PreviewRequest {
  requestId: number;
  sticker: PreviewSticker;
  fade: boolean;
}

export type AiFormat = "auto" | "responses" | "chatCompletions";
export interface AiOptions {
  enabled: boolean; address: string; model: string; format: AiFormat;
  fillNames: boolean; autoImport: boolean; pauseOnMetered: boolean;
}
export interface AiConfig extends AiOptions {
  probe: { format: AiFormat | null; omitStore: boolean };
}
export interface AiStatus {
  batch: string; automatic: boolean; running: boolean; cancelled: boolean; total: number; done: number;
  captions: number; names: number; skipped: number; failed: number; message: string | null; error: string | null;
}
export interface Suggestion { text: string; name: string }
export const ipc = {
  aiSettings: () => invoke<AiConfig & { hasKey: boolean }>("ai_settings"),
  setAiSettings: (options: AiOptions, key: string | null) => invoke<AiConfig & { hasKey: boolean }>("set_ai_settings", { options, key }),
  aiPending: () => invoke<string[]>("ai_pending", { ids: null }),
  enqueueAi: (ids: string[], allPending = false) => invoke<AiStatus>("enqueue_ai", { ids, allPending }),
  cancelAi: (batch: string) => invoke<void>("cancel_ai", { batch }),
  aiStatus: () => invoke<AiStatus[]>("ai_status"),
  aiMarks: (id: string) => invoke<{ caption: boolean; name: boolean; defaultName: boolean }>("ai_marks", { id }),
  aiSuggest: (id: string) => invoke<Suggestion>("ai_suggest", { id }),
  testAi: () => invoke<AiFormat>("test_ai"),
  undoAi: (batch: string) => invoke<number>("undo_ai", { batch }),
  showPreview: (sticker: PreviewSticker, anchor: { top: number; height: number }) => invoke<void>("show_preview", { sticker, anchor }),
  hidePreview: () => invoke<void>("hide_preview"),
  previewSession: () => invoke<PreviewRequest | null>("preview_session"),
  previewReady: (requestId: number, cardHeight: number) => invoke<boolean>("preview_ready", { requestId, cardHeight }),
  importClipboard: () => invoke<ClipboardImport>("import_clipboard"),
  importStatus: () => invoke<ImportStatus>("import_status"),
  cancelImport: () => invoke<void>("cancel_import"),
  setStickersCategory: (ids: string[], categoryId: string | null) => invoke<number>("set_stickers_category", { ids, categoryId }),
  createCategoryAndSetStickers: (ids: string[], name: string) => invoke<[Category, number]>("create_category_and_set_stickers", { ids, name }),
  setSyncPaused: (paused: boolean) => invoke<void>("set_sync_paused", { paused }),
  setPauseOnMetered: (enabled: boolean) => invoke<void>("set_pause_on_metered", { enabled }),
  stickerSyncInfo: (id: string) => invoke<StickerSyncInfo | null>("sticker_sync_info", { id }),
  showSyncDetails: () => invoke<void>("show_sync_details"),
  takeSyncDetailsRequest: () => invoke<boolean>("take_sync_details_request"),
  syncStatus: () => invoke<SyncStatus>("sync_status"),
  syncNow: () => invoke<void>("sync_now"),
  inspectSyncFolder: (path: string) => invoke<SyncFolderInfo>("inspect_sync_folder", { path }),
  joinSyncFolder: (path: string, expectedId: string | null) => invoke<void>("join_sync_folder", { path, expectedId }),
  stopSync: () => invoke<void>("stop_sync"),
  inspectNetworkTarget: (connectionId: string, target: NetworkTarget, credentials: SyncCredentials) => invoke<SyncTargetInfo>("inspect_network_target", { connectionId, target, credentials }),
  joinNetworkTarget: (connectionId: string, expectedId: string | null) => invoke<void>("join_network_target", { connectionId, expectedId }),
  cancelSyncConnection: (connectionId: string) => invoke<void>("cancel_sync_connection", { connectionId }),
  updateSyncCredentials: (connectionId: string, credentials: SyncCredentials) => invoke<void>("update_sync_credentials", { connectionId, credentials }),
  setDeviceName: (name: string) => invoke<void>("set_device_name", { name }),
  getSettings: () => invoke<Settings>("get_settings"),
  setAppearance: (appearance: Settings["appearance"]) => invoke<Settings>("set_appearance", { appearance }),
  setBallVisible: (visible: boolean) => invoke<Settings>("set_ball_visible", { visible }),
  setBallAutoHide: (seconds: 3 | 10 | null) => invoke<Settings>("set_ball_auto_hide", { seconds }),
  setBallSize: (size: number) => invoke<Settings>("set_ball_size", { size }),
  previewBallSize: (size: number | null) => invoke<void>("preview_ball_size", { size }),
  setStickerTileSize: (size: number) => invoke<Settings>("set_sticker_tile_size", { size }),
  getAutostart: () => invoke<boolean>("get_autostart"),
  setAutostart: (enabled: boolean) => invoke<{ enabled: boolean | null; error: string | null }>("set_autostart", { enabled }),
  libraryLocation: () => invoke<LibraryLocation>("library_location"),
  inspectLibraryTarget: (path: string) => invoke<{ path: string; isDefault: boolean; files: number; bytes: number }>("inspect_library_target", { path }),
  moveLibrary: (path: string) => invoke<MoveReport>("move_library", { path }),
  libraryMoveStatus: () => invoke<MoveStatus>("library_move_status"),
  cancelLibraryMove: () => invoke<void>("cancel_library_move"),
  clearLibraryMoveNotice: () => invoke<void>("clear_library_move_notice"),
  exportStickers: (scope: ExportScope, format: ExportFormat, destination: string, name: string) =>
    invoke<ExportReport>("export_stickers", { scope, format, destination, name, utcOffsetMinutes: -new Date().getTimezoneOffset() }),
  exportStatus: () => invoke<ExportStatus>("export_status"),
  cancelExport: () => invoke<void>("cancel_export"),
  revealExport: () => invoke<void>("reveal_export"),
  openLibraryDirectory: () => invoke<void>("open_library_directory"),
  takePreferencesRequest: () => invoke<boolean>("take_preferences_request"),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  checkUpdate: () => invoke<UpdateStatus>("check_update"),
  installUpdate: () => invoke<void>("install_update"),
  ignoreUpdate: (version: string) => invoke<void>("ignore_update", { version }),
  setAutoCheckUpdates: (enabled: boolean) => invoke<Settings>("set_auto_check_updates", { enabled }),
  takeUpdateRequest: () => invoke<boolean>("take_update_request"),
  ballState: () => invoke<BallSnapshot>("ball_state"),
  ballPointerDown: () => invoke<void>("ball_pointer_down"),
  setBallDrop: (paths: string[] | null) => invoke<void>("set_ball_drop", { paths }),
  ballMessage: (message: string) => invoke<void>("ball_message", { message }),
  showBallMenu: () => invoke<void>("show_ball_menu"),
  panelSession: () => invoke<{ pinned: boolean; visible: boolean }>("panel_session"),
  setPanelPinned: (pinned: boolean) => invoke<void>("set_panel_pinned", { pinned }),
  setPanelDragging: (dragging: boolean) => invoke<void>("set_panel_dragging", { dragging }),
  hidePanel: (onlyIfUnpinned = false) => invoke<boolean>("hide_panel", { onlyIfUnpinned }),
  showMainWindow: () => invoke<void>("show_main_window"),
  panelShortcutState: () => invoke<PanelShortcutState>("panel_shortcut_state"),
  checkPanelShortcut: (input: ShortcutKeyInput) => invoke<ShortcutCandidate>("check_panel_shortcut", { input }),
  setPanelShortcut: (shortcut: string | null) => invoke<PanelShortcutState>("set_panel_shortcut", { shortcut }),
  beginPanelShortcutRecording: () => invoke<PanelShortcutState>("begin_panel_shortcut_recording"),
  endPanelShortcutRecording: (recordingId: number | null) => invoke<PanelShortcutState>("end_panel_shortcut_recording", { recordingId }),
  libraryOverview: () => invoke<LibraryOverview>("library_overview"),
  listStickers: (view: LibraryView) => invoke<Sticker[]>("list_stickers", { view }),
  listStickersPage: (filter: StickerPageFilter, after: StickerCursor | null, limit: number) => invoke<StickerPage>("list_stickers_page", { filter, after, limit }),
  searchStickers: (query: string) => invoke<Sticker[]>("search_stickers", { query }),
  categories: () => invoke<CategorySummary[]>("categories"),
  sticker: (id: string) => invoke<Sticker | null>("sticker", { id }),
  deleteSticker: (id: string) => invoke<void>("delete_sticker", { id }),
  restoreSticker: (id: string) => invoke<void>("restore_sticker", { id }),
  deleteStickers: (ids: string[]) => invoke<string[]>("delete_stickers", { ids }),
  restoreStickers: (ids: string[]) => invoke<string[]>("restore_stickers", { ids }),
  purgeSticker: (id: string) => invoke<void>("purge_sticker", { id }),
  purgeDeletedStickers: (ids: string[]) => invoke<number>("purge_deleted_stickers", { ids }),
  createCategory: (name: string, color: string | null = null) => invoke<Category>("create_category", { name, color }),
  renameCategory: (id: string, name: string) => invoke<void>("rename_category", { id, name }),
  setCategoryColor: (id: string, color: string) => invoke<void>("set_category_color", { id, color }),
  deleteCategory: (id: string) => invoke<void>("delete_category", { id }),
  moveCategory: (id: string, before: string | null) => invoke<void>("move_category", { id, before }),
  setStickerCategory: (stickerId: string, categoryId: string | null) => invoke<void>("set_sticker_category", { stickerId, categoryId }),
  setStickerName: (id: string, name: string) => invoke<void>("set_sticker_name", { id, name }),
  setStickerCaption: (id: string, caption: string) => invoke<void>("set_sticker_caption", { id, caption }),
  importStickers: (paths: string[]) => invoke<ImportReport>("import_stickers", { paths }),
  copySticker: (id: string, fileOnly: boolean) => invoke<void>("copy_sticker", { id, fileOnly }),
  prepareStickerDrag: (id: string, scale: number) => invoke<PreparedDrag>("prepare_sticker_drag", { id, scale }),
  startStickerDrag: (path: string, iconPath: string) => invoke<boolean>("start_sticker_drag", { path, iconPath }),
  recordStickerUsage: (id: string) => invoke<void>("record_sticker_usage", { id }),
  toggleStickerFavorite: (id: string) => invoke<boolean>("toggle_sticker_favorite", { id }),
  setStickersFavorite: (ids: string[], favorite: boolean) => invoke<number>("set_stickers_favorite", { ids, favorite }),
  revealSticker: (id: string) => invoke<void>("reveal_sticker", { id }),
};

export interface Settings {
  ai: AiConfig;
  version: number;
  appearance: "system" | "light" | "dark";
  ballVisible: boolean;
  ballAutoHideSeconds: 3 | 10 | null;
  ballSize: number;
  ballPosition: { display: string; edge: "left" | "right"; y: number };
  autostartInitialized: boolean;
  sync: (({ backend: "folder"; folder: string } | NetworkTarget) & { libraryId: string; paused: boolean; pauseOnMetered: boolean }) | null;
  autoCheckUpdates: boolean;
  ignoredUpdate: string | null;
  stickerTileSize: number;
  panelShortcut: string | null;
}
export interface UpdateStatus {
  currentVersion: string;
  phase: "idle" | "checking" | "downloading" | "installing";
  downloaded: number;
  total: number | null;
  /** 最近一次成功检查的时间（毫秒） */
  lastChecked: number | null;
  available: { version: string; notes: string | null; date: number | null } | null;
  /** 可用版本被忽略过：提示条不显示，偏好设置照常显示 */
  ignored: boolean;
  error: string | null;
}
export interface SyncStatus {
  phase: "unconfigured" | "syncing" | "synced" | "paused" | "error";
  pauseReason: "manual" | "metered" | null;
  manualPaused: boolean;
  pauseOnMetered: boolean;
  devices: RemoteDevice[];
  deviceId: string;
  unseen: number;
  lastSyncAt: number | null;
  error: string | null;
  target: { backend: SyncBackend; name: string; address: string; shortAddress: string; credentialsSaved: boolean } | null;
  progress: { stage: "uploading" | "downloading"; completed: number; total: number | null } | null;
  deviceName: string;
  storageBytes: number;
  onlineDevices: number;
  waiting: number;
}
export type SyncBackend = "folder" | "webdav" | "r2" | "s3";
export type NetworkTarget =
  | { backend: "webdav"; url: string }
  | { backend: "r2"; accountId: string; bucket: string; path: string }
  | { backend: "s3"; endpoint: string; region: string; bucket: string; path: string };
export interface SyncCredentials { username: string; password: string; accessKeyId: string; secretAccessKey: string }
export interface SyncFolderInfo extends SyncTargetInfo { path: string }
export interface SyncTargetInfo {
  manifest: { format: number; id: string; createdAt: number } | null;
  devices: number;
  stickers: number;
}
export interface BallSnapshot {
  center: { x: number; y: number };
  edge: "left" | "right";
  size: number;
  dropSize: number;
  frameWidth: number;
  tipOffset: number;
  collapsed: boolean;
  hovered: boolean;
  pressed: boolean;
  dragging: boolean;
  panelVisible: boolean;
  dropLabel: string | null;
  message: string | null;
  tipAbove: boolean;
}

export type PanelShortcutStatus = "active" | "disabled" | "failed";
export interface PanelShortcutState {
  shortcut: string | null; label: string | null; accessibleLabel: string | null;
  defaultShortcut: string; defaultLabel: string; status: PanelShortcutStatus;
  error: string | null; recordingId: number | null; revision: number;
}
export interface ShortcutKeyInput { code: string; keyCode: number; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }
export interface ShortcutCandidate { shortcut: string | null; label: string; accessibleLabel: string; error: string | null }

export type ExportScope = { stickers: string[] } | { category: string } | "library";
export type ExportFormat = "folder" | "zip";
export interface ExportReport {
  exported: number; skipped: number; bytes: number; output: string | null; cancelled: boolean;
  failures: { stickerId: string; name: string; message: string }[]; exceedsImportLimits: boolean;
}
export interface ExportStatus {
  batch: number; running: boolean; progress: { processed: number; total: number }; report: ExportReport | null; error: string | null;
}
export interface LibraryLocation {
  path: string; defaultPath: string; isCustom: boolean; canMove: boolean; cannotMoveReason: string | null;
}
export interface MoveReport { path: string; previous: string; leftovers: string[] }
export interface MoveStatus {
  running: boolean; stage: "preparing" | "copying" | "switching" | "cleaning" | null;
  progress: { copied: number; total: number; bytes: number; totalBytes: number }; report: MoveReport | null; error: string | null;
  /** 本次移动中被拦下的退出次数。 */
  quitRequests: number;
}
