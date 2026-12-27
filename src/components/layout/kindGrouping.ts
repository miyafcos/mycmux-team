/**
 * Arranging tabs by kind of work, a fixed number side by side. No AI call: the
 * same tabs always give the same plans. Kept free of imports so that the
 * workspace naming can use `workspaceName` without pulling the grouping stores in.
 */

const ATTRIBUTES = ["編集・制作", "アプリ・開発", "整理・事務", "不明"];
const GENERAL: Record<string, string> = { "編集・制作": "制作", "アプリ・開発": "開発", "整理・事務": "事務", 不明: "そのほか" };
const NEAR = [["編集・制作", "整理・事務"], ["整理・事務", "不明"], ["アプリ・開発", "不明"]];
/** Limit for a rearrangement plan. A displayed workspace can use its whole name. */
const NAME_MAX = 20;

export interface KindTab {
  id: string;
  name: string;
  /** Client, material or app the work belongs to; "" when unknown. */
  project: string;
  /** One of the four attributes; anything else counts as "不明". */
  attribute: string;
  /** The scan distinguishes conversations from ordinary terminals and pages. */
  conversation?: boolean;
  /** A person talks with this tab. */
  human: boolean;
  workspace: string;
  /** Number of the tab's pane inside its workspace, left to right and top to bottom. */
  column: number;
  /** The tab its pane shows now. */
  front: boolean;
  /** The tab the user has selected. */
  active?: boolean;
  /** Tab whose AI opened this one. */
  parent?: string;
  type: "terminal" | "web" | "browser" | "online" | "launcher";
  pinned?: boolean;
  /** A launch menu holding unsent input. */
  draft?: boolean;
}

export interface KindWorkspace {
  /** The existing workspace to reuse, or null for a new one. */
  from: string | null;
  name: string;
  front: string[];
  /** Front tab id to the tabs stacked behind it. */
  back: Record<string, string[]>;
  /** Left exactly as it is. */
  keep?: true;
}

export interface KindPlan {
  key: "kind" | "fewer" | "keep_named";
  workspaces: KindWorkspace[];
  /** Launch menus this plan closes. */
  close: string[];
}

export interface KindResult {
  front: number;
  minimum: number;
  plans: KindPlan[];
}

interface Unit { tabs: KindTab[]; attribute: string; fixed?: boolean }
interface Bin { home?: string; attribute: string; units: Unit[] }
interface Filled { home?: string; front: KindTab[] }
interface Spot { index: number; tab: KindTab }

const near = (a: string, b: string) => a === b ? 2 : NEAR.some((pair) => pair.includes(a) && pair.includes(b)) ? 1 : 0;
const attributeOf = (tab: { attribute: string }) => ATTRIBUTES.includes(tab.attribute) ? tab.attribute : "不明";
const keepsMenu = (tab: KindTab) => tab.type === "launcher" && (tab.draft || tab.pinned);
const cut = (name: string, max: number) => max === Infinity ? name : [...name].slice(0, max).join("").trim();

function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}
const byCount = (counts: Map<string, number>) => [...counts].sort((a, b) => b[1] - a[1]);

/**
 * Projects by number of tabs, two at most. One project holding 70% names the
 * workspace alone; scattered projects give the attribute, and scattered
 * attributes "そのほか".
 */
export function workspaceName(tabs: readonly Pick<KindTab, "name" | "project" | "attribute">[], max = NAME_MAX): string {
  if (tabs.length === 0) return GENERAL.不明;
  const [attribute, count] = byCount(countBy(tabs, attributeOf))[0];
  const general = GENERAL[count > tabs.length * 0.5 ? attribute : "不明"];
  const projects = byCount(countBy(tabs.filter((tab) => tab.project), (tab) => tab.project));
  const name = (() => {
    if (!projects.length) return tabs.length === 1 ? tabs[0].name : general;
    if (projects[0][1] >= tabs.length * 0.7) return projects[0][0];
    const two = projects.slice(0, 2);
    const covered = two.reduce((sum, [, n]) => sum + n, 0);
    const joined = two.map(([project]) => project).join("・");
    return covered >= tabs.length * 0.6 && [...joined].length <= 16 ? joined : general;
  })();
  return cut(name, max) || general;
}

export function availableWorkspaceName(base: string, taken: (name: string) => boolean, max = NAME_MAX): string {
  let name = base;
  for (let n = 2; taken(name); n++) {
    const suffix = " " + n;
    name = cut(base, max - suffix.length) + suffix;
  }
  return name;
}

/** Tabs that stay in front: those a person talks with, the selected and pinned ones, and visible pages. */
export function frontTabs(tabs: readonly KindTab[]): KindTab[] {
  const real = tabs.filter((tab) => tab.type !== "launcher");
  const front = real.filter((tab) => tab.pinned || tab.active || (tab.type === "terminal" ? tab.human : tab.front));
  // Never promote a hidden child just because its parent closed.
  return front.length ? front : real.filter((tab) => tab.front);
}

/** One unit per project; tabs without a project stand alone. Oversized projects are split, neighbours first. */
function unitsOf(front: readonly KindTab[], capacity: number): Unit[] {
  const groups = new Map<string, KindTab[]>();
  for (const tab of front) {
    const key = tab.project ? `p:${tab.project}` : `t:${tab.id}`;
    groups.set(key, [...(groups.get(key) ?? []), tab]);
  }
  const out: KindTab[][] = [];
  for (const tabs of groups.values()) {
    let rest = tabs;
    while (rest.length > capacity) {
      const home = countBy(rest, (tab) => tab.workspace);
      const ordered = rest.map((tab, index) => ({ tab, index }))
        .sort((a, b) => home.get(b.tab.workspace)! - home.get(a.tab.workspace)! || a.index - b.index)
        .map((row) => row.tab);
      const taken = new Set(ordered.slice(0, capacity));
      out.push(rest.filter((tab) => taken.has(tab)));
      rest = rest.filter((tab) => !taken.has(tab));
    }
    out.push(rest);
  }
  return out.map((tabs) => ({ tabs, attribute: byCount(countBy(tabs, attributeOf))[0][0] }));
}

const sizeOf = (units: readonly Unit[]) => units.reduce((sum, unit) => sum + unit.tabs.length, 0);
const tabsOf = (units: readonly Unit[]) => units.flatMap((unit) => unit.tabs);

/** How well a workspace hangs together: same project 4, same attribute 2, near attribute 1. */
function cohesion(units: readonly Unit[]): number {
  const tabs = tabsOf(units);
  let score = 0;
  for (let i = 0; i < tabs.length; i++) for (let j = i + 1; j < tabs.length; j++) {
    score += tabs[i].project && tabs[i].project === tabs[j].project ? 4 : near(attributeOf(tabs[i]), attributeOf(tabs[j]));
  }
  return score;
}

/** Move or swap one unit while that improves cohesion. The number of workspaces stays. */
function settle(bins: Bin[], capacity: number): Bin[] {
  for (let round = 0; round < 60; round++) {
    let best: { a: Bin; b: Bin; nextA: Unit[]; nextB: Unit[]; gain: number } | null = null;
    for (const a of bins) for (const b of bins) {
      if (a === b) continue;
      const before = cohesion(a.units) + cohesion(b.units);
      for (const unit of a.units) {
        if (unit.fixed) continue;
        for (const other of [null, ...b.units]) {
          if (other?.fixed) continue;
          const nextA = [...a.units.filter((u) => u !== unit), ...(other ? [other] : [])];
          const nextB = [...b.units.filter((u) => u !== other), unit];
          if (!nextA.length || sizeOf(nextA) > capacity || sizeOf(nextB) > capacity) continue;
          const gain: number = cohesion(nextA) + cohesion(nextB) - before;
          if (gain > 0 && (!best || gain > best.gain)) best = { a, b, nextA, nextB, gain };
        }
      }
    }
    if (!best) break;
    best.a.units = best.nextA;
    best.b.units = best.nextB;
  }
  return bins;
}

/** Fill workspaces with units of one attribute (any, when mixed), then merge near ones. */
function pack(front: readonly KindTab[], capacity: number, mixed: boolean): Bin[] {
  const pinned = front.filter((tab) => tab.pinned);
  const bins: Bin[] = [];
  // Pinned tabs stay in their workspace, even beyond the capacity.
  for (const workspace of new Set(pinned.map((tab) => tab.workspace))) {
    const tabs = pinned.filter((tab) => tab.workspace === workspace);
    const attribute = byCount(countBy(tabs, attributeOf))[0][0];
    bins.push({ home: workspace, attribute, units: [{ tabs, fixed: true, attribute }] });
  }
  const order = unitsOf(front.filter((tab) => !tab.pinned), capacity).sort((a, b) => b.tabs.length - a.tabs.length);
  for (const attribute of mixed ? [null] : ATTRIBUTES) {
    for (const unit of order.filter((row) => attribute === null || row.attribute === attribute)) {
      const fit = bins.filter((bin) => sizeOf(bin.units) + unit.tabs.length <= capacity && (attribute === null || bin.attribute === attribute))
        .sort((a, b) => sizeOf(b.units) - sizeOf(a.units))[0];
      if (fit) fit.units.push(unit);
      else bins.push({ attribute: attribute ?? unit.attribute, units: [unit] });
    }
  }
  const binAttribute = (bin: Bin) => byCount(countBy(tabsOf(bin.units), attributeOf))[0][0];
  for (;;) {
    let best: { i: number; j: number; score: number } | null = null;
    for (let i = 0; i < bins.length; i++) for (let j = i + 1; j < bins.length; j++) {
      const total = sizeOf(bins[i].units) + sizeOf(bins[j].units);
      if (total > capacity || (bins[i].home && bins[j].home)) continue;
      const score = near(binAttribute(bins[i]), binAttribute(bins[j])) * 100 + total;
      if (!best || score > best.score) best = { i, j, score };
    }
    if (!best) return settle(bins, capacity);
    bins[best.i].units.push(...bins[best.j].units);
    bins[best.i].home ??= bins[best.j].home;
    bins.splice(best.j, 1);
  }
}

/** Stack every other tab behind a front one. */
function placeBack(tabs: readonly KindTab[], filled: readonly Filled[]): Record<string, string[]>[] {
  const real = tabs.filter((tab) => tab.type !== "launcher");
  const byId = new Map(real.map((tab) => [tab.id, tab]));
  const home = new Map<string, Spot>();
  filled.forEach((bin, index) => bin.front.forEach((tab) => home.set(tab.id, { index, tab })));
  const spots = [...home.values()];
  const load = new Map<Spot, number>();
  const placed = new Map<string, Spot>();
  const lightest = (list: Spot[]) => list.sort((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0))[0] as Spot | undefined;

  const place = (tab: KindTab): Spot => {
    const done = placed.get(tab.id);
    if (done) return done;
    // The nearest ancestor in front, or else the topmost one.
    let ancestor = byId.get(tab.parent ?? "");
    let top = tab;
    const seen = new Set([tab.id]);
    while (ancestor && !home.has(ancestor.id) && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      top = ancestor;
      ancestor = byId.get(ancestor.parent ?? "");
    }
    const mate = spots.find((spot) => spot.tab.workspace === tab.workspace && spot.tab.column === tab.column
      && spot.tab.front && (tab.conversation === false || spot.tab.conversation !== false));
    const target = (ancestor && home.get(ancestor.id))
      // A child of a tab that goes behind follows it. (A parent loop has no top.)
      || (top !== tab && !ancestor ? place(top) : undefined)
      // Stay behind the conversation it sits behind now, unless that is another project.
      || (mate && (!tab.project || !mate.tab.project || tab.project === mate.tab.project) ? mate : undefined)
      || (tab.project ? lightest(spots.filter((spot) => spot.tab.project === tab.project)) : undefined)
      || lightest(spots.filter((spot) => spot.tab.workspace === tab.workspace))
      || lightest(spots.filter((spot) => attributeOf(spot.tab) === attributeOf(tab)))
      || spots[spots.length - 1];
    placed.set(tab.id, target);
    load.set(target, (load.get(target) ?? 0) + 1);
    return target;
  };

  const back = filled.map(() => new Map<string, string[]>());
  for (const tab of real) {
    if (home.has(tab.id)) continue;
    const target = place(tab);
    back[target.index].set(target.tab.id, [...(back[target.index].get(target.tab.id) ?? []), tab.id]);
  }
  return back.map((map) => Object.fromEntries(map));
}

/** A name the user gave follows its workspace only if every tab it shows now stays there. */
export function keepsGivenName(tabs: readonly KindTab[], workspace: string, members: ReadonlySet<string>): boolean {
  return tabs.every((tab) => tab.workspace !== workspace || !tab.front || tab.type === "launcher" || members.has(tab.id));
}

/** Order the tabs, pick which workspace each bin reuses, and name it. */
function build(
  tabs: readonly KindTab[],
  bins: readonly Bin[],
  manualNames: Readonly<Record<string, string>>,
  names: Readonly<Record<string, string>>,
  reserved: readonly string[] = [],
): KindWorkspace[] {
  const order = new Map(tabs.map((tab, index) => [tab.id, index]));
  const filled: Filled[] = bins.map((bin) => ({
    home: bin.home,
    // Pinned first, then the larger projects; inside one, the current left to right.
    front: [...bin.units]
      .sort((a, b) => Number(Boolean(b.fixed)) - Number(Boolean(a.fixed)) || b.tabs.length - a.tabs.length || order.get(a.tabs[0].id)! - order.get(b.tabs[0].id)!)
      .flatMap((unit) => [...unit.tabs].sort((a, b) => order.get(a.id)! - order.get(b.id)!)),
  }));
  // Reuse the workspace a bin overlaps most, each once; pinned tabs keep theirs.
  const claims = filled.flatMap((bin, index) => [...countBy(bin.front, (tab) => tab.workspace)]
    .map(([workspace, count]) => ({ index, workspace, count: bin.home === workspace ? Infinity : bin.home ? -1 : count })))
    .filter((claim) => claim.count > 0)
    .sort((a, b) => b.count - a.count || a.index - b.index);
  const from = new Map<number, string>();
  const used = new Set(reserved);
  for (const claim of claims) {
    if (!from.has(claim.index) && !used.has(claim.workspace)) {
      from.set(claim.index, claim.workspace);
      used.add(claim.workspace);
    }
  }
  const back = placeBack(tabs, filled);

  // Names of workspaces that stay behind as they are.
  const claimed = new Set(from.values());
  const taken = new Set(reserved.map((id) => manualNames[id]));
  for (const [id, name] of Object.entries({ ...manualNames, ...names })) {
    const stays = !tabs.some((tab) => tab.workspace === id)
      || tabs.some((tab) => tab.workspace === id && keepsMenu(tab));
    if (stays && !claimed.has(id)) taken.add(name);
  }
  const conversations = filled.map((bin) => bin.front.filter((tab) => tab.conversation !== false));
  const carried = filled.map((bin, index) => {
    const source = from.get(index);
    if (source === undefined) return undefined;
    if (manualNames[source] === undefined) return conversations[index].length ? undefined : names[source];
    const members = new Set([...bin.front.map((tab) => tab.id), ...Object.values(back[index]).flat()]);
    return keepsGivenName(tabs, source, members) ? manualNames[source] : undefined;
  });
  for (const name of carried) if (name !== undefined) taken.add(name);

  // Equal names are numbered in the order of the list: the reused workspaces, then the new ones.
  const listed = [...new Set(tabs.map((tab) => tab.workspace))];
  const rank = (index: number) => from.has(index) ? listed.indexOf(from.get(index)!) : listed.length;
  const titles: string[] = [];
  for (const index of [...filled.keys()].sort((a, b) => rank(a) - rank(b) || a - b)) {
    let name = carried[index];
    if (name === undefined) {
      name = availableWorkspaceName(workspaceName(conversations[index]), value => taken.has(value));
      taken.add(name);
    }
    titles[index] = name;
  }
  return filled.map((bin, index) => (
    { from: from.get(index) ?? null, name: titles[index], front: bin.front.map((tab) => tab.id), back: back[index] }
  ));
}

/**
 * One to three plans: by kind, fewer workspaces, and keeping the workspaces the
 * user named. `manualNames` are those names by workspace id; `names` adds the
 * other workspaces so that a new name does not collide with one that stays.
 */
export function planByCapacity(
  tabs: readonly KindTab[],
  capacity: number,
  manualNames: Readonly<Record<string, string>> = {},
  names: Readonly<Record<string, string>> = {},
): KindResult {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10) throw new Error("前に出す数は 1〜10");
  const front = frontTabs(tabs);
  if (!front.length) return { front: 0, minimum: 0, plans: [] };
  const closing = (list: readonly KindTab[]) => list
    .filter((tab) => tab.type === "launcher" && !tab.draft && !tab.pinned)
    .map((tab) => tab.id);
  const close = closing(tabs);
  const plans: KindPlan[] = [{ key: "kind", workspaces: build(tabs, pack(front, capacity, false), manualNames, names), close }];
  const fewer = build(tabs, pack(front, capacity, true), manualNames, names);
  // A menu can keep a workspace open even after all its conversations move.
  const retained = new Set(tabs.filter(keepsMenu).map((tab) => tab.workspace));
  const total = (spaces: KindWorkspace[]) => retained.size + spaces.filter(({ from }) => from === null || !retained.has(from)).length;
  if (total(fewer) < total(plans[0].workspaces)) plans.push({ key: "fewer", workspaces: fewer, close });

  const named = Object.keys(manualNames).filter((id) => tabs.some((tab) => tab.workspace === id));
  if (named.length) {
    const others = tabs.filter((tab) => !named.includes(tab.workspace));
    const outside = frontTabs(others);
    const rest = outside.length ? build(others, pack(outside, capacity, false), manualNames, names, named) : [];
    const restClose = outside.length || others.every((tab) => tab.type === "launcher") ? closing(others) : [];
    if (rest.length || restClose.length) {
      const kept = named.map((id): KindWorkspace => ({ from: id, name: manualNames[id], front: [], back: {}, keep: true }));
      plans.push({ key: "keep_named", workspaces: [...kept, ...rest], close: restClose });
    }
  }
  return { front: front.length, minimum: Math.ceil(front.length / capacity), plans };
}

/** The first number: panes about 80 half-width characters wide. `width` excludes the sidebar; `cell` is one character (both px). */
export const defaultCapacity = (width: number, cell: number) => Math.min(10, Math.max(1, Math.round(width / (cell * 80))));

/** Half-width characters that fit in one pane. */
export const charactersPerPane = (width: number, cell: number, columns: number) => Math.floor(width / columns / cell);

/** Columns, left to right. With two rows the top row is filled first. */
export function columnsOf<T>(front: readonly T[], rows: number): T[][] {
  const width = Math.ceil(front.length / rows);
  return Array.from({ length: width }, (_, column) => Array.from({ length: rows }, (_, row) => front[row * width + column])
    .filter((item) => item !== undefined));
}
