// The window with the role asks the AI for tab names: it looks at every window's
// tabs, counts the messages, follows the plan in autoNameAiSchedule.ts and keeps
// the answers, which each window then puts on its own tabs (tabNames.ts).
import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { stripAttributeParenthesis } from "../components/layout/attributeGrouping";
import { useLauncherDirsStore } from "../stores/launcherDirsStore";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { PaneTab } from "../types";
import { useAiSettingsStore } from "../stores/aiSettingsStore";
import { useSettingsStore } from "../stores/settingsStore";
import {
  buildNamePrompt, buildNameTask, formatTabName, judgeNames, parseNameAnswer, type NameTask, type Judged,
} from "./autoNameAi";
import {
  createSchedule, nextCall, onAnswer, onFail, onNotSent, onPress, onRedoAll, onStartup, onText, rekey, remove,
  namingPriority, reviewAt, RULES, turnOff, turnOn, wakeAt, type NameResult, type NamingPriority, type PressOutcome,
} from "./autoNameAiSchedule";
import {
  getAvailableMemoryMiB, getPtyMetadataSnapshot, getWindowFragments, tabNameMaterials,
  type StoredTabName, type TabNameChange, type TabNameMaterials, type TabNameRequest, type TabNameRow,
} from "./ipc";
import { preferredTabName } from "./autoNameOwnership";
import { paneRegistry } from "./paneEvidence";
import { resolvePaneIdentities } from "./paneIdentity";
import { storedLabel, useTabNameStore, type NamePress } from "./tabNameStore";
import {
  aiNamingOn, aiTabNamingOn, commandName, keepTabNames, loadKeptTabNames, namingKey, namingKind, namingObservation, tabNameIdentity,
  PRESS_EVENT, PRESS_RESULT_EVENT, REDO_EVENT, UNDO_REDO_EVENT, COMMAND_NAME_EVENT,
} from "./tabNames";
import { windowLabel } from "./windowContext";

const SCAN_SECONDS = 3, IDLE_SCAN_SECONDS = 60, TICK_MS = 1_000, PER_READ = 64;
// An offer waits up to a minute for a free slot. A press or a first message takes priority.
const BUSY_WAIT_MS = 2_000, BUSY_TRIES = 30, MIN_FREE_MIB = RULES.minFreeGb * 1_024;
export const MEMORY_WAIT = "空きメモリが少ないので待っています";
const FAILURES = { rules: "AI の答えが名前の決まりに合わなかった", unknown: "仕事の中身が分からなかった", failed: "AI を呼べなかった" };

/** A tab with an agent's conversation, in any window, running or not. */
export interface NamingTab {
  tabId: string; sessionId: string; workspaceId: string; kind: string; agentSessionId?: string; accountId?: string;
  cwd: string; label: string; labelSource?: PaneTab["labelSource"];
  displayName?: string;
  launchLabel?: string;
  ownerWindow: string;
  /** Its terminal runs, so messages can arrive. */
  live: boolean;
}

export interface NameRunnerDeps {
  /** Milliseconds. */
  now: () => number;
  startedAt?: number;
  on: () => boolean;
  tabs: () => Promise<NamingTab[]>;
  /** Projects fixed by the folder registration, by tab. */
  registered: (tabs: NamingTab[]) => Promise<{ byTab: Map<string, string> }>;
  names: () => Record<string, StoredTabName>;
  keep: (changes: Record<string, TabNameChange>) => Promise<void>;
  materials: (requests: TabNameRequest[], projects: string[], others: string[], countOnly: boolean) => Promise<TabNameMaterials>;
  /** Throws `{ code }` as the backend does. */
  ask: (prompt: string, priority: NamingPriority) => Promise<string>;
  freeMiB: () => Promise<number | null>;
  report: (tabId: string, press: NamePress | null) => void;
}

const materialLabel = (tab: NamingTab) => tab.launchLabel ?? (tab.labelSource === "user" ? "" : tab.label);

/** The projects in use, first used first, and the labels of the conversations. */
function inUse(tabs: ReadonlyMap<string, NamingTab>, names: Record<string, StoredTabName>, registered: ReadonlyMap<string, string>) {
  const projects = [...new Set([...tabs]
    .sort(([a], [b]) => (names[a]?.namedAt || Infinity) - (names[b]?.namedAt || Infinity))
    .map(([id, tab]) => registered.get(tab.tabId) || names[id]?.project || "")
    .filter(Boolean))];
  const others = [...tabs].flatMap(([id, tab]) => {
    const shown = preferredTabName(tab);
    const saved = tab.labelSource === "user" ? undefined : storedLabel(names[id]);
    return [...new Set([shown, saved])].flatMap(label => label ? [{ id, label }] : []);
  });
  return { projects, others };
}

interface Recovery {
  requestId: string;
  before?: StoredTabName;
  savedAt?: number;
  undone?: boolean;
}

export function createNameRunner(deps: NameRunnerDeps) {
  const s = createSchedule();
  const startedAt = deps.startedAt ?? deps.now();
  let tabs = new Map<string, NamingTab>();
  let keys = new Map<string, string>();
  const read = new Map<string, { at: number; usedAt: number; count: number; countedTo: number; textAt?: number; passedRun?: string }>();
  const redo = new Map<string, string>();
  const presses = new Map<string, { tabId: string; avoid: string }>();
  const recoveries = new Map<string, Recovery>();
  const starting = new Set<string>();
  let wasOn = false, scans = 0, scannedAt = -Infinity;
  let scanning: Promise<void> | undefined, calling: Promise<void> | undefined;
  let submittedAt: number | undefined;
  const seconds = () => deps.now() / 1000;
  const running = () => s.busy;
  const warn = () => console.warn("[mycmux] tab naming failed");

  const request = (key: string, tab: NamingTab, project?: string): TabNameRequest => {
    const kept = deps.names()[key];
    const counted = read.get(key) ?? kept;
    return {
      id: key, tabId: tab.tabId, sessionId: tab.sessionId, agentKind: tab.kind, agentSessionId: tab.agentSessionId,
      accountId: tab.accountId, cwd: tab.cwd, label: materialLabel(tab), title: "", passed: [],
      commandLabel: tab.labelSource === "ai" && tab.launchLabel && tab.label !== tab.launchLabel && !commandName(tab)
        ? tab.label : undefined,
      now: project === undefined ? "" : presses.get(key)?.avoid ?? kept?.name ?? "",
      project: project ?? "", redo: project === undefined ? "" : redo.get(key) ?? "",
      count: counted?.count ?? 0, countedTo: counted?.countedTo ?? 0,
      textAt: counted?.textAt ?? 0, passedRun: counted?.passedRun ?? "",
    };
  };
  const report = (key: string, press: NamePress | null) => {
    const pending = presses.get(key);
    if (pending) deps.report(pending.tabId, press);
    if (press?.state !== "waiting") presses.delete(key);
  };
  const settle = (outcomes: PressOutcome[], why?: string) => {
    for (const outcome of outcomes) {
      report(outcome.id, outcome.ok ? null : { state: "failed", reason: why ?? FAILURES[outcome.reason ?? "failed"] });
    }
  };
  const reviewMillis = (key: string) => {
    const plan = s.tabs.get(key);
    return plan ? Math.round(reviewAt(plan) * 1000) : 0;
  };
  async function clearReviews(ids: Iterable<string>) {
    const names = deps.names(), changes: Record<string, TabNameChange> = {};
    for (const id of ids) {
      if (!names[id]?.reviewAt || reviewMillis(id)) continue;
      changes[id] = { reviewAt: 0 };
      if (submittedAt !== undefined && s.busy?.asked.has(id)) changes[id].askedAt = submittedAt;
    }
    if (Object.keys(changes).length) await deps.keep(changes);
  }
  function drop() {
    for (const id of presses.keys()) report(id, null);
    turnOff(s);
    redo.clear();
    starting.clear();
    wasOn = false;
  }
  function stop() {
    // Hand off waiting reviews, but the dropped reply can no longer record a submitted one.
    if (submittedAt !== undefined && s.busy && !s.busy.dropped) void clearReviews(s.busy.ids).catch(warn);
    drop();
  }
  let offNames: Record<string, StoredTabName> | undefined;
  function off() {
    drop();
    const names = deps.names();
    if (offNames === names) return;
    offNames = names;
    void clearReviews(Object.keys(names)).catch(() => { offNames = undefined; warn(); });
  }
  function enabled() {
    if (!deps.on()) { off(); return false; }
    offNames = undefined;
    if (!wasOn) turnOn(s, seconds());
    wasOn = true;
    return true;
  }
  function cancel(id: string, named: boolean) {
    const busy = s.busy;
    if (busy?.asked.delete(id)) busy.ids = busy.ids.filter(key => key !== id);
    const plan = s.tabs.get(id);
    if (plan) Object.assign(plan, { named, due: null, pressed: false, manual: false, kept: null, redo: false, reasked: false });
    redo.delete(id);
    report(id, null);
  }

  function follow(list: NamingTab[], changes: Record<string, TabNameChange>) {
    const nextKeys = new Map<string, string>(), byKey = new Map<string, NamingTab>();
    for (const tab of list) {
      const key = namingKey(tab);
      nextKeys.set(tab.tabId, key);
      const held = byKey.get(key);
      if (!held || (held.labelSource === "user" && tab.labelSource !== "user")
        || (held.labelSource === tab.labelSource && !held.live && tab.live)) byKey.set(key, tab);
    }
    for (const [tabId, before] of keys) {
      const after = nextKeys.get(tabId);
      if (after === before || byKey.has(before)) continue;
      const old = tabs.get(before), next = after && byKey.get(after);
      if (after && old && next && !old.agentSessionId && next.agentSessionId
        && old.kind === next.kind && old.accountId === next.accountId) {
        const saved = deps.names()[after];
        if (saved) {
          // Pending reviews join the last-use sort in scan, even if several IDs arrive together.
          if (!saved.name || !saved.reviewAt) {
            onStartup(s, seconds(), [{ id: after, named: !!saved.name, count: saved.count,
              textAt: saved.textAt / 1000 || null, askedAt: saved.askedAt / 1000 || null }]);
          }
          if (deps.names()[before]?.reviewAt) changes[before] = { reviewAt: 0 };
          cancel(before, false);
          remove(s, before);
        } else {
          rekey(s, before, after);
          const pending = presses.get(before);
          if (pending) { presses.set(after, pending); presses.delete(before); }
          const recovery = recoveries.get(before);
          if (recovery) { recoveries.set(after, recovery); recoveries.delete(before); }
          const kept = deps.names()[before];
          if (kept?.name) {
            changes[after] = { ...kept, expectedNamedAt: 0 };
            changes[before] = { name: "", reviewAt: 0, expectedNamedAt: kept.namedAt };
          }
        }
      } else {
        report(before, { state: "failed", reason: "会話が見つかりません" });
        cancel(before, false);
        remove(s, before);
      }
      read.delete(before);
      redo.delete(before);
    }
    for (const [key, tab] of byKey) {
      // Returning to automatic naming can leave only a project and attribute.
      if (tabs.get(key)?.labelSource === "user" && tab.labelSource !== "user" && !deps.names()[key]?.name) {
        cancel(key, false);
        remove(s, key);
        read.delete(key);
      }
    }
    keys = nextKeys;
    tabs = byKey;
  }

  async function scan() {
    const list = await deps.tabs();
    if (!enabled()) return;
    const changes: Record<string, TabNameChange> = {};
    follow(list, changes);
    const now = seconds();
    const due = [...tabs].filter(([key, tab]) => {
      const last = read.get(key);
      return !last || now - last.at >= (tab.live ? SCAN_SECONDS : IDLE_SCAN_SECONDS);
    });
    const counted: TabNameRow[] = [];
    for (let from = 0; from < due.length; from += PER_READ) {
      const batch = due.slice(from, from + PER_READ).map(([key, tab]) => request(key, tab));
      counted.push(...(await deps.materials(batch, [], [], true)).rows);
    }
    const registry = due.length ? await deps.registered(due.map(([, tab]) => tab)) : undefined;
    if (!enabled()) return;
    const found: Array<Parameters<typeof onStartup>[2][number] & { usedAt: number }> = [];
    for (const row of counted) {
      const tab = tabs.get(row.id);
      if (!tab) continue;
      const kept = deps.names()[row.id];
      const usedAt = row.usedAt || row.textAt || kept?.textAt || 0;
      read.set(row.id, { at: now, usedAt, count: row.count, countedTo: row.countedTo,
        textAt: row.textAt || kept?.textAt, passedRun: row.passedRun });
      const project = registry?.byTab.get(tab.tabId);
      if (project && project !== kept?.project) changes[row.id] = { ...changes[row.id], project };
      let named = !!(kept?.name || changes[row.id]?.name || (tab.labelSource === "user" && kept?.attribute));
      const command = !named && commandName(tab);
      if (command) {
        changes[row.id] = { ...changes[row.id], name: command, number: 0, namedAt: deps.now(), reviewAt: 0, expectedNamedAt: kept?.namedAt ?? 0 };
        named = true;
      }
      const plan = s.tabs.get(row.id);
      if (plan) {
        if (named && !plan.named) cancel(row.id, true);
        continue;
      }
      const begins = !named && !kept?.count && (row.textAt ? row.textAt >= startedAt : scans > 0 && row.count <= 2);
      const textAt = kept?.textAt || (!begins && row.textAt);
      found.push({
        id: row.id, named, count: begins ? 0 : kept?.count || row.count,
        textAt: textAt ? textAt / 1000 : null, askedAt: kept?.askedAt ? kept.askedAt / 1000 : null, usedAt,
        // A tab a person named is still reviewed, for its project and attribute.
        reviewAt: !command && kept?.reviewAt ? kept.reviewAt / 1000 : 0,
      });
    }
    onStartup(s, now, found.sort((a, b) => b.usedAt - a.usedAt));
    for (const row of counted) {
      const planned = s.tabs.get(row.id);
      if (!planned) continue;
      const kept = deps.names()[row.id];
      const more = row.count > planned.count;
      const textAt = row.textAt || (more ? deps.now() : kept?.textAt);
      while (row.count > planned.count) onText(s, (textAt || deps.now()) / 1000, row.id);
      planned.count = row.count;
      if (textAt) planned.textAt = textAt / 1000;
      // Reply lines move the offset too, but do not warrant a disk write.
      if (row.count !== (kept?.count ?? 0) || (textAt && textAt !== kept?.textAt)
        || (row.passedRun && row.passedRun !== kept?.passedRun)) {
        changes[row.id] = { ...changes[row.id], count: row.count, countedTo: row.countedTo,
          ...(textAt ? { textAt } : {}), ...(row.passedRun ? { passedRun: row.passedRun } : {}) };
        // A batch still preparing to send may have to yield its slot.
        const review = reviewMillis(row.id);
        if (review || (!planned.manual && !s.busy?.asked.has(row.id))) changes[row.id].reviewAt = review;
      }
    }
    await deps.keep(changes);
    scans++;
  }

  function restore(changes: Record<string, TabNameChange>, key: string, recovery: Recovery) {
    const { before, savedAt } = recovery;
    if (savedAt === undefined) return;
    changes[key] = {
      name: before?.name ?? "", number: before?.number ?? 0, project: before?.project ?? "",
      attribute: before?.attribute ?? "", previous: before?.previous ?? "", namedAt: before?.namedAt ?? 0,
      askedAt: before?.askedAt ?? 0, reviewAt: 0, expectedNamedAt: savedAt,
    };
  }

  async function call() {
    if (s.busy || wakeAt(s) > seconds()) return;
    const free = await deps.freeMiB();
    if (!enabled()) return;
    const askedAt = deps.now();
    const next = nextCall(s, askedAt / 1000, { freeGb: free === null ? undefined : free / 1024 });
    if (!next) {
      if (free !== null && free / 1024 < s.rules.minFreeGb) {
        for (const [key, plan] of s.tabs) if (plan.pressed) report(key, { state: "waiting", reason: MEMORY_WAIT });
      }
      return;
    }
    const names = deps.names();
    const picked = next.ids.map(id => ({
      id, tab: tabs.get(id), pressed: s.tabs.get(id)!.manual, fresh: s.tabs.get(id)!.redo,
      prior: names[id]?.name ?? "", stamp: names[id]?.namedAt ?? 0, avoid: presses.get(id)?.avoid,
    }));
    const results = new Map<string, NameResult>();
    let saving = false;
    try {
      const registry = await deps.registered([...tabs.values()]);
      const { projects, others } = inUse(tabs, names, registry.byTab);
      const asked = picked.flatMap(({ id, tab }) => tab ? [request(id, tab, registry.byTab.get(tab.tabId) ?? "")] : []);
      const material = await deps.materials(asked, projects, others.map(other => other.label), false);
      // A press, a rename in another window or a switch can overtake any IPC read.
      function current() {
        const waiting = running();
        if (!enabled() || !waiting || waiting.dropped) return new Map<string, string>();
        const keys = new Map<string, string>();
        for (const [key, { key: id }] of waiting.asked) {
          const sent = picked.find(item => item.id === id);
          const latest = deps.names()[key];
          if (!sent || (latest?.namedAt ?? 0) !== sent.stamp || (latest?.name ?? "") !== sent.prior) {
            cancel(key, !!latest?.name);
          } else keys.set(id, key);
        }
        return keys;
      }
      const active = current();
      const tasks: NameTask[] = [];
      for (const { id, pressed, fresh } of picked) {
        if (!active.has(id)) continue;
        const row = material.rows.find(candidate => candidate.id === id);
        const task = row && buildNameTask(row, { pressed, fresh });
        if (task) tasks.push(task);
        else results.set(id, "unknown");
      }
      let judged = new Map<string, Judged>();
      if (tasks.length) {
        const prompt = buildNamePrompt(tasks, material.projects, material.others);
        const available = await deps.freeMiB();
        if (!enabled() || running()?.dropped) return onNotSent(s, seconds());
        if (available !== null && available < MIN_FREE_MIB) {
          onNotSent(s, seconds());
          for (const { id, pressed } of picked) if (pressed) report(id, { state: "waiting", reason: MEMORY_WAIT });
          return;
        }
        const stillActive = current();
        if (tasks.some(task => !stillActive.has(task.id))) return onNotSent(s, seconds(), 0);
        submittedAt = askedAt;
        const answers = parseNameAnswer(await deps.ask(prompt, namingPriority(next.ranks)), tasks);
        if (!answers) return settle(onFail(s, seconds()));
        judged = judgeNames(tasks, answers, {
          others, projects: material.projects, spellings: projects,
          registered: id => registry.byTab.get(picked.find(item => item.id === id)?.tab?.tabId ?? ""),
          avoid: id => picked.find(item => item.id === id)?.avoid,
          current: id => names[id]?.name ? names[id] : undefined,
          reasked: id => s.tabs.get(active.get(id) ?? id)?.reasked ?? false,
        });
      } else {
        // A press with no usable material cannot end a pause or count as an AI call.
        for (const key of active.values()) redo.delete(key);
        settle(onAnswer(s, seconds(), results, false));
        return clearReviews(active.values());
      }
      if (!enabled() || running()?.dropped) return onNotSent(s, seconds());
      const latest = await deps.tabs();
      const changes: Record<string, TabNameChange> = {};
      const saves = new Map<string, Recovery>();
      for (const [id, key] of current()) {
        const sent = picked.find(item => item.id === id)!;
        const live = latest.find(tab => tab.tabId === sent.tab?.tabId);
        const byHand = live?.labelSource === "user", sentByHand = sent.tab?.labelSource === "user";
        // Named by hand while the AI was answering: the project and attribute still count, unless a name was asked for.
        if (!live || namingKey(live) !== key || (byHand !== sentByHand && (sentByHand || sent.pressed))
          || (commandName(live) && (live.label !== sent.tab?.label || live.labelSource !== sent.tab?.labelSource))) {
          report(key, { state: "failed", reason: "タブの名前か会話が変わりました" });
          cancel(key, !!(live && (commandName(live) || live.labelSource === "user")));
          if (deps.names()[key]?.reviewAt) changes[key] = { askedAt, reviewAt: 0, expectedNamedAt: sent.stamp };
          continue;
        }
        const result = judged.get(id);
        if (result) results.set(id, result.result);
        if (result?.result === "bad") redo.set(key, result.redo);
        else redo.delete(key);
        // A later message may have scheduled another review while the AI was answering.
        const retryingPress = sent.pressed && result?.result === "bad" && !s.tabs.get(key)?.reasked;
        const review = reviewMillis(key) || (retryingPress ? names[id]?.reviewAt ?? 0 : 0);
        changes[key] = { askedAt, reviewAt: review, expectedNamedAt: sent.stamp };
        if (result?.result === "ok") {
          const { name, number, project, attribute } = result;
          // Manually labelled tabs still supply project and attribute for grouping.
          if (byHand) {
            Object.assign(changes[key], { project, attribute });
            continue;
          }
          Object.assign(changes[key], { name, number, project, attribute, namedAt: deps.now() });
          const recovery = recoveries.get(key);
          if (sent.fresh && recovery) saves.set(key, recovery);
        }
      }
      saving = true;
      submittedAt = undefined;
      if (Object.keys(changes).length) await deps.keep(changes);
      const undone: Record<string, TabNameChange> = {};
      for (const [key, recovery] of saves) {
        recovery.savedAt = changes[key].namedAt;
        if (recovery.undone) restore(undone, key, recovery);
      }
      if (Object.keys(undone).length) await deps.keep(undone);
      settle(onAnswer(s, seconds(), results));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // Re-select on the next tick so a new press can overtake a waiting background batch.
      if (!saving && code === "naming_busy") return onNotSent(s, seconds(), 0);
      settle(onFail(s, seconds()), saving ? "名前を保存できませんでした。もう一度押してください"
        : code === "model_unavailable" ? "モデルを選び直してください" : undefined);
    } finally {
      submittedAt = undefined;
    }
  }

  async function refresh(force = false) {
    if (force && scanning) await scanning;
    if (!scanning && (force || seconds() - scannedAt >= SCAN_SECONDS)) {
      scannedAt = seconds();
      scanning = scan().finally(() => { scanning = undefined; });
    }
    await scanning;
  }

  async function tick() {
    if (!enabled()) return;
    try { await refresh(); } catch { warn(); return; }
    if (scans > 0 && !calling && enabled()) calling = call().catch(warn).finally(() => { calling = undefined; });
    await calling;
  }

  return {
    tick, off, stop,
    command(key: string) {
      cancel(key, true);
      recoveries.delete(key);
    },
    async press(tabId: string, shown?: string) {
      if (!enabled()) return deps.report(tabId, null);
      try { await refresh(true); } catch {
        return deps.report(tabId, { state: "failed", reason: "タブを読み込めませんでした。もう一度押してください" });
      }
      if (!enabled()) return deps.report(tabId, null);
      const key = keys.get(tabId);
      const tab = key && tabs.get(key);
      if (!key || !tab || tab.labelSource === "user") {
        return deps.report(tabId, { state: "failed", reason: "付け直せるタブが見つかりません" });
      }
      const kept = deps.names()[key];
      const displayed = shown || tab.displayName;
      const avoid = displayed && displayed !== storedLabel(kept) ? displayed : kept?.name || displayed || tab.label;
      presses.set(key, { tabId, avoid });
      onPress(s, key);
      report(key, { state: "waiting", reason: "" });
      await tick();
    },
    async redoAll(tabIds?: string[], requestId?: string) {
      if (!enabled()) return;
      if (requestId) starting.add(requestId);
      try { await refresh(true); } catch {
        if (requestId) starting.delete(requestId);
        warn();
        return;
      }
      if ((requestId && !starting.delete(requestId)) || !enabled()) return;
      const wanted = tabIds ? new Set(tabIds) : undefined;
      const ids = [...tabs].filter(([, tab]) => tab.labelSource !== "user" && (!wanted || wanted.has(tab.tabId)))
        .map(([key]) => key).sort((a, b) => (read.get(b)?.usedAt ?? 0) - (read.get(a)?.usedAt ?? 0));
      for (const key of ids) {
        if (requestId) recoveries.set(key, { requestId, before: deps.names()[key] });
        cancel(key, !!deps.names()[key]?.name);
      }
      onRedoAll(s, seconds(), ids);
      await tick();
    },
    async undo(requestId: string) {
      starting.delete(requestId);
      const restores: Record<string, TabNameChange> = {};
      for (const [key, recovery] of recoveries) {
        if (recovery.requestId !== requestId) continue;
        recoveries.delete(key);
        recovery.undone = true;
        cancel(key, !!recovery.before?.name);
        const plan = s.tabs.get(key);
        if (plan) plan.askedAt = (recovery.before?.askedAt ?? 0) / 1000 || null;
        restore(restores, key, recovery);
      }
      if (Object.keys(restores).length) await deps.keep(restores);
    },
  };
}

/** Read only the fields that the owning window publishes. */
export async function listNamingTabs(): Promise<NamingTab[]> {
  const [fragments, running] = await Promise.all([getWindowFragments(), getPtyMetadataSnapshot()]);
  const own = useWorkspaceListStore.getState().workspaces;
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  const ownIds = new Set(own.map(workspace => workspace.id));
  const result: NamingTab[] = [];
  function add(workspaceId: string, tab: PaneTab, local: boolean, ownerWindow = windowLabel()) {
    if ((tab.type && tab.type !== "terminal") || tab.lifecycle) return;
    const known = local ? metadata[tab.sessionId] : undefined;
    const pty = running[tab.sessionId];
    const live = namingObservation(pty) ?? (local ? volatileMetadata[tab.sessionId] : undefined);
    const identity = tabNameIdentity(tab, known, live);
    if (!namingKind(identity.kind)) return;
    result.push({
      ...identity, ownerWindow, sessionId: tab.sessionId, workspaceId, live: !!pty,
      launchLabel: tab.launchLabel, cwd: known?.cwd ?? tab.cwd ?? "",
      label: tab.label ?? "", labelSource: tab.labelSource, displayName: tab.displayName,
    });
  }
  for (const ws of own) for (const pane of ws.panes) for (const tab of pane.tabs) {
    add(ws.id, { ...tab, launchEnv: tab.launchEnv ?? pane.launchEnv }, true);
  }
  for (const fragment of fragments) {
    if (fragment.window_label === windowLabel() && !fragment.pending) continue;
    for (const ws of fragment.workspaces) {
      if (ownIds.has(ws.id)) continue;
      for (const pane of ws.panes) for (const tab of pane.tabs ?? []) {
        if (!tab.tab_id || !tab.session_id) continue;
        add(ws.id, {
          id: tab.tab_id, sessionId: tab.session_id, agentId: tab.agent_id,
          type: tab.type ?? undefined, lifecycle: tab.lifecycle ?? undefined, lastProcess: tab.last_process ?? undefined,
          agentKind: tab.agent_kind ?? undefined, agentSessionId: tab.agent_session_id ?? undefined,
          claudeSessionId: tab.claude_session_id ?? undefined, agentAccountId: tab.agent_account_id ?? undefined,
          cwd: tab.cwd ?? undefined, label: tab.label ?? undefined, labelSource: tab.label_source ?? undefined,
          launchLabel: tab.launch_label ?? undefined, displayName: tab.display_name ?? undefined,
          launchEnv: tab.launch_env ?? pane.launch_env ?? undefined,
        }, false, fragment.window_label);
      }
    }
  }
  return result;
}

async function registeredProjects(tabs: NamingTab[]) {
  if (!useLauncherDirsStore.getState().view) await useLauncherDirsStore.getState().load();
  const registry = paneRegistry();
  const identities = resolvePaneIdentities({
    registry, workspaces: [], tabs: tabs.map(tab => ({
      id: tab.tabId, workspaceId: tab.workspaceId, cwd: tab.cwd, label: tab.label, labelSource: tab.labelSource,
    })),
  });
  const byTab = new Map<string, string>();
  for (const [tabId, identity] of identities.tabs) {
    if (identity.projectReason === "folder_registry" && identity.project) {
      byTab.set(tabId, stripAttributeParenthesis(identity.project.display));
    }
  }
  return { byTab };
}

const appDeps: NameRunnerDeps = {
  now: Date.now,
  startedAt: performance.timeOrigin,
  on: aiNamingOn,
  tabs: listNamingTabs,
  registered: registeredProjects,
  names: () => useTabNameStore.getState().names,
  keep: keepTabNames,
  materials: tabNameMaterials,
  ask: (prompt, namingPriority) => invoke<string>("run_tab_sweep_judge", {
    prompt, requestId: `tab-name-${crypto.randomUUID()}`, mode: "naming", namingPriority,
  }),
  freeMiB: getAvailableMemoryMiB,
  report: (tabId, press) => { void emit(PRESS_RESULT_EVENT, { tabId, press }); },
};

export interface NameIdeaTarget {
  /** Includes the CLI, account and conversation (or the provisional tab number). */
  key: string;
  sessionId: string;
  ownerWindow: string;
}

/** Suggestions use the naming service but never change the tab or its saved name. False: no tab here needs one. */
export async function suggestTabNames(
  tabIds: readonly string[], found: (tabId: string, label: string, target: NameIdeaTarget) => void,
  wanted: () => boolean = () => true, deps: NameRunnerDeps = appDeps, manual = false,
): Promise<boolean> {
  const open = () => wanted() && (manual ? useAiSettingsStore.getState().aiEnabled : aiTabNamingOn());
  if (!tabIds.length || !open()) return false;
  const all = await deps.tabs();
  if (!open()) return false;
  const names = deps.names();
  const eligible = (tab: NamingTab, key: string) => !tab.label.trim() && tab.labelSource !== "user"
    && !(aiNamingOn() && deps.names()[key]?.name);
  const picked = new Map<string, NamingTab>();
  for (const tab of all) {
    const key = namingKey(tab);
    if (tabIds.includes(tab.tabId) && eligible(tab, key)) picked.set(key, { ...tab });
  }
  if (!picked.size) return false;
  function current(key: string, latest: NamingTab[]) {
    const before = picked.get(key);
    const tab = latest.find(t => t.tabId === before?.tabId);
    return before && tab && before.sessionId === tab.sessionId && before.ownerWindow === tab.ownerWindow
      && namingKey(tab) === key && eligible(tab, key);
  }
  const registry = await deps.registered(all);
  const { projects, others } = inUse(new Map(all.map(tab => [namingKey(tab), tab])), names, registry.byTab);
  const taken = [...others];
  const entries = [...picked];
  for (let from = 0; from < entries.length && open(); from += RULES.perCall) {
    let requests = entries.slice(from, from + RULES.perCall).map(([key, tab]): TabNameRequest => ({
      id: key, tabId: tab.tabId, sessionId: tab.sessionId, agentKind: tab.kind, agentSessionId: tab.agentSessionId,
      accountId: tab.accountId, cwd: tab.cwd, label: materialLabel(tab), title: "", passed: [], now: "",
      project: registry.byTab.get(tab.tabId) ?? "", count: names[key]?.count ?? 0, countedTo: names[key]?.countedTo ?? 0,
      textAt: names[key]?.textAt ?? 0, passedRun: names[key]?.passedRun ?? "",
    }));
    for (let again = false; requests.length && open(); again = true) {
      // The previous answer is untrusted too. Only the material reader's masked rows reach the prompt.
      const material = await deps.materials(requests, projects, taken.map(other => other.label), false);
      let tasks = material.rows.flatMap(row => buildNameTask(row) ?? []);
      let reply: string | undefined;
      for (let tries = 0; tasks.length && open(); tries++) {
        const latest = await deps.tabs();
        tasks = tasks.filter(task => current(task.id, latest));
        if (!tasks.length || !open()) break;
        const prompt = buildNamePrompt(tasks, material.projects, material.others);
        const free = await deps.freeMiB();
        if (!open()) return true;
        if (free !== null && free < MIN_FREE_MIB) throw { code: "low_memory" };
        try {
          reply = await deps.ask(prompt, "suggestion");
          break;
        } catch (error) {
          if (!open()) return true;
          if ((error as { code?: string } | null)?.code !== "naming_busy" || tries >= BUSY_TRIES) throw error;
          await new Promise(resolve => setTimeout(resolve, BUSY_WAIT_MS));
        }
      }
      if (reply === undefined || !open()) break;
      const answers = parseNameAnswer(reply, tasks);
      if (!answers) throw { code: "parse_failed" };
      const latest = await deps.tabs();
      const judged = judgeNames(tasks.filter(task => current(task.id, latest)), answers, {
        others: taken, projects: material.projects, spellings: projects,
        registered: id => registry.byTab.get(picked.get(id)?.tabId ?? ""),
        current: () => undefined, reasked: () => again,
      });
      const retry: TabNameRequest[] = [];
      for (const request of requests) {
        if (!open()) return true;
        const key = request.id;
        const result = judged.get(key);
        if (result?.result === "ok") {
          const label = formatTabName(result.name, result.number, result.project);
          const { tabId, sessionId, ownerWindow } = picked.get(key)!;
          taken.push({ id: key, label });
          found(tabId, label, { key, sessionId, ownerWindow });
        } else if (result?.result === "bad" && !again) retry.push({ ...request, redo: result.redo });
      }
      requests = retry;
    }
  }
  return true;
}

/** For the window with the role only. Returns how to stop it. */
export function startNameRunner(deps: NameRunnerDeps = appDeps): () => void {
  const runner = createNameRunner(deps);
  let timer: number | undefined;
  let stopped = false;
  const whenReady = (work: () => Promise<void>, tabId?: string) => {
    void loadKeptTabNames().then(() => stopped ? undefined : work()).catch(() => {
      if (tabId) deps.report(tabId, { state: "failed", reason: "名前を読み込めませんでした。もう一度押してください" });
      console.warn("[mycmux] tab naming unavailable");
    });
  };
  const listening = [
    listen<{ tabId: string; shown?: string }>(PRESS_EVENT, ({ payload }) => {
      whenReady(() => runner.press(payload.tabId, payload.shown), payload.tabId);
    }),
    listen<{ tabIds?: string[]; requestId?: string }>(REDO_EVENT, ({ payload }) => {
      whenReady(() => runner.redoAll(payload.tabIds, payload.requestId));
    }),
    listen<{ requestId: string }>(UNDO_REDO_EVENT, ({ payload }) => { whenReady(() => runner.undo(payload.requestId)); }),
    listen<{ key: string }>(COMMAND_NAME_EVENT, ({ payload }) => { runner.command(payload.key); }),
  ];
  const switches = () => { if (!deps.on()) runner.off(); };
  const stops = [useAiSettingsStore.subscribe(switches), useSettingsStore.subscribe(switches)];
  // Without the kept names every conversation would be asked about again.
  const begin = () => void loadKeptTabNames().then(() => {
    if (!stopped) timer = window.setInterval(() => { void runner.tick(); }, TICK_MS);
  }, () => { if (!stopped) timer = window.setTimeout(begin, 30_000); });
  begin();
  return () => {
    stopped = true;
    runner.stop();
    for (const stop of stops) stop();
    window.clearTimeout(timer);
    window.clearInterval(timer);
    for (const listener of listening) void listener.then(stop => stop(), () => undefined);
  };
}
