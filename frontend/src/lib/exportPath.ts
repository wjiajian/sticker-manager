/** 拖放事件里的路径写法可能和导出时不同（比如 /var 与 /private/var），只比较 export-xxx/文件名 这两段。 */
export function sameExport(path: string, exported: string) {
  const tail = (value: string) => value.normalize("NFC").split(/[\\/]/).slice(-2).join("/");
  return tail(path) === tail(exported);
}

export interface DragSession {
  path: string;
  ended: boolean;
  owner: "internal" | "external";
}

export type DragDropRoute = DragSession["owner"] | "ignore";

/** 松手后仍在等副本的 drop。只有带路径的事件能切换归属，over 和 leave 跟随这一轮拖入。 */
export function routeDragDrop(
  session: DragSession | null,
  event: { type: "enter" | "drop"; paths: string[] } | { type: "over" | "leave" },
): DragDropRoute {
  if (!session) return "external";
  if (!session.ended) return "internal";
  if ("paths" in event) {
    session.owner = event.paths.some((path) => sameExport(path, session.path)) ? "internal" : "external";
  }
  // 系统已结束内部拖拽，不再根据排队的悬停事件滚动或高亮侧栏。
  if (session.owner === "internal" && (event.type === "enter" || event.type === "over")) return "ignore";
  return session.owner;
}
