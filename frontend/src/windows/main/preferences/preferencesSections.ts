// 纯数据与纯函数，不引入 React 或图标库，`pnpm --dir frontend test` 可以直接用 Node 跑单元测试。
export const SECTIONS = [
  { id: "appearance", label: "外观", items: [
    { id: "appearance-mode", label: "界面外观", keywords: ["主题 深色 浅色 暗色 夜间 跟随系统 dark light theme"] },
  ] },
  { id: "startup", label: "启动", items: [
    { id: "autostart", label: "开机时自动启动", keywords: ["登录 autostart login"] },
  ] },
  { id: "ball", label: "悬浮球", items: [
    { id: "ball-visible", label: "显示悬浮球", keywords: ["隐藏"] },
    { id: "ball-autohide", label: "静止后收到屏幕边缘", keywords: ["自动收起 贴边 3 秒 10 秒 不收起"] },
    { id: "ball-size", label: "悬浮球大小", keywords: ["尺寸 像素 px 恢复默认"] },
  ] },
  { id: "panel", label: "表情面板", items: [
    { id: "panel-shortcut", label: "呼出快捷键", keywords: ["热键 组合键 停用 恢复默认 shortcut hotkey"] },
  ] },
  { id: "sync", label: "同步", items: [
    { id: "sync", label: "存储后端", keywords: ["云 文件夹 iCloud Dropbox WebDAV R2 S3 Cloudflare 设备名 流量 暂停 密码 凭据 管理配置"] },
  ] },
  { id: "library", label: "仓库", items: [
    { id: "library-path", label: "仓库路径", keywords: ["位置 目录 文件夹 打开 访达 资源管理器 复制"] },
    { id: "library-move", label: "移动位置", keywords: ["迁移 恢复默认 磁盘 文件夹"] },
  ] },
  { id: "export", label: "导出", items: [
    { id: "export", label: "导出仓库", keywords: ["备份 zip 压缩包 图片 文件夹"] },
  ] },
  { id: "update", label: "更新", items: [
    { id: "update-check", label: "检查更新", keywords: ["版本 升级 下载"] },
    { id: "update-auto", label: "自动检查更新", keywords: ["自动更新"] },
  ] },
] as const;

export type SectionId = typeof SECTIONS[number]["id"];
export type ItemId = typeof SECTIONS[number]["items"][number]["id"];
export const DEFAULT_SECTION: SectionId = "appearance";
const normalize = (value: string) => value.normalize("NFKC").toLowerCase().trim();

export function matchPreferences(query: string) {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  const sections = new Set<SectionId>();
  const items = new Set<ItemId>();
  for (const section of SECTIONS) {
    for (const item of section.items) {
      const text = normalize([section.label, item.label, ...item.keywords].join(" "));
      if (words.every(word => text.includes(word))) {
        sections.add(section.id);
        items.add(item.id);
      }
    }
  }
  return { sections, items, empty: items.size === 0 };
}
export type PreferencesMatch = ReturnType<typeof matchPreferences>;

/**
 * 分页态只显示当前分类的全部设置；搜索态跨分类显示命中的分类和设置项，不改动当前分类，
 * 清空搜索后回到原来的页。只有空白的搜索词按分页态处理。
 */
export function createPreferencesView(activeSection: SectionId, query: string) {
  const search = normalize(query) !== "";
  const matched = matchPreferences(search ? query : "");
  return {
    mode: search ? "search" as const : "page" as const,
    activeSection,
    matched,
    isSectionVisible: (id: SectionId) => search ? matched.sections.has(id) : id === activeSection,
    isItemVisible: (item: ItemId) => !search || matched.items.has(item),
    /** 仅搜索态且没有任何命中时为 true。 */
    empty: search && matched.empty,
  };
}
export type PreferencesView = ReturnType<typeof createPreferencesView>;

/** 搜索态下按回车要聚焦的分区：第一个命中的分类；分页态是当前分类。 */
export function focusTarget(view: PreferencesView): SectionId | undefined {
  return view.mode === "page" ? view.activeSection : SECTIONS.find(section => view.matched.sections.has(section.id))?.id;
}
