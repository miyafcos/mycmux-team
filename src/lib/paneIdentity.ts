/** Pure evidence-based identities; no IPC, randomness, or clock. */
export interface ProjectRegistration { section: string; label: string; path: string }
export interface IdentityWorkspace { id: string; name: string; nameSource?: "auto" }
export interface PaneEvidence {
  id: string; workspaceId: string; label?: string | null; labelSource?: string | null;
  cwd: string; agentKind?: string; parentTabId?: string;
  /** Evidence inherited immediately before a known middle parent closed. */
  promotedProject?: PaneProject;
  sessionTitle?: string | null; taskTitle?: string | null;
}
export type ProjectReason = "readable_label" | "folder_registry" | "folder_words" | "task_title" | "session_title" | "lineage" | "alias" | "workspace_name" | null;
export type SubjectReason = "user_label" | "readable_label" | "folder_child" | "task_title" | "session_title" | "folder_remainder" | "tool_label" | null;
export interface PaneProject { key: string; display: string; short: string }
interface Entry extends PaneProject { paths: string[]; tokens: string[]; identity: string[]; facets: string[]; localWorkspaceId?: string }
export interface PaneIdentity {
  project: PaneProject | null; projectReason: ProjectReason;
  subject: string | null; subjectReason: SubjectReason; displayName: string | null;
}
export interface PaneIdentityInput { registry: readonly ProjectRegistration[]; workspaces: readonly IdentityWorkspace[]; tabs: readonly PaneEvidence[]; allowLabelProjects?: boolean; grouping?: boolean; dashboard?: boolean }
export interface PaneIdentityResult { tabs: Map<string, PaneIdentity>; homes: Map<string, string>; homeScores: Map<string, number> }
const normPath = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const segments = (s: string) => s.replace(/\\/g, "/").split("/").filter(Boolean);
const stripNumber = (s: string) => s.replace(/^\d{1,3}_/, "");
export const normalizeIdentityText = (s: string) => s.normalize("NFKC").replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).toLowerCase();
export function clipIdentityName(text: string, limit = 20): string {
  const cleaned = text.replace(/\s*[（(][^)）]*[)）]?\s*$/, "").trim() || text;
  const chars = [...cleaned];
  return chars.length <= limit ? cleaned : chars.slice(0, limit - 1).join("") + "…";
}
export const isToolIdentifier = (tab: Pick<PaneEvidence, "label" | "labelSource">) =>
  tab.labelSource !== "user" && /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+$/.test(tab.label ?? "");
const meaningfulIdentityToken = (token: string) => !/^\d+$/.test(normalizeIdentityText(token));
const stop = new Set("make send gate fix review bokan dev test wt master main sol astra luna claude codex site hero the and".split(" "));
const UNNAMED_SEGMENTS = new Set(["資料", "標準版"]);
const kana = Object.fromEntries(
  ["アイウエオ", "カキクケコ", "サシスセソ", "タチツテト", "ナニヌネノ", "ハヒフヘホ",
    "マミムメモ", "ヤユヨ", "ラリルレロ", "ワヲン", "ガギグゲゴ", "ザジズゼゾ",
    "ダヂヅデド", "バビブベボ", "パピプペポ", "ヴ"].flatMap((row, i) =>
    [...row].map((c, j) => [c, [
      "a i u e o", "ka ki ku ke ko", "sa shi su se so", "ta chi tsu te to", "na ni nu ne no",
      "ha hi fu he ho", "ma mi mu me mo", "ya yu yo", "ra ri ru re ro", "wa o n",
      "ga gi gu ge go", "za ji zu ze zo", "da ji zu de do", "ba bi bu be bo", "pa pi pu pe po", "vu",
    ][i].split(" ")[j]])),
);
const small: Record<string, string> = { ャ: "ya", ュ: "yu", ョ: "yo", ァ: "a", ィ: "i", ゥ: "u", ェ: "e", ォ: "o" };
export function identityRomaji(token: string): string | null {
  const k = normalizeIdentityText(token);
  if (!k || !/^[ァ-ー]+$/.test(k)) return null;
  let out = "";
  [...k].forEach((c, i) => {
    if (c === "ー") return;
    if (c === "ッ") { out += (kana[k[i + 1]] ?? "").slice(0, 1); return; }
    if (small[c] && out) {
      if (out.endsWith("i")) out = out.slice(0, -1);
      out += /(?:sh|ch|j)$/.test(out) && small[c].startsWith("y") ? small[c].slice(1) : small[c];
      return;
    }
    out += kana[c] ?? "";
  });
  out = out.replace(/u/g, "");
  return out.length >= 5 ? out : null;
}
const cleanProjectLabel = (s: string) => s.trim().replace(/\s*[/／]\s*/gu, "/").replace(/\s+/gu, " ");

/** The spelling of a registered project on a named tab, independent of its heading. */
export function registeredTabProject(label: string) {
  const parts = label.split("/").map(s => stripNumber(s.trim())).filter(Boolean);
  const name = parts.filter(s => !UNNAMED_SEGMENTS.has(s)).slice(-2).join(" ");
  return { parts, name };
}

function registryEntries(registry: readonly ProjectRegistration[], dashboard = false): Entry[] {
  const merged = new Map<string, Entry>();
  // A dashboard heading must not depend on which spelling of a merged registration arrived first.
  const ordered = dashboard ? [...registry].sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0) : registry;
  for (const item of ordered) {
    const label = dashboard
      ? cleanProjectLabel(item.label.replace(/(?:\s*[（(][^()（）]*[)）])+\s*$/u, ""))
      : item.label.replace(/\s*\(.*?\)\s*$/, "").trim();
    // ponytail: 資料 names storage and 標準版 a default edition, neither a client nor a product;
    // they stay in the registry shape (facets, weights) but never name the 案件.
    const { parts, name } = registeredTabProject(label);
    if (!name) continue;
    const display = dashboard ? label : name;
    const key = dashboard ? JSON.stringify([item.section, normalizeIdentityText(label)]) : label;
    const mergeKey = dashboard ? key : display;
    const found = merged.get(mergeKey);
    if (found) { if (!found.paths.includes(normPath(item.path))) found.paths.push(normPath(item.path)); continue; }
    merged.set(mergeKey, { key, display, short: "", paths: [normPath(item.path)], tokens: parts, identity: [], facets: [] });
  }
  const entries = [...merged.values()];
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();
  for (const e of entries) {
    if (e.tokens.length < 2) continue;
    const parent = e.tokens.slice(0, -1).join("/");
    const leaf = e.tokens[e.tokens.length - 1];
    children.set(parent, new Set([...(children.get(parent) ?? []), leaf]));
    const key = normalizeIdentityText(leaf);
    parents.set(key, new Set([...(parents.get(key) ?? []), parent]));
  }
  for (const e of entries) {
    const leaf = e.tokens[e.tokens.length - 1];
    const facet = e.tokens.length > 1 && ((children.get(e.tokens.slice(0, -1).join("/"))?.size ?? 0) >= 2 || (parents.get(normalizeIdentityText(leaf))?.size ?? 0) >= 2);
    e.facets = facet ? [leaf] : [];
    e.identity = e.tokens.filter(t => !e.facets.includes(t) && t !== "資料");
    // The short prefix follows the display name: "つばさ模試/標準版" is shown as "つばさ模試",
    // so its prefix must not be "標準版".
    e.short = [...e.identity].reverse().find(t => !UNNAMED_SEGMENTS.has(t)) ?? e.display;
  }
  return entries;
}
export function displayNameForWorkspace(identity: PaneIdentity, workspaceId: string, homes: ReadonlyMap<string, string>): string | null {
  if (identity.subject === null) return null;
  if (identity.subjectReason === "user_label" || identity.subjectReason === "readable_label") return identity.subject;
  const p = identity.project;
  const homed = [...homes].filter(([, id]) => id === workspaceId).map(([key]) => key);
  return clipIdentityName(p && !(homed.length === 1 && homed[0] === p.key) ? p.short + " " + identity.subject : identity.subject);
}
function acceptableGroupingName(text: string, registered: boolean): boolean {
  const name = normalizeIdentityText(text.trim());
  if (/^(?:今日ノ作業|新シイワークスペース|ワークスペース|制作中|確認中|レビュー|チェック|資料作成|原稿作成|作業用|ターミナル|デフォルト|main|work|workspace|terminal|default|projects?|documents|desktop|users|downloads|review|build|test|claude|codex)(?:[ _-]*\d+)?$/u.test(name)) return false;
  return registered || (name.match(/[\p{L}]/gu)?.length ?? 0) >= (/[ぁ-ヿ一-龯]/u.test(name) ? 3 : 4);
}

export function distinctGroupingName(text: string): boolean {
  return acceptableGroupingName(text, false);
}

// Exact, deliberate labels can include short Japanese names such as 白樺.
function dashboardName(text: string, byName: ReadonlyMap<string, Entry | null>): string | null {
  const name = normalizeIdentityText(cleanProjectLabel(text));
  if (/^(?:担当|作業|起動用|資料|原稿|確認|校正|制作|検収|判断|母艦|開発|実装|案件|編集|指揮|名前ナシ)$/u.test(name)) return null;
  return acceptableGroupingName(name, !!byName.get(name)) || /^[ぁ-ヿ一-龯]{2}$/u.test(name) ? name : null;
}

function dashboardLabelProject(tab: PaneEvidence, byName: ReadonlyMap<string, Entry | null>): Entry | null {
  if (!tab.label || tab.labelSource !== "user") return null;
  const [prefix, detail] = tab.label.split(/[｜|]/u, 2);
  const display = cleanProjectLabel(prefix);
  const name = dashboardName(display, byName);
  if (!name) return null;
  // A registered name shared by different sections is ambiguous, not an unregistered label.
  if (byName.has(name)) return byName.get(name) ?? null;
  if (!detail?.trim()) return null;
  return { key: JSON.stringify(["label", tab.workspaceId, name]), localWorkspaceId: tab.workspaceId,
    display, short: display, paths: [], tokens: [display], identity: [display], facets: [] };
}

export function resolvePaneIdentities(input: PaneIdentityInput): PaneIdentityResult {
  const entries = registryEntries(input.registry, input.dashboard);
  const df = new Map<string, number>();
  for (const e of entries) for (const t of new Set(e.tokens.map(normalizeIdentityText))) df.set(t, (df.get(t) ?? 0) + 1);
  const weights = new Map([...df].map(([t, n]) => [t, Math.log((entries.length + 1) / (n + 0.5))]));
  const weight = (t: string) => weights.get(normalizeIdentityText(t)) ?? 0;
  const romaji = new Map(entries.flatMap(e => e.identity).map(t => [t, identityRomaji(t)]));
  const score = (text: string, e: Entry) => {
    const normalized = normalizeIdentityText(text);
    const ascii = text.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, " ").replace(/u/g, "");
    const ident = e.identity.reduce((n, t) => n + ((t.length >= 2 && meaningfulIdentityToken(t) && normalized.includes(normalizeIdentityText(t))) || (romaji.get(t) && ascii.includes(romaji.get(t)!)) ? weight(t) : 0), 0);
    return ident <= 0 ? 0 : ident + 0.5 * e.facets.reduce((n, t) => n + (meaningfulIdentityToken(t) && normalized.includes(normalizeIdentityText(t)) ? weight(t) : 0), 0);
  };
  // With only a handful of registrations even the complete project name
  // scores below the statistical threshold. Match a unique full name first,
  // without accepting a generic role or an ASCII fragment inside another word.
  const fullNames = input.grouping && !input.dashboard ? entries.flatMap(entry => {
    const name = normalizeIdentityText(entry.display);
    if (!distinctGroupingName(name)) return [];
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp((/^[a-z0-9]/.test(name) ? "(?:^|[^a-z0-9])" : "")
      + escaped + (/[a-z0-9]$/.test(name) ? "(?![a-z0-9])" : ""));
    return [{ entry, pattern }];
  }) : [];
  const best = (text: string) => {
    const normalized = normalizeIdentityText(text);
    const exact = fullNames.filter(({ pattern }) => pattern.test(normalized));
    if (exact.length) return exact.length === 1 ? exact[0].entry : null;
    const ranked = entries.map(e => ({ e, s: score(text, e) })).sort((a, b) => b.s - a.s);
    return ranked[0]?.s >= 2 && (!ranked[1] || Math.abs(ranked[0].s - ranked[1].s) >= 1e-9) ? ranked[0].e : null;
  };
  const homes = new Map<string, string>(); const homeScores = new Map<string, number>();
  const byName = new Map<string, Entry | null>();
  for (const e of entries) {
    if (input.dashboard) {
      const name = normalizeIdentityText(e.display);
      byName.set(name, byName.has(name) ? null : e);
      continue;
    }
    const ranked = input.workspaces.filter(w => w.nameSource !== "auto").map(w => {
      const name = normalizeIdentityText(w.name);
      const part = (tokens: string[]) => tokens.reduce((sum, t) => {
        if (!meaningfulIdentityToken(t)) return sum;
        const k = normalizeIdentityText(t);
        for (let n = k.length; n >= 2; n--) if (name.includes(k.slice(0, n))) return sum + weight(t) * n / k.length;
        return sum;
      }, 0);
      const ident = part(e.identity);
      return { id: w.id, s: ident > 0 ? ident + 0.5 * part(e.facets) : 0 };
    }).sort((a, b) => b.s - a.s);
    if (ranked[0]?.s >= 1.5 && (!ranked[1] || ranked[0].s > ranked[1].s)) {
      homes.set(e.key, ranked[0].id); homeScores.set(e.key, ranked[0].s);
    }
  }
  const resolved = new Map<string, { e: Entry | null; reason: ProjectReason; path?: string }>();
  const conflicts = new Set<string>();
  for (const tab of input.tabs) {
    const cwd = normPath(tab.cwd); let hit: Entry | null = null; let path = "";
    for (const e of entries) for (const p of e.paths) {
      if (!p || !(cwd === p || cwd.startsWith(p + "/"))) continue;
      if (input.dashboard && /^(?:[a-z]:|(?:[a-z]:)?\/(?:users|home)(?:\/[^/]+)?|\/root)$/u.test(p)) continue;
      if (p.length > path.length) { hit = e; path = p; conflicts.delete(tab.id); }
      else if (input.dashboard && p === path && hit !== e) conflicts.add(tab.id);
    }
    if (conflicts.has(tab.id)) { resolved.set(tab.id, { e: null, reason: null }); continue; }
    let reason: ProjectReason = hit ? "folder_registry" : null;
    if (!hit && input.dashboard) {
      hit = dashboardLabelProject(tab, byName);
      if (hit) reason = "readable_label";
      const retained = tab.promotedProject;
      if (!hit && retained) {
        hit = entries.find(e => e.key === retained.key) ?? null;
        const name = normalizeIdentityText(retained.display);
        if (!hit && retained.key === JSON.stringify(["label", tab.workspaceId, name])) {
          // The registry can arrive between the parent's exit and this render.
          hit = byName.has(name) ? byName.get(name) ?? null
            : { ...retained, localWorkspaceId: tab.workspaceId, paths: [], tokens: [retained.display], identity: [], facets: [] };
        }
        if (hit) reason = "lineage";
      }
    } else if (!hit) {
      const parts = segments(tab.cwd); const users = parts.findIndex(s => s.toLowerCase() === "users");
      const folderText = parts.filter((s, i) => !/^[a-z]:$/i.test(s) && s.toLowerCase() !== "users" && !(users >= 0 && i === users + 1)).join(" ");
      const readableLabel = input.allowLabelProjects && tab.labelSource !== "ai" && !isToolIdentifier(tab) ? tab.label : null;
      for (const [text, why] of [[folderText, "folder_words"], [tab.taskTitle, "task_title"], [tab.sessionTitle, "session_title"], [readableLabel, "readable_label"]] as const) {
        if (text && (hit = best(text))) { reason = why; break; }
      }
    }
    resolved.set(tab.id, { e: hit, reason, path: path || undefined });
  }
  // Cyclic edges cannot create evidence; updates use snapshots to avoid traversal-order decisions.
  const byId = new Map(input.tabs.map(t => [t.id, t]));
  const validParent = (tab: PaneEvidence) => {
    const visited = new Set([tab.id]); let id = tab.parentTabId;
    while (id && byId.has(id)) { if (visited.has(id)) return undefined; visited.add(id); id = byId.get(id)?.parentTabId; }
    return tab.parentTabId && byId.has(tab.parentTabId) ? tab.parentTabId : undefined;
  };
  const parents = new Map(input.tabs.map(t => [t.id, validParent(t)]));
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) if (parent) children.set(parent, [...(children.get(parent) ?? []), id]);
  for (let round = 0; round < input.tabs.length; round++) {
    const updates: Array<[string, Entry]> = [];
    for (const tab of input.tabs) {
      if (resolved.get(tab.id)!.e || conflicts.has(tab.id)) continue;
      const relative = (id: string) => {
        const e = resolved.get(id)?.e;
        return e?.localWorkspaceId !== undefined && e.localWorkspaceId !== tab.workspaceId ? null : e;
      };
      const parent = relative(parents.get(tab.id) ?? "");
      const childEntries = (children.get(tab.id) ?? []).map(relative);
      const known = childEntries.filter((e): e is Entry => !!e);
      const inherited = parent ?? (known.length > 0 && known.length === childEntries.length && new Set(known.map(e => e.key)).size === 1 ? known[0] : null);
      if (inherited) updates.push([tab.id, inherited]);
    }
    if (!updates.length) break;
    for (const [id, e] of updates) resolved.set(id, { e, reason: "lineage" });
  }
  if (input.dashboard) {
    const anchored: Array<[string, Entry]> = [];
    // A deliberately named workspace can anchor anonymous/launcher tabs, but
    // never guess into an automatic, ambiguous or mixed workspace.
    for (const workspace of input.workspaces) {
      if (workspace.nameSource === "auto") continue;
      const name = dashboardName(workspace.name, byName);
      if (!name) continue;
      const members = input.tabs.filter(t => t.workspaceId === workspace.id);
      // A shortened workspace name can confirm a resident registration,
      // never identify one across workspaces or override a full name.
      const resident = members.map(t => resolved.get(t.id)!.e).find(e => {
        if (!e) return false;
        if (e.localWorkspaceId !== undefined) {
          return e.localWorkspaceId === workspace.id && normalizeIdentityText(e.display) === name;
        }
        return !byName.has(name) && normalizeIdentityText(e.tokens[e.tokens.length - 1]) === name;
      });
      const project = byName.get(name) ?? resident;
      if (!project || members.some(t => {
        const other = resolved.get(t.id)!.e;
        return conflicts.has(t.id) || (other && other.key !== project.key);
      })) continue;
      for (const t of members) {
        if (resolved.get(t.id)!.e || (t.labelSource === "user" && t.label?.trim())) continue;
        resolved.set(t.id, { e: project, reason: "workspace_name" });
        anchored.push([t.id, project]);
      }
    }
    // A workspace name is weaker than direct evidence. Pass it down only
    // after every workspace has had a chance to identify its own residents.
    for (const [parent, project] of anchored) {
      for (const id of children.get(parent) ?? []) {
        if (resolved.get(id)?.e || conflicts.has(id)) continue;
        if (project.localWorkspaceId !== undefined && project.localWorkspaceId !== byId.get(id)?.workspaceId) continue;
        resolved.set(id, { e: project, reason: "lineage" });
        anchored.push([id, project]);
      }
    }
  } else {
    const aliasCounts = new Map<string, Map<string, number>>();
    for (const tab of input.tabs) {
      const e = resolved.get(tab.id)!.e;
      if (!e || !isToolIdentifier(tab)) continue;
      // Inherited siblings do not provide independent votes, but the token
      // still belongs to another case and can rule out an ambiguous alias.
      const vote = input.grouping && resolved.get(tab.id)?.reason === "lineage" ? 0 : 1;
      for (const token of new Set((tab.label ?? "").toLowerCase().split(/[-_]/))) {
        if (!/^[a-z]{4,}$/.test(token) || stop.has(token)) continue;
        if (input.grouping && /^(?:last|first|final|worker|parent|child|agent|check|audit|verify|build|release|task|draft|edit|proof|report|research|plan|setup|impl)$/.test(token)) continue;
        const counts = aliasCounts.get(token) ?? new Map<string, number>();
        counts.set(e.key, (counts.get(e.key) ?? 0) + vote); aliasCounts.set(token, counts);
      }
    }
    const aliases = new Map([...aliasCounts].flatMap(([t, counts]) => counts.size === 1 && [...counts.values()][0] >= 3 ? [[t, [...counts.keys()][0]]] : []));
    for (const tab of input.tabs) {
      if (resolved.get(tab.id)!.e) continue;
      const keys = [...new Set(normalizeIdentityText((tab.label ?? "") + " " + (tab.sessionTitle ?? "")).split(/[-_\s]/).flatMap(t => aliases.has(t) ? [aliases.get(t)!] : []))];
      if (keys.length === 1) resolved.set(tab.id, { e: entries.find(e => e.key === keys[0])!, reason: "alias" });
    }
    for (const tab of input.tabs) {
      if (resolved.get(tab.id)!.e) continue;
      const homed = entries.filter(e => homes.get(e.key) === tab.workspaceId);
      const text = normalizeIdentityText((tab.sessionTitle ?? "") + " " + (tab.taskTitle ?? ""));
      if (homed.length === 1 && homed[0].tokens.some(t => t.length >= 2 && meaningfulIdentityToken(t) && text.includes(normalizeIdentityText(t)))) resolved.set(tab.id, { e: homed[0], reason: "workspace_name" });
    }
  }
  const stripTokens = (text: string, e: Entry | null) => {
    let out = text;
    if (e) for (const token of [...e.tokens].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
    return out.replace(/\s+[—\-–]\s+/g, " ").trim()
      .replace(/^[のをとでに、・]+/, "").replace(/\s+/g, " ").trim();
  };
  type Candidate = { text: string; reason: SubjectReason };
  const candidates = new Map<string, Candidate[]>(); const firsts = new Map<string, Map<string, number>>();
  const group = (tab: PaneEvidence) => resolved.get(tab.id)!.e?.key ?? "ws:" + tab.workspaceId;
  for (const tab of input.tabs) {
    const { e, reason, path } = resolved.get(tab.id)!; const list: Candidate[] = [];
    const add = (text: string | null | undefined, why: SubjectReason) => { if (text) list.push({ text: clipIdentityName(text), reason: why }); };
    if (tab.label && tab.labelSource === "user") add(tab.label, "user_label");
    else if (tab.label && tab.labelSource !== "ai" && !isToolIdentifier(tab)) add(tab.label, "readable_label");
    else {
      let remainder: string | null = null; let deeper = false;
      if (e) {
        const parts = segments(tab.cwd); const hidden = parts.findIndex(s => s.startsWith("_") || s.startsWith("."));
        const cut = hidden < 0 ? parts.length : hidden; let rest: string[] = [];
        if (reason === "folder_registry" && path) { rest = parts.slice(segments(path).length, cut); deeper = true; }
        else {
          const idx = parts.findIndex(s => score(s, e) > 0);
          if (idx >= 0) {
            rest = parts.slice(idx + 1, cut); deeper = true;
            if (!rest.length) { rest = [stripTokens(parts[idx], e)]; deeper = false; }
          }
        }
        remainder = rest.flatMap(s => stripNumber(s).split(/[_\s]+/)).filter(w => w && !/^(?:\d{6}|\d{8}|\d{4}-\d{2}-\d{2})$/.test(w)).join(" ") || null;
      }
      if (deeper) add(remainder, "folder_child");
      if (tab.taskTitle) add(stripTokens(tab.taskTitle, e) || tab.taskTitle, "task_title");
      if (tab.sessionTitle) add(reason === "workspace_name" ? tab.sessionTitle : stripTokens(tab.sessionTitle, e) || tab.sessionTitle, "session_title");
      if (!deeper) add(remainder, "folder_remainder");
      if (isToolIdentifier(tab)) add(tab.label, "tool_label");
    }
    candidates.set(tab.id, list);
    if (list[0]) {
      const counts = firsts.get(group(tab)) ?? new Map<string, number>();
      counts.set(list[0].text, (counts.get(list[0].text) ?? 0) + 1); firsts.set(group(tab), counts);
    }
  }
  const tabs = new Map<string, PaneIdentity>();
  for (const tab of input.tabs) {
    const { e, reason } = resolved.get(tab.id)!; const list = candidates.get(tab.id)!; const first = list[0];
    const counts = firsts.get(group(tab));
    const chosen = first?.reason === "user_label" || first?.reason === "readable_label" ? first : list.find(c => (counts?.get(c.text) ?? 0) - Number(first?.text === c.text) === 0) ?? first;
    const identity: PaneIdentity = { project: e ? { key: e.key, display: e.display, short: e.short } : null, projectReason: reason,
      subject: chosen?.text ?? null, subjectReason: chosen?.reason ?? null, displayName: null };
    identity.displayName = displayNameForWorkspace(identity, tab.workspaceId, homes); tabs.set(tab.id, identity);
  }
  return { tabs, homes, homeScores };
}
