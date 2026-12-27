// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { projectTrialHistory } from "../../src/lib/trialHistory";
import { editTrialDraft, hasUnsavedTrialInput, loadTrialHistory, refreshTrialWindow, retainTrialWindow, useTrialConversationStore, useTrialEntry } from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, native, notice, projectionOf, ref } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const id = "history-auto";
const tab = { ...projectionOf("codex", id), activity: "stopped" as const };
const stopped = () => ({ tabId: id, activity: "stopped", draft: "kept", hasHistory: true });
const entry = () => useTrialConversationStore.getState().entries[id];
const saved = () => projectTrialHistory(entry()?.history?.pages ?? []).filter(row => row.turnId === "turn").map(row => row.text);
const previous = () => act(async () => { await loadTrialHistory(id, "previous"); });
const restart = () => act(async () => { await loadTrialHistory(id, "restart"); });

function page(text: string, start = "100", next = "300", subscriptionId = "archive", fixedEnd = "300", count = start === "0" ? 1 : 30) {
  const boundary = { fixedEnd, subscriptionId, liveAfter: "10" };
  const row = { type: "response_item", payload: {
    type: "message", role: "assistant", item_id: "answer-" + start, turn_id: "turn", content: text,
  } };
  const records = Array.from({ length: count }, (_, index) => {
    const offset = Number(start) + index;
    const filler = { type: row.type, payload: { ...row.payload, turn_id: "filler", item_id: "item-" + offset, content: "other-" + offset } };
    return { start: String(offset), end: String(offset + 1), row: index ? filler : row };
  });
  return { lease: "scan", pending: false, boundary, page: { boundary, start, next, records } };
}

function gate() {
  let resolve!: (value: ReturnType<typeof page>) => void;
  const pending = new Promise<ReturnType<typeof page>>(done => { resolve = done; });
  return { pending, resolve };
}

it("reloads the trial composer from its last acknowledged draft without resending it", async () => {
  const live = projectionOf("codex", id);
  const original = await mountConversation(live, tabId => acpStatus(tabId));
  vi.useFakeTimers();
  try {
    act(() => editTrialDraft(id, "保存できた文"));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const write = original.calls().find(([name, args]) =>
      name === "agent_wire_status" && args.request.action === "draft");
    expect(write?.[1].request).toMatchObject({ tab: id, draft: "保存できた文" });
    expect(hasUnsavedTrialInput()).toBe(false);
    // The next edit has not reached the app when this page stops.
    act(() => useTrialConversationStore.setState({ entries: {
      [id]: { ...entry(), draft: "保存できた文の続き", draftDirty: true },
    } }));
    expect(hasUnsavedTrialInput()).toBe(true);
    await cleanup();
    const restored = await mountConversation(live, tabId => acpStatus(tabId, { draft: String(write![1].request.draft) }));
    expect(restored.element.querySelector("textarea")?.value).toBe("保存できた文");
    expect(restored.calls().some(([name]) => name === "agent_wire_send")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("opens the stopped tail automatically, continues a pending read and renews a stale lease at the same older edge", async () => {
  const requests: unknown[][] = [];
  const tail = gate();
  await mountConversation(tab, stopped, { extra: req => {
    if (req.name !== "agent_wire_history") return;
    requests.push([req.tab, req.lease, req.position]);
    if (requests.length === 1) return { pending: true, lease: "index" };
    if (requests.length === 2) return tail.pending;
    if (req.lease === "scan") throw new Error("trial_history_lease_stale");
    if (req.position === undefined) return { ...page("latest"), lease: "new-scan" };
    return page("first", "0", "100");
  } });
  expect(entry()?.historyLoading).toBe(true);
  expect(entry()?.busy).toBeFalsy();
  expect(entry()?.draft).toBe("kept");
  await act(async () => {
    tail.resolve(page("latest"));
    await vi.waitFor(() => expect(saved()).toEqual(["latest"]));
  });
  await previous();
  expect(requests).toEqual([[id, undefined, undefined], [id, "index", undefined],
    [id, "scan", "100"], [id, undefined, undefined], [id, "new-scan", "100"]]);
  expect(saved()).toEqual(["first", "latest"]);
  await previous();
  expect(requests).toHaveLength(5);
});

it("automatically extends a short first page to count messages, even when there are also work records", async () => {
  const positions: unknown[] = [];
  await mountConversation(tab, stopped, { extra: req => {
    if (req.name !== "agent_wire_history") return;
    positions.push(req.position);
    return req.position === undefined ? page("tail", "100", "300", "archive", "300", 1) : page("older", "0", "100");
  } });
  expect(positions).toEqual([undefined, "100"]);
  expect(saved()).toEqual(["older", "tail"]);
});

it("keeps a good tail through changed boundaries and a failed refresh, then retries without a lease", async () => {
  let reads = 0;
  await mountConversation(tab, stopped, { extra: req => {
    if (req.name !== "agent_wire_history") return;
    if (++reads === 1) return page("kept");
    if (reads === 2) return page("wrong boundary", "0", "100", "other");
    if (reads === 3) throw new Error("trial_history_unavailable");
    return page("fresh", "0");
  } });
  await previous();
  expect(entry()?.historyError).toBeTruthy();
  expect(saved()).toEqual(["kept"]);
  await restart();
  expect(entry()?.historyError).toBeTruthy();
  expect(saved()).toEqual(["kept"]);
  await restart();
  expect(saved()).toEqual(["fresh"]);
  expect(entry()?.historyError).toBeFalsy();
  expect(entry()?.historyLoading).toBeFalsy();
});

it("rechecks a stopped archive after a lost connection even when a partial live row was visible", async () => {
  let disconnected = false;
  const tail = gate();
  const view = await mountConversation(tab, () => disconnected ? stopped() : acpStatus(id, {
    activity: "turning", activeTurnId: "turn",
    snapshotText: [{ itemId: "answer-100", turnId: "turn", sequence: "7", role: "assistant",
      text: "unfinished", completed: false, truncated: false },
      { itemId: "sent", turnId: "new-turn", sequence: "8", role: "user",
        text: "not saved yet", completed: true, truncated: false }],
  }), { extra: req => req.name === "agent_wire_history" ? tail.pending : undefined });
  expect(view.element.textContent).toContain("unfinished");
  disconnected = true;
  await view.send(notice(id, 11, { kind: "error", message: "trial_connection_unconfirmed", code: null, willRetry: false }));
  expect(entry()?.historyLoading).toBe(true);
  expect(view.element.textContent).toContain("unfinished");
  await act(async () => { tail.resolve(page("answer finished after disconnection")); });
  expect(view.element.textContent).toContain("answer finished after disconnection");
  expect(view.element.textContent).not.toContain("unfinished");
  expect(view.element.textContent).toContain("not saved yet");
  expect(entry()?.ownsLive).toBe(false);
});

it("retains the stopped rows while resuming and applies only the new subscription's overlap evidence", async () => {
  const next = gate();
  let live = false;
  const view = await mountConversation(tab, () => live ? acpStatus(id, {
    sequence: "11", snapshotText: [
      { itemId: "answer-100", turnId: "turn", sequence: "10", role: "assistant", text: "earlier", completed: true, truncated: false },
      { itemId: "another", turnId: "turn", sequence: "11", role: "assistant", text: "later", completed: true, truncated: false },
    ],
  }) : stopped(), { extra: req => req.name === "agent_wire_history" ? (live ? next.pending : page("earlier")) : undefined });
  expect(saved()).toEqual(["earlier"]);
  live = true;
  await act(async () => { await refreshTrialWindow(); });
  expect(saved()).toEqual(["earlier"]);
  expect(view.element.textContent?.split("earlier")).toHaveLength(2);
  expect(view.element.textContent?.split("later")).toHaveLength(2);
  await act(async () => { next.resolve(page("earlier", "100", "300", ref(id).subscriptionId)); });
  expect(entry()?.history?.boundary?.subscriptionId).toBe(ref(id).subscriptionId);
  expect(view.element.textContent?.split("earlier")).toHaveLength(2);
  expect(view.element.textContent?.split("later")).toHaveLength(2);
});

it("retires in-flight reads on account switch without replacing or blinking the old writer's visible rows", async () => {
  const stale = gate();
  let reads = 0;
  const view = await mountConversation(tab, stopped, { extra: req => {
    if (req.name === "agent_wire_history") return ++reads === 1 ? page("visible") : stale.pending;
  } });
  expect(saved()).toEqual(["visible"]);
  let pending!: Promise<void>;
  act(() => { pending = loadTrialHistory(id, "previous"); });
  await view.send({ accountChanged: { agent: "codex" } } as never);
  await act(async () => { stale.resolve(page("retired", "0", "100")); await pending; });
  expect(reads).toBe(2);
  expect(entry()?.history?.lease).toBeUndefined();
  expect(entry()?.historyLoading).toBeFalsy();
  expect(saved()).toEqual(["visible"]);
});

it("does not install a late result after a tab is reallocated", async () => {
  const old = gate();
  await mountConversation(tab, stopped, { extra: req => req.name === "agent_wire_history" ? old.pending : undefined });
  expect(entry()?.historyLoading).toBe(true);
  await act(async () => {
    useTrialConversationStore.setState({ tabs: [{ ...tab, allocation: "new-owner" }], entries: {} });
    old.resolve(page("former seat"));
  });
  expect(entry()).toBeUndefined();
});

it("offers another read for a missing or empty stopped recording and can recover", async () => {
  let reads = 0;
  await mountConversation(tab, stopped, { extra: req => {
    if (req.name !== "agent_wire_history") return;
    if (++reads === 1) throw new Error("trial_history_unavailable");
    if (reads === 2) {
      const blank = page("", "0");
      return { ...blank, page: { ...blank.page, records: [] } };
    }
    return page("back", "0");
  } });
  expect(entry()?.historyError).toBeTruthy();
  await restart();
  expect(entry()?.historyError).toBeTruthy();
  expect(reads).toBe(2);
  await restart();
  expect(saved()).toEqual(["back"]);
  expect(entry()?.historyError).toBeFalsy();
});

it("explains compressed Codex history without treating it as an empty conversation", async () => {
  const view = await mountConversation(tab, stopped, { extra: req => {
    if (req.name === "agent_wire_history") throw new Error("trial_history_compressed");
  } });
  expect(view.element.textContent).toContain(compressedResumeInstructions);
  expect(entry()?.historyLoading).toBeFalsy();
  expect(entry()?.draft).toBe("kept");
});

it.each(["claude", "gemini", "grok"] as const)("leaves %s stopped transcripts on their saved-row path", async agent => {
  const view = await mountConversation(projectionOf(agent, id), () => ({ ...stopped(), transcript: [agentSaid("saved")] }));
  expect(view.element.textContent).toContain("saved");
  expect(view.calls().some(([name]) => name === "agent_wire_history")).toBe(false);
});

it("loads the earlier part when an already resumed live conversation opens in another window", async () => {
  const view = await mountConversation(tab, () => ({ ...acpStatus(id, {
    sequence: "11", snapshotOmitted: false, snapshotText: [
      { itemId: "answer-100", turnId: "turn", sequence: "10", role: "assistant", text: "old end", completed: true, truncated: false },
      { itemId: "next", turnId: "turn", sequence: "11", role: "assistant", text: "new end", completed: true, truncated: false },
    ],
  }), resumed: true }), { extra: req => req.name === "agent_wire_history"
    ? page("old end", "100", "300", ref(id).subscriptionId) : undefined });
  expect(saved()).toEqual(["old end"]);
  expect(view.element.textContent?.split("old end")).toHaveLength(2);
  expect(view.element.textContent?.split("new end")).toHaveLength(2);
  expect(view.element.textContent).not.toContain("保存された履歴");
});

it.each(["new", "never started"] as const)("does not request a recording or offer a retry for a %s conversation", async kind => {
  const view = await mountConversation(tab, () => kind === "new"
    ? { ...acpStatus(id), resumed: false }
    : { ...stopped(), hasHistory: false });
  expect(view.calls().some(([name]) => name === "agent_wire_history")).toBe(false);
  expect(entry()?.historyError).toBeFalsy();
  expect(view.element.textContent).not.toMatch(/もう一度読む|会話の記録/);
});

it("replaces the missing portion notice once the current subscription has its history", async () => {
  const held = gate();
  const view = await mountConversation(tab, () => acpStatus(id, { snapshotOmitted: true }),
    { extra: req => req.name === "agent_wire_history" ? held.pending : undefined });
  expect(view.element.textContent).toContain("会話の一部");
  await act(async () => { held.resolve(page("saved answer", "0", "300", ref(id).subscriptionId)); });
  expect(view.element.textContent).toContain("saved answer");
  expect(view.element.textContent).not.toMatch(/会話の一部|保存された履歴/);
});

it("offers only the reason and one retry when an omitted recording fails to open", async () => {
  const view = await mountConversation(tab, () => acpStatus(id, { snapshotOmitted: true }),
    { extra: req => { if (req.name === "agent_wire_history") throw new Error("trial_history_unavailable"); } });
  expect(view.element.textContent).toContain("会話の記録が見つかりませんでした。");
  expect(view.element.textContent?.split("もう一度読む")).toHaveLength(2);
  expect(view.element.textContent).not.toMatch(/会話の一部|保存された履歴/);
});

it.each([false, true])("rereads every displayed page under the new large-file lease before prepending (changed=%s)", async changed => {
  const end = "73400320";
  const positions: unknown[] = [];
  let renewed = false;
  await mountConversation(tab, stopped, { extra: req => {
    if (req.name !== "agent_wire_history") return;
    positions.push(req.position);
    if (req.lease === "scan" && req.position === "100") {
      renewed = true;
      throw new Error("trial_history_lease_stale");
    }
    const data = req.position === undefined ? page("tail", "200", end, "archive", end)
      : req.position === "200" ? page(renewed && changed ? "replaced" : "middle", "100", "200", "archive", end)
      : page("first", "0", "100", "archive", end);
    const boundary = { ...data.boundary, anchorSha256: Array(32).fill(renewed ? 2 : 1) };
    return { lease: renewed ? "second" : "scan", pending: false, boundary, page: { ...data.page, boundary } };
  } });
  await previous();
  expect(saved()).toEqual(["middle", "tail"]);
  await previous();
  expect(positions).toEqual([undefined, "200", "100", undefined, "200", ...(changed ? [] : ["100"])]);
  if (changed) {
    expect(entry()?.historyChanged).toBe(true);
    expect(saved()).toEqual(["middle", "tail"]);
    expect(entry()?.history?.boundary.anchorSha256?.[0]).toBe(1);
  } else {
    expect(entry()?.historyError).toBeFalsy();
    expect(saved()).toEqual(["first", "middle", "tail"]);
    expect(entry()?.history?.boundary.anchorSha256?.[0]).toBe(2);
  }
});

const compressedFirstSentence = "この会話は Codex が圧縮して保存しています。";
const compressedResumeInstructions = compressedFirstSentence + "「会話を続ける」を押すと、前の会話が表示されます。";

const noResumeModes = ["legacy", "live", "trial_connection_unsaved", "trial_recovery_held_start"] as const;

async function compressedView(mode: "stopped" | (typeof noResumeModes)[number] = "stopped") {
  // The fake child restores the JSONL before returning from resume. No pre-open
  // archive matches or replayed messages are available to the conversation view.
  const draft = "再開してからの質問";
  const answer = "再開してからの返事";
  const old = Array.from({ length: 32 }, (_, i) => [i % 2 ? "assistant" : "user", "保存した文" + String(i).padStart(2, "0")]);
  let offset = 0;
  const records = old.map(([role, content], i) => {
    const row = { type: "response_item", payload: { type: "message", role, content, turn_id: "past-" + Math.floor(i / 2) } };
    const start = String(offset);
    offset += new TextEncoder().encode(JSON.stringify(row) + "\n").length;
    return { start, end: String(offset), row };
  });
  const edge = records[2]!.start;
  const boundary = { subscriptionId: ref(id).subscriptionId, fixedEnd: String(offset), liveAfter: "10" };
  let restored = false;
  let sent = false;
  let checking: Promise<void> | undefined;
  const view = await mountConversation(tab, async () => {
    if (checking) await checking;
    if (restored || mode === "live") return { ...acpStatus(id, { draft: sent ? "" : draft }), resumed: true };
    const reason = mode === "trial_connection_unsaved" || mode === "trial_recovery_held_start" ? mode : undefined;
    return { ...stopped(), draft, reason, ...(mode === "legacy" ? { legacyCodex: {} } : {}) };
  }, { extra: req => {
    if (req.name === "agent_wire_history") {
      if (!restored) throw new Error("trial_history_compressed");
      const page = req.position === undefined
        ? { start: edge, next: boundary.fixedEnd, records: records.slice(2), boundary }
        : { start: "0", next: edge, records: records.slice(0, 2), boundary };
      return { lease: "restored", pending: false, boundary, page };
    }
    if (req.name === "agent_wire_start") {
      restored = true;
      return { conversation: ref(id) };
    }
    if (req.name === "agent_wire_send") {
      sent = true;
      return { turnId: "next" };
    }
  } });
  const button = (text: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === text);
  const note = () => view.element.querySelector(".trial-conversation__history [role=alert]")?.textContent;
  const lines = () => Array.from(view.element.querySelectorAll("article[data-trial-role]"), node => [
    node.getAttribute("data-trial-role"), node.textContent?.slice(node.querySelector(".trial-role")?.textContent?.length ?? 0).trim(),
  ]);
  const calls = (name: string) => view.calls().filter(([command]) => command === name).map(([, args]) => args.request);
  return { view, draft, answer, old, edge, button, note, lines, calls, check: (wait: Promise<void>) => { checking = wait; } };
}

it("resumes compressed Codex history without sending, then shows the next exchange and reads further back", async () => {
  const { view, draft, answer, old, edge, button, note, lines, calls } = await compressedView();
  const reads = () => calls("agent_wire_history").map(req => [req.lease, req.position]);
  expect(note()).toBe(compressedResumeInstructions);
  expect(reads()).toEqual([[undefined, undefined]]);
  expect(lines()).toEqual([]);
  expect(calls("agent_wire_start")).toEqual([]);
  expect(button("会話を続ける")?.disabled).toBe(false);
  await act(async () => button("会話を続ける")!.click());
  expect(calls("agent_wire_start")).toMatchObject([{ existingTab: id }]);
  expect(calls("agent_wire_send")).toEqual([]);
  expect(calls("agent_wire_steer")).toEqual([]);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
  expect(reads()).toEqual([[undefined, undefined], [undefined, undefined]]);
  expect(view.element.textContent).not.toContain("圧縮");
  expect(lines()).toEqual(old.slice(2));
  expect(button("前の会話を読む")?.disabled).toBe(false);

  const submit = view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  expect(calls("agent_wire_send")).toMatchObject([{ send: { conversation: ref(id), text: draft } }]);
  await view.send(notice(id, 11, { kind: "turnStarted" }, "next"));
  await view.send(notice(id, 12, { kind: "messageCompleted", itemId: "question", role: "user", text: draft }, "next"));
  await view.send(notice(id, 13, { kind: "messageCompleted", itemId: "reply", role: "assistant", text: answer }, "next"));
  await view.send(notice(id, 14, { kind: "turnCompleted", status: "completed" }, "next"));
  const exchange = [["user", draft], ["assistant", answer]];
  expect(lines()).toEqual([...old.slice(2), ...exchange]);
  await act(async () => button("前の会話を読む")!.click());
  expect(reads()).toEqual([[undefined, undefined], [undefined, undefined], ["restored", edge]]);
  expect(lines()).toEqual([...old, ...exchange]);
  expect(button("前の会話を読む")).toBeUndefined();
  expect(view.element.textContent).not.toContain("圧縮");
  expect(calls("agent_wire_start")).toHaveLength(1);
  expect(calls("agent_wire_send")).toHaveLength(1);
});

it.each(noResumeModes)("does not suggest an absent resume button for a %s compressed conversation", async mode => {
  const { note, button, calls } = await compressedView(mode);
  expect(button("会話を続ける")).toBeUndefined();
  expect(note()).toBe(mode === "legacy" ? "この会話は Codex が圧縮して保存しているため、ここでは表示できません。" : compressedFirstSentence);
  expect(calls("agent_wire_start")).toEqual([]);
  expect(calls("agent_wire_send")).toEqual([]);
});

it.each(["account switch", "status check"])("offers resume again after the temporary %s ends without rereading the file", async reason => {
  const { view, button, note, check, calls } = await compressedView();
  expect(note()).toBe(compressedResumeInstructions);
  let release!: () => void;
  if (reason === "account switch") {
    await view.send({ accountDrafts: { action: "flush", operation: "compressed-switch" } } as never);
  } else {
    check(new Promise<void>(done => { release = done; }));
    await act(async () => { await refreshTrialWindow(); });
  }
  try {
    expect(button("会話を続ける")?.disabled ?? true).toBe(true);
    expect(note()).toBe(compressedFirstSentence);
  } finally {
    if (reason === "account switch") {
      await view.send({ accountDrafts: { action: "release", operation: "compressed-switch" } } as never);
    } else {
      await act(async () => release());
    }
  }
  expect(button("会話を続ける")?.disabled).toBe(false);
  expect(note()).toBe(compressedResumeInstructions);
  expect(calls("agent_wire_history")).toHaveLength(1);
  expect(calls("agent_wire_start")).toEqual([]);
});

it.each(["stopped", "resumed", "omitted", "visible", "new"] as const)(
  "keeps a dashboard read available after a pane move only for an empty existing conversation (%s)", async kind => {
    const stale = gate();
    const reads: unknown[][] = [];
    const subscription = ref(id).subscriptionId;
    const status = () => kind === "stopped" ? stopped() : {
      ...acpStatus(id, {
        snapshotOmitted: kind === "omitted",
        snapshotText: kind === "visible" ? [{ itemId: "present", turnId: "now", sequence: "9",
          role: "assistant", text: "already visible", completed: true, truncated: false }] : [],
      }),
      resumed: kind === "resumed" || kind === "visible",
    };
    const view = await mountConversation(tab, status, { placement: "dashboard", extra: req => {
      if (req.name !== "agent_wire_history") return;
      reads.push([req.lease, req.position]);
      if (reads.length === 1) return stale.pending;
      return req.position === undefined ? page("current tail", "100", "300", subscription)
        : page("first exchange", "0", "100", subscription);
    } });
    const button = (name: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === name);
    expect(button("前の会話を読む")).toBeUndefined();
    if (kind !== "new") expect(entry()?.historyLoading).toBe(true);

    // The dashboard stays mounted. Only the pane in the next placement changes.
    const { native } = await import("./agentWireC3aS6Fixtures");
    const moved = { ...tab, place: { ...tab.place, paneId: "other-pane" } };
    native.invoke.mockResolvedValueOnce({ generation: "boot", revision: "2", tabs: [moved] });
    await act(async () => { await refreshTrialWindow(); });
    expect(useTrialConversationStore.getState().tabs).toEqual([moved]);
    if (kind === "new") {
      // A newly allocated thread also has hasHistory=true, before anyone has sent a message.
      expect(reads).toEqual([]);
      expect(view.element.textContent).not.toMatch(/前の会話を読む|もう一度読む/);
      return;
    }
    expect(entry()?.historyLoading).toBe(true);
    await act(async () => { stale.resolve(page("former pane", "0", "300", subscription)); });
    expect(reads).toEqual([[undefined, undefined]]);
    expect(entry()?.historyLoading).toBeFalsy();
    expect(entry()?.historyError).toBeFalsy();
    expect(entry()?.history).toBeUndefined();
    expect(view.element.textContent).not.toContain("former pane");
    expect(button("もう一度読む")).toBeUndefined();
    if (kind === "visible") {
      expect(view.element.textContent).toContain("already visible");
      expect(button("前の会話を読む")).toBeUndefined();
      return;
    }

    expect(button("前の会話を読む")?.disabled).toBe(false);
    await act(async () => button("前の会話を読む")!.click());
    expect(reads).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(view.element.textContent).toContain("current tail");
    await act(async () => button("前の会話を読む")!.click());
    expect(reads.at(-1)).toEqual(["scan", "100"]);
    expect(saved()).toEqual(["first exchange", "current tail"]);
    expect(button("前の会話を読む")).toBeUndefined();
  },
);

it.each([true, false])("joins 40 exchanges at a 30-message tail only when its first record matches (%s)", async firstMatches => {
  const messages = Array.from({ length: 80 }, (_, i) => ({
    turnId: "turn-" + Math.floor(i / 2), itemId: "item-" + i, role: i % 2 ? "assistant" : "user",
    text: (i % 2 ? "返事" : "質問") + String(1 + Math.floor(i / 2)).padStart(2, "0"),
  }));
  const expected = messages.map(({ role, text }) => [role, text]);
  let offset = 0;
  const records = messages.map(({ turnId, itemId, role, text }, i) => {
    // The negative case has the very same words but no native match at the first visible record.
    const row = { type: "response_item", payload: { type: "message", role, content: text, turn_id: turnId,
      item_id: !firstMatches && i === 50 ? "another-item" : itemId } };
    const start = String(offset);
    offset += new TextEncoder().encode(JSON.stringify(row) + "\n").length;
    return { start, end: String(offset), row };
  });
  let disconnected = false;
  let starts = 0;
  let owner = ref(id);
  const view = await mountConversation(tab, () => disconnected ? stopped() : {
    ...acpStatus(id, { conversation: owner }), resumed: starts > 0,
  }, { extra: req => {
    if (req.name === "agent_wire_start") {
      starts++;
      disconnected = false;
      owner = { ...ref(id), generation: "child-" + starts, subscriptionId: ref(id).subscriptionId + "-" + starts };
      return { conversation: owner };
    }
    if (req.name !== "agent_wire_history") return;
    const subscriptionId = disconnected ? "stopped-reader" : owner.subscriptionId;
    const boundary = { subscriptionId, fixedEnd: String(offset), liveAfter: "0" };
    const end = req.position === undefined ? records.length : records.findIndex(row => row.start === req.position);
    if (end <= 0) throw new Error("unexpected history cursor");
    const part = records.slice(Math.max(0, end - 30), end);
    return { lease: "lease-" + subscriptionId, pending: false, boundary,
      page: { boundary, start: part[0]!.start, next: part[part.length - 1]!.end, records: part } };
  } });
  const rendered = () => Array.from(view.element.querySelectorAll("article[data-trial-role]"), node => [
    node.getAttribute("data-trial-role"), node.textContent?.slice(node.querySelector(".trial-role")?.textContent?.length ?? 0).trim(),
  ]);
  const recorded = () => projectTrialHistory(entry()?.history?.pages ?? []).map(({ role, text }) => [role, text]);
  const resume = async () => {
    const button = Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === "会話を続ける");
    expect(button?.disabled).toBe(false);
    await act(async () => button!.click());
    expect(entry()?.ownsLive).toBe(true);
    expect(entry()?.history?.boundary.subscriptionId).toBe(owner.subscriptionId);
  };

  // Deliver real notifications to the store in a single React update, without seeding its internal rows.
  act(() => messages.forEach(({ itemId, role, text, turnId }, i) => {
    view.callbacks[0]!({ payload: notice(id, 11 + i, { kind: "messageCompleted", itemId, role, text }, turnId) });
  }));
  expect(rendered()).toEqual(expected);
  disconnected = true;
  await view.send(notice(id, 91, { kind: "error", message: "trial_connection_unconfirmed", code: null, willRetry: false }));
  expect(entry()?.stopped).toBe(true);
  expect(recorded()).toEqual(expected.slice(50));
  if (!firstMatches) {
    expect(rendered()).toEqual(expected.slice(50));
    return;
  }
  expect.soft(rendered(), "disconnected").toEqual(expected);
  await resume();
  expect(recorded()).toEqual(expected.slice(50));
  expect.soft(rendered(), "resumed").toEqual(expected);

  disconnected = true;
  await view.send({ accountChanged: { agent: "codex" } } as never);
  expect(entry()?.accountNotice).toBe("changed");
  expect.soft(rendered(), "account switched").toEqual(expected);
  await resume();
  expect(starts).toBe(2);
  expect.soft(rendered(), "resumed after the switch").toEqual(expected);
  await previous();
  // The first previous page is entirely visible already. One click reaches the next page.
  expect(entry()?.history?.pages).toHaveLength(3);
  expect(recorded()).toEqual(expected);
  expect(rendered()).toEqual(expected);
});

it.each(["notice", "already omitted", "status", "while reading"] as const)(
  "rereads once when capped notifications leave a gap after a fixed history end (%s)", async mode => {
    const sub = ref(id).subscriptionId;
    const held = gate();
    let reads = 0;
    let refreshed = false;
    const rows = Array.from({ length: 514 }, (_, i) => ({
      itemId: "notice-" + i, turnId: "turn", sequence: String(11 + i),
      role: "assistant" as const, text: "response-" + i, completed: true, truncated: false,
    }));
    const first = page("before", "0", "100", sub, "100");
    const view = await mountConversation(tab, () => ({ ...acpStatus(id, {
      sequence: refreshed ? "524" : "10", snapshotOmitted: refreshed || mode === "already omitted",
      snapshotText: refreshed ? rows.slice(2) : [],
    }), resumed: true }), { extra: req => {
      if (req.name !== "agent_wire_history") return;
      if (++reads === 1) return mode === "while reading" ? held.pending : first;
      const boundary = { ...first.boundary, fixedEnd: "900", liveAfter: "524" };
      const records = rows.slice(0, 4).map((item, i) => ({
        start: String(100 + i * 200), end: String(300 + i * 200),
        row: { type: "response_item", payload: { type: "message", role: item.role, content: item.text,
          item_id: item.itemId, turn_id: item.turnId } },
      }));
      return { ...first, boundary, page: { ...first.page, boundary, next: "900", records: [...first.page.records, ...records] } };
    } });
    expect(reads).toBe(1);
    if (mode !== "while reading") expect(saved()).toEqual(["before"]);
    refreshed = true;
    if (mode === "status") await act(async () => refreshTrialWindow());
    else await act(async () => {
      for (const item of rows) view.callbacks[0]!({ payload: notice(id, Number(item.sequence), {
        kind: "messageCompleted", role: item.role, text: item.text, itemId: item.itemId,
      }, item.turnId) });
      if (mode === "while reading") held.resolve(first);
    });
    expect(entry()?.live?.omitted).toBe(true);
    expect(entry()?.live?.items[0]?.text).toBe("response-2");
    const text = Array.from(view.element.querySelectorAll('article[data-trial-role="assistant"]'),
      item => item.querySelector("h3")?.nextElementSibling?.textContent);
    expect.soft(text.slice(0, 5)).toEqual(["before", "response-0", "response-1", "response-2", "response-3"]);
    expect.soft(text).toHaveLength(515);
    await act(async () => refreshTrialWindow());
    expect(reads).toBe(2);
  });

it.each(["away", "first turn", "hidden", "moved", "account switch", "stale file"] as const)(
  "recovers a capped notification gap once when the conversation can be read (%s)", async mode => {
    const sub = ref(id).subscriptionId;
    const prior = page("before", "0", "100", sub, "100");
    const held = gate();
    const firstTurn = mode === "first turn";
    const interrupted = mode === "hidden" || mode === "moved" || mode === "account switch";
    const initialReads = firstTurn ? 0 : 1;
    const sendId = "gap-switch";
    let placement = tab;
    let sequence = 10;
    let reads = 0;
    let hear!: (event: { payload: unknown }) => void;
    const message = (index: number) => ({
      itemId: "notice-" + index, role: index ? "assistant" : "user", text: index ? "response-" + index : "missing prompt",
    });
    const records = Array.from({ length: 4 }, (_, i) => {
      const item = message(i);
      return { start: String(100 + i * 200), end: String(300 + i * 200),
        row: { type: "response_item", payload: { type: "message", role: item.role, content: item.text,
          item_id: item.itemId, turn_id: "turn" } } };
    });
    window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
    window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
    native.listen.mockImplementation((async (_name: string, fn: typeof hear) => { hear = fn; return () => {}; }) as never);
    native.invoke.mockImplementation((async (name: string, args: { request: { action?: string } }) => {
      if (args.request.action === "placement") return { generation: "boot", revision: "1", tabs: [placement] };
      if (args.request.action === "conversation") return { ...acpStatus(id, { sequence: String(sequence) }), resumed: !firstTurn };
      if (name !== "agent_wire_history") return null;
      if (++reads <= initialReads || mode === "stale file") return prior;
      if (interrupted && reads === initialReads + 1) return held.pending;
      const boundary = { ...prior.boundary, fixedEnd: "900", liveAfter: String(sequence) };
      return { ...prior, boundary, page: { ...prior.page, boundary, next: "900",
        records: firstTurn ? records : [...prior.page.records, ...records] } };
    }) as never);

    // Keep the window's listener while the column is hidden, without rendering hundreds of Markdown rows.
    function Watch({ visible }: { visible: boolean }) {
      useTrialEntry(id, visible);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const show = (visible: boolean) => act(async () => { root.render(<Watch visible={visible} />); });
    const refresh = () => act(async () => { await refreshTrialWindow(); });
    const switching = (action: "flush" | "release") => act(async () => {
      hear({ payload: { accountDrafts: { action, operation: sendId } } });
    });
    const send = (i: number) => hear({ payload: notice(id, ++sequence, { kind: "messageCompleted", ...message(i) }, "turn") });
    let release = () => {};
    try {
      await act(async () => { release = retainTrialWindow(); });
      await show(true);
      expect(reads).toBe(initialReads);
      if (mode === "away") await show(false);
      await act(async () => { for (let i = 0; i < 514; i++) send(i); });
      expect(entry()?.live?.items[0]?.text).toBe("response-2");
      expect(entry()?.live?.omitted).toBe(true);
      if (mode === "away") {
        expect(reads).toBe(initialReads);
        await show(true);
      } else if (interrupted) {
        expect(entry()?.historyLoading).toBe(true);
        if (mode === "hidden") await show(false);
        if (mode === "moved") {
          placement = { ...tab, place: { ...tab.place, paneId: "other-pane" } };
          await refresh();
        }
        if (mode === "account switch") await switching("flush");
        await act(async () => { held.resolve(page("retired answer", "0", "100", sub, "100")); });
        expect(saved()).not.toContain("retired answer");
        if (mode === "hidden") await show(true);
        if (mode === "account switch") await switching("release");
      }
      const expected = initialReads + (interrupted ? 2 : 1);
      expect(reads).toBe(expected);
      expect(entry()?.historyLoading).toBeFalsy();
      if (mode === "stale file") {
        expect(saved()).toEqual(["before"]);
        expect(entry()?.history?.boundary.liveAfter).toBe("10");
      } else expect(saved()).toContain("missing prompt");
      await refresh();
      await act(async () => { send(514); });
      await refresh();
      expect(reads).toBe(expected);
    } finally {
      if (useTrialConversationStore.getState().accountSwitch === sendId) await switching("release");
      await act(async () => root.unmount());
      release();
    }
  },
);
