import { sendResumeMessage } from "../components/layout/socketCommands";
import { useResumeStore, type ResumePanel } from "../stores/resumeStore";
import { useToastStore } from "../stores/toastStore";
import {
  dismissSeats, getAvailableMemoryMiB, getWindowFragments, isSessionAlive, onSessionStatusChanged,
  resumeAction, resumeSessions, type ResumeTarget, type WindowFragment, type WorkspaceConfig,
} from "./ipc";
import { isSeatRunning, readSeat } from "./seat";
import { getTabConfigLabel } from "./tabDisplayLabel";
import { resumeRows, type ResumeCandidate } from "./resumeSelection";

type Tab = Pick<ResumeCandidate, "workspace" | "title" | "delegatedByTabId" | "delegatedByAgentSessionId">
  & { visible: boolean; target: ResumeTarget };
type Delivery = Pick<ResumeCandidate, "result" | "reason" | "running">;

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(finish, ms);
  function finish() {
    clearTimeout(timer);
    signal?.removeEventListener("abort", finish);
    resolve();
  }
  if (signal?.aborted) finish();
  else signal?.addEventListener("abort", finish, { once: true });
});
const RUNNING = "もう動いています";

function tabs(configs: readonly WorkspaceConfig[], active?: string | null, prepare = false): Tab[] {
  const found: Tab[] = [];
  for (const workspace of configs) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs ?? []) {
        const kind = tab.agent_kind ?? (tab.claude_session_id ? "claude" : null);
        const id = tab.agent_session_id ?? tab.claude_session_id;
        if (!id || !kind || !tab.tab_id || (!prepare && !tab.session_id) || tab.lifecycle
          || (tab.type && tab.type !== "terminal")) continue;
        found.push({
          visible: workspace.id === active && pane.active_tab_id === tab.tab_id,
          workspace: workspace.name, title: getTabConfigLabel(tab),
          delegatedByTabId: tab.origin?.kind === "human" ? undefined : tab.delegated_by_tab_id ?? undefined,
          delegatedByAgentSessionId: tab.delegated_by_agent_session_id ?? undefined,
          target: { kind, sessionId: tab.session_id ?? tab.tab_id, tabId: tab.tab_id,
            agentSessionId: id, accountId: tab.agent_account_id ?? null },
        });
      }
    }
  }
  return found;
}

/** Capture the end of the saved record before the restored CLI can append anything. */
export async function prepareResumeSessions(configs: readonly WorkspaceConfig[]) {
  const targets = tabs(configs, null, true).map(tab => tab.target);
  if (targets.length) await resumeSessions(targets, true);
}

function warn() {
  useToastStore.getState().pushToast("途中の会話を確認できませんでした。タブを開いて確かめてください", "warning");
}

async function deliver(target: ResumeTarget, signal: AbortSignal): Promise<Delivery> {
  const id = target.agentSessionId;
  const { sentAt, reason } = await resumeAction({ op: "begin", id });
  if (reason === RUNNING) return { running: true };
  if (sentAt == null) return { result: "notDelivered", reason: reason ?? undefined };

  const sent = await sendResumeMessage(target, sentAt, signal);
  let result = sent.result;
  if (result !== "notDelivered") {
    // Writing to a terminal does not establish that the CLI received the request.
    result = "uncertain";
    const until = Date.now() + 30_000;
    do {
      const receipt = await resumeAction({ op: "verify", id, sentAt });
      if (receipt.duplicate) break;
      if (receipt.delivered) {
        result = "continued";
        break;
      }
      // Stop cannot retract Enter. Keep checking this attempt without sending again.
      await wait(1000);
    } while (Date.now() < until);
  }
  await resumeAction({ op: "finish", id, sentAt, result });
  return { result, reason: sent.reason, running: sent.reason === RUNNING };
}

/** Called once the layout choice and the restoration of all windows have settled. */
export async function openResumeSessions(main: WindowFragment) {
  const peers = await getWindowFragments();
  const all = tabs(main.workspaces, main.active_workspace_id);
  const owned = new Set(main.workspaces.map(workspace => workspace.id));
  for (const peer of peers) {
    if (peer.window_label === main.window_label && !peer.pending) continue;
    all.push(...tabs(peer.workspaces.filter(w => !owned.has(w.id)), peer.active_workspace_id));
  }
  if (!all.length) return;
  const byId = new Map<string, Tab>();
  for (const tab of all) {
    const id = tab.target.agentSessionId;
    if (!byId.has(id)) byId.set(id, tab);
  }
  const list = await resumeSessions(Array.from(byId.values(), tab => tab.target), false);
  let rows: ResumeCandidate[] = list.rows.flatMap(row => {
    const tab = byId.get(row.agentSessionId);
    if (!tab) return [];
    const { title, workspace, delegatedByTabId, delegatedByAgentSessionId } = tab;
    return [{ ...row, title, workspace, delegatedByTabId, delegatedByAgentSessionId, tabId: tab.target.tabId }];
  });
  // A reload may leave only finished conversations that the user explicitly queued.
  if (!resumeRows(rows).some(row => row.result === "uncertain"
    || (row.selectable && list.pending.includes(row.agentSessionId))
    || (row.state !== "finished" && row.state !== "missing"))) return;
  let progress: ResumePanel["progress"];
  let sending: AbortController | undefined;
  let closed = false;
  let current: string | undefined;

  function selectable(id: string) {
    return rows.some(row => row.agentSessionId === id && !row.dismissed && !row.running && row.state !== "missing"
      && (!row.result || row.result === "notDelivered"));
  }

  function update(id: string, change: Delivery) {
    rows = rows.map(row => row.agentSessionId === id ? { ...row, ...change } : row);
  }

  function pause(ids: string[], kind: "memory" | "paused") {
    const remainingIds = ids.filter(selectable);
    progress = !remainingIds.length ? undefined : kind === "memory"
      ? { kind, remainingIds, onContinueOne: id => {
          if (id === remainingIds[0]) void send(remainingIds, true);
        } }
      : { kind, remainingIds, onResume: () => void send(remainingIds, false) };
  }

  function publish() {
    if (closed) return;
    useResumeStore.setState({ panel: {
      rows, progress, restorePending: false,
      onContinue(ids) {
        if (progress) return;
        const selected = rows.filter(r => ids.includes(r.agentSessionId) && selectable(r.agentSessionId));
        const visible = (r: ResumeCandidate) => Number(byId.get(r.agentSessionId)?.visible);
        selected.sort((a, b) => visible(b) - visible(a) || (b.at ?? 0) - (a.at ?? 0));
        void send(selected.map(r => r.agentSessionId), false);
      },
      onDismiss(id) {
        void dismissSeats([id]).then(() => {
          rows = rows.map(row => row.agentSessionId === id ? { ...row, dismissed: true } : row);
          publish();
        }).catch(warn);
      },
      onClose() {
        closed = true;
        void listener.then(unlisten => unlisten()).catch(() => {});
        void resumeAction({ op: "close" }).catch(warn);
      },
    } });
  }

  function stop() {
    sending?.abort();
    if (current && progress?.kind === "sending") {
      progress = { ...progress, stopping: true };
      publish();
    }
    return current;
  }

  async function send(ids: string[], one: boolean) {
    if (closed || sending || !ids.length) return;
    sending = new AbortController();
    const { signal } = sending;
    const stopped = () => closed || signal.aborted;
    const left = ids.filter(selectable);
    try {
      while (!stopped() && left.length) {
        progress = { kind: "sending", remainingIds: [...left], onStop: stop };
        publish();
        await resumeAction({ op: "pending", ids: [...left] });
        const id = left[0];
        const target = byId.get(id)!.target;
        const alive = await isSessionAlive(target.sessionId).catch(() => false);
        const free = alive || one ? null : await getAvailableMemoryMiB().catch(() => null);
        if (stopped()) break;
        if (!selectable(id)) {
          left.shift();
          continue;
        }
        if (free !== null && free < 2048) {
          pause(left, "memory");
          return;
        }
        current = id;
        const delivery = await deliver(target, signal).catch(() => ({ result: "uncertain" } as const));
        update(id, delivery);
        current = undefined;
        left.shift();
        if (stopped()) break;
        if (one) {
          await resumeAction({ op: "pending", ids: [...left] });
          pause(left, "memory");
          return;
        }
        if (left.length && delivery.result !== "notDelivered") {
          progress = { kind: "sending", remainingIds: [...left], onStop: stop };
          publish();
          await wait(!alive && free === null ? 15_000 : 5000, signal);
        }
      }
      progress = undefined;
      await resumeAction({ op: "pending", ids: [] });
    } catch {
      progress = undefined;
      warn();
    } finally {
      sending = undefined;
      publish();
    }
  }

  const listener = onSessionStatusChanged(({ session_id, status }) => {
    const seat = readSeat(status.seat);
    if (closed || !seat) return;
    const tab = all.find(t => t.target.sessionId === session_id);
    if (!tab) return;
    const id = tab.target.agentSessionId;
    if (current === id || !selectable(id)) return;
    if (seat.done_marked) rows = rows.filter(row => row.agentSessionId !== id);
    else if (seat.kind === "cut" && tab.target.kind === "grok") {
      rows = rows.map(row => row.agentSessionId === id && row.state === "unknown"
        ? { ...row, state: "midway" } : row);
    } else if (isSeatRunning(seat)) {
      if (rows.some(row => row.agentSessionId === id && row.state === "limit")) {
        void resumeAction({ op: "probe", id }).then(async ({ reason }) => {
          if (!reason) {
            // The status notification can arrive just before the CLI flushes its log.
            await wait(1000);
            if (closed || current === id || !selectable(id)) return;
            reason = (await resumeAction({ op: "probe", id })).reason;
          }
          if (reason !== RUNNING || closed || current === id || !selectable(id)) return;
          update(id, { running: true });
          if (progress && progress.kind !== "sending") pause([...progress.remainingIds], progress.kind);
          publish();
        }).catch(() => {});
        return;
      }
      update(id, { running: true });
    } else return;
    if (progress && progress.kind !== "sending") pause([...progress.remainingIds], progress.kind);
    publish();
  });
  void listener.catch(() => {});
  pause(list.pending, "paused");
  publish();
}
