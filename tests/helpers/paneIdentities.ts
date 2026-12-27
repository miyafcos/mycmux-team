import { resolvePaneIdentities, type PaneEvidence, type ProjectRegistration } from "../../src/lib/paneIdentity";

const registry: ProjectRegistration[] = [
  ["教材", "北斗学院/ひかりスタ/数学", "C:/projects/math"],
  ["教材", "北斗学院/ひかりスタ/理科", "C:/projects/science"],
  ["教材", "北斗学院/ひかりスタ/00_資料", "C:/projects/docs"],
  ["教材", "みなとゼミ/数学", "C:/projects/minato"],
  ["書籍", "青葉出版/AIパスポート", "C:/projects/passport"],
  ["開発", "toolx (master)", "C:/dev/tool"],
  ["別環境", "toolx (branch)", "D:/dev/tool"],
  ...Array.from({ length: 18 }, (_, i) => ["別枠", "架空事業" + i, "D:/other/" + i]),
].map(([section, label, path]) => ({ section, label, path }));
const workspaces = [{ id: "today", name: "今日" }, { id: "math", name: "数学ひか" }, { id: "tool", name: "toolx" }, { id: "minato", name: "数学みなと" }];
const tab = (id: string, extra: Partial<PaneEvidence> = {}): PaneEvidence => ({ id, workspaceId: "today", cwd: "", labelSource: "ai", ...extra });
const resolve = (tabs: PaneEvidence[], ws = workspaces) => resolvePaneIdentities({ registry, tabs, workspaces: ws });
export function hundredPanes() {
  return Array.from({ length: 100 }, (_, i) => tab("p" + i, { cwd: "C:/dev/tool/task_" + i, taskTitle: "toolx 検査 " + i }));
}

export { registry, resolve, tab, workspaces };
