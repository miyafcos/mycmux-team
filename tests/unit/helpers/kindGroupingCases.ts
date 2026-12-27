// Made-up tab layouts from a seeded generator, and a short digest of an answer.
// The expected digests in kindGrouping.test.ts were computed from the reference
// function of the design over the same cases. The generator leaves out the few
// situations where the answer is meant to differ from the reference; those are
// hand-written tests.
import type { KindTab } from "../../../src/components/layout/kindGrouping";

const PROJECTS = ["ひかりスタ", "北斗学院", "サンプル企画", "タブアプリ", "社内サイト", "模試A", "", ""];
const ATTRIBUTES = ["編集・制作", "アプリ・開発", "整理・事務", "不明"];

export interface KindCase {
  tabs: KindTab[];
  capacity: number;
  manual: Record<string, string>;
}

export function kindCases(total: number): KindCase[] {
  let seed = 20261225;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 1;
    return (seed >>> 8) % n;
  };
  const cases: KindCase[] = [];
  while (cases.length < total) {
    const count = 1 + random(48), spaces = 1 + random(6), capacity = 1 + random(10);
    const named = random(3) === 0;
    const tabs: KindTab[] = [];
    const pins = new Map<string, number>();
    const talking = new Set<string>();
    const active = random(count);
    for (let i = 0; i < count; i++) {
      const kind = random(20);
      const type = kind === 0 ? "web" : kind < 4 ? "launcher" : "terminal";
      const heads = tabs.filter((tab) => tab.human && tab.type === "terminal");
      const parent = heads.length && random(4) === 0 ? heads[random(heads.length)].id : "";
      const workspace = `w${random(spaces)}`;
      let human = random(3) > 0 && !parent;
      if (type === "terminal" && !parent && !talking.has(workspace)) human = true;
      if (type === "terminal" && human) talking.add(workspace);
      const pinnedHere = pins.get(workspace) ?? 0;
      const pinned = type === "terminal" && random(12) === 0 && pinnedHere < capacity;
      if (pinned) pins.set(workspace, pinnedHere + 1);
      const selected = i === active && type === "terminal";
      let front = random(2) === 0;
      if (named && workspace === "w0" && type === "terminal") front = human || pinned || selected;
      tabs.push({
        id: `t${i}`, name: `仕事${i}`, project: PROJECTS[random(PROJECTS.length)], attribute: ATTRIBUTES[random(4)],
        human, workspace, column: random(8), front, type, parent, pinned, active: selected,
      });
    }
    if (!tabs.some((tab) => tab.type !== "launcher")) continue;
    const manual: Record<string, string> = named && tabs.some((tab) => tab.workspace === "w0" && tab.type !== "launcher")
      ? { w0: "手で付けた名前" } : {};
    // With nothing to put in front outside the named workspace, the reference fails.
    const outside = tabs.filter((tab) => tab.type !== "launcher" && tab.workspace !== "w0");
    if (manual.w0 && outside.length && !outside.some((tab) => tab.pinned || tab.active || (tab.type === "terminal" ? tab.human : tab.front))) continue;
    cases.push({ tabs, capacity, manual });
  }
  return cases;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${key}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** FNV-1a over a key-order independent form. */
export function digest(value: unknown): string {
  let hash = 0x811c9dc5;
  for (const char of canonical(value)) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}
