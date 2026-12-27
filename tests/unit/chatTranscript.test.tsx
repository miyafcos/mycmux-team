// @vitest-environment jsdom

import { act, StrictMode, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useComposerStore } from "../../src/stores/composerStore";
import { ChatTranscript } from "../../src/components/dashboard/ChatTranscript";
import { ConversationTail } from "../../src/components/dashboard/ConversationTail";
import { ColumnNavigation } from "../../src/components/dashboard/DashboardChatNavigation";
import * as chatModel from "../../src/components/dashboard/chatModel";
import * as linkedTextModule from "../../src/components/dashboard/DashboardLinkedText";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import type { SemanticEvent, SemanticEventEnvelope } from "../../src/lib/livebrief";

let sequence = 0;
function envelope(kind: SemanticEvent): SemanticEventEnvelope {
  sequence += 1;
  return {
    eventId: `user-turn-${sequence}`,
    sourceRevision: sequence,
    occurredAt: sequence * 1_000,
    sourceByteStart: 0,
    sourceByteEnd: 1,
    kind,
  };
}

function userMessage(text: string): SemanticEventEnvelope {
  return envelope({ type: "userMessage", kind: "taskStart", text, digest: text });
}

const NEXT_LABEL = dashboardStrings.userTurnNextAriaLabel;
const PREV_LABEL = dashboardStrings.userTurnPrevAriaLabel;

describe("ChatTranscript sent images", () => {
  it("keeps the thumbnail on a record row that has no image of its own", () => {
    URL.createObjectURL ??= () => "blob:test";
    URL.revokeObjectURL ??= () => {};
    const store = useComposerStore.getState();
    const file = new File(["x"], "shot.png", { type: "image/png" });
    const id = store.addDashboardOptimisticMessage("grok-pane", "look\n/tmp/shot.png", [file]);
    const record = userMessage("look\n/tmp/shot.png");
    store.collapseDashboardOptimisticMessages("grok-pane",
      [{ text: "look\n/tmp/shot.png", occurredAt: Date.now() + 1, occurrenceId: record.eventId, keepImages: true }]);
    expect(useComposerStore.getState().dashboardOptimisticMessagesBySession["grok-pane"]?.some((m) => m.id === id) ?? false).toBe(false);

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(<ChatTranscript events={[record]} sessionId="grok-pane" />));
    expect(host.querySelector(".cmux-image-strip")).not.toBeNull();
    act(() => root.render(<ChatTranscript events={[record]} sessionId="other-pane" />));
    expect(host.querySelector(".cmux-image-strip")).toBeNull();
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("holds no more than eight kept images", () => {
    const store = useComposerStore.getState();
    for (let n = 0; n < 5; n += 1) {
      const files = [0, 1, 2].map((i) => new File(["x"], `${n}-${i}.png`, { type: "image/png" }));
      store.addDashboardOptimisticMessage("cap-pane", `message ${n}`, files);
      store.collapseDashboardOptimisticMessages("cap-pane",
        [{ text: `message ${n}`, occurredAt: Date.now() + 1, occurrenceId: `cap-${n}`, keepImages: true }]);
    }
    const kept = useComposerStore.getState().dashboardEchoImages;
    expect(Object.values(kept).reduce((sum, files) => sum + files.length, 0)).toBeLessThanOrEqual(8);
    expect(Object.keys(kept)).toContain("cap-pane:cap-4");
  });
});

describe("ChatTranscript older records", () => {
  it("keeps a standalone error without a role label only in compact conversations", () => {
    const events = [envelope({ type: "error", fingerprint: "read", text: "読み込めません" })];
    const render = (compact: boolean) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(<ChatTranscript events={events} compact={compact} />);
      return host.querySelector(".is-error")!;
    };
    const bubble = render(true);
    expect(bubble.textContent).toBe("読み込めません");
    expect(bubble.querySelector(".cmux-dashboard-msg-who")).toBeNull();
    const history = render(false);
    expect(history.querySelector(".cmux-dashboard-msg-plain")?.textContent).toBe("読み込めません");
    expect(history.querySelector(".cmux-dashboard-msg-who span")?.textContent).toBe(dashboardStrings.chatRoleAgent);
  });

  const notice = "これより前は端末で確認してください";

  it("says where the earlier conversation is only when the full slice was cut", () => {
    const first = { ...userMessage("途中からの命令"), olderOmitted: true };
    expect(renderToStaticMarkup(<ChatTranscript events={[first]} detailLoaded />)).toContain(notice);
    expect(renderToStaticMarkup(<ChatTranscript events={[first]} />)).not.toContain(notice);
    expect(renderToStaticMarkup(<ChatTranscript events={[userMessage("最初の命令")]} detailLoaded />)).not.toContain(notice);
  });

  it("says so even when only tool work is left to show", () => {
    const tool = { ...envelope({ type: "toolStart", call_id: "c", tool: "Read", target: null }), olderOmitted: true };
    expect(renderToStaticMarkup(<ChatTranscript compact events={[tool]} detailLoaded displayState="running" />)).toContain(notice);
  });
});

describe("ChatTranscript user-turn nav", () => {
  it("shows n/total for three user messages and disables next at the latest turn", () => {
    const html = renderToStaticMarkup(
      <ChatTranscript
        events={[
          userMessage("最初の命令"),
          envelope({ type: "agentMessage", text: "了解" }),
          userMessage("二番目の命令"),
          userMessage("最後の命令"),
        ]}
      />,
    );
    expect(html).toContain("data-dashboard-user-turn-nav");
    expect(html).toContain('data-dashboard-user-turn-count="3/3"');
    expect(html).toContain("最後の命令");
    expect(html).toContain(`aria-label="${PREV_LABEL}"`);
    expect(html).toContain(`aria-label="${NEXT_LABEL}"`);
    expect(html).toMatch(new RegExp(`aria-label="${NEXT_LABEL}"[^>]*disabled`));
    expect(html).not.toMatch(new RegExp(`aria-label="${PREV_LABEL}"[^>]*disabled`));
  });

  it("hides the nav when there are no user messages", () => {
    const empty = renderToStaticMarkup(<ChatTranscript events={[]} />);
    const agentOnly = renderToStaticMarkup(
      <ChatTranscript events={[envelope({ type: "agentMessage", text: "hello" })]} />,
    );
    expect(empty).not.toContain("data-dashboard-user-turn-nav");
    expect(agentOnly).not.toContain("data-dashboard-user-turn-nav");
  });

  it("disables previous at the first user turn", () => {
    const html = renderToStaticMarkup(
      <ChatTranscript events={[userMessage("only one")]} />,
    );
    expect(html).toContain('data-dashboard-user-turn-count="1/1"');
    expect(html).toMatch(new RegExp(`aria-label="${PREV_LABEL}"[^>]*disabled`));
    expect(html).toMatch(new RegExp(`aria-label="${NEXT_LABEL}"[^>]*disabled`));
  });

  it("keeps a long Japanese command on one label element for CSS ellipsis", () => {
    const label = "あ".repeat(80);
    const html = renderToStaticMarkup(<ChatTranscript events={[userMessage(label)]} />);
    expect(html.split("cmux-dashboard-user-turn-nav-label").length - 1).toBe(1);
    expect(html).toContain(label);
  });
});

function stubScrollMetrics(node: HTMLElement, metrics: { scrollHeight: number; clientHeight: number; scrollTop: number }): void {
  Object.defineProperties(node, {
    scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
    clientHeight: { configurable: true, get: () => metrics.clientHeight },
    scrollTop: {
      configurable: true,
      get: () => metrics.scrollTop,
      set: (value: number) => { metrics.scrollTop = Number(value); },
    },
  });
}

function pinTurnRects(container: HTMLElement): void {
  const box = { x: 0, y: 0, width: 320, height: 200, top: 0, left: 0, bottom: 200, right: 320, toJSON() { return {}; } };
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue(box as DOMRect);
  for (const element of container.querySelectorAll("[data-dashboard-event]")) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
      ...box,
      y: -8,
      top: -8,
      bottom: 32,
      height: 40,
    } as DOMRect);
  }
}

describe("ChatTranscript next-to-latest", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function flushFrame(): Promise<void> {
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });
  }

  it.each(["column", "tab", "panel"])("hides only the Claude user paste wrapper in the legacy %s", async surface => {
    const body = "one\ntwo\nthree\nfour";
    const text = '<pasted_content id="p1">\n' + body + '\n</pasted_content id="p1">';
    const events = [userMessage(text), envelope({ type: "agentMessage", text })];
    const navigation = surface === "panel" ? null : { header: surface === "column" ? document.createElement("header") : null };
    const render = (agentKind: "claude" | "codex") => root.render(
      <ColumnNavigation.Provider value={navigation}>
        <ChatTranscript compact={surface !== "panel"} agentKind={agentKind} events={events} />
      </ColumnNavigation.Provider>,
    );
    await act(async () => render("claude"));
    expect(host.querySelector(".is-user .cmux-dashboard-msg-plain")?.textContent).toBe(body);
    expect(host.querySelector(".is-agent .cmux-dashboard-markdown")?.textContent).toContain("pasted_content");
    expect(events[0].kind).toMatchObject({ text });
    await act(async () => render("codex"));
    expect(host.querySelector(".is-user .cmux-dashboard-msg-plain")?.textContent).toBe(text);
  });

  it("moves compact turn navigation into the header and preserves its labels and focus behavior", async () => {
    const target = document.createElement("header");
    document.body.append(target);
    const events = [userMessage("first"), userMessage("last")];
    const render = (header: HTMLElement | null, compact = true) => root.render(
      <ColumnNavigation.Provider value={{ header }}>
        <ChatTranscript compact={compact} events={events} />
      </ColumnNavigation.Provider>,
    );
    try {
      await act(async () => render(target));
      expect(host.querySelector("[data-dashboard-user-turn-nav]")).toBeNull();
      const buttons = [...target.querySelectorAll("button")];
      expect(buttons.map(button => button.getAttribute("aria-label"))).toEqual(["最初へ", PREV_LABEL, "次の指示へ"]);
      expect(buttons.map(button => button.disabled)).toEqual([false, false, true]);
      for (const button of buttons.filter(button => !button.disabled)) {
        const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        button.dispatchEvent(down);
        expect(down.defaultPrevented).toBe(true);
      }
      await act(async () => render(null));
      expect(target.children).toHaveLength(0);
      expect(host.querySelector("[data-dashboard-user-turn-nav]")).toBeNull();
      await act(async () => root.render(<ChatTranscript compact events={events} />));
      expect(host.querySelectorAll("[data-dashboard-user-turn-nav]")).toHaveLength(1);
      await act(async () => render(target, false));
      expect(target.children).toHaveLength(0);
      expect(host.querySelector("[data-dashboard-user-turn-count]")?.textContent).toBe("2/2");
    } finally {
      target.remove();
    }
  });

  async function mountThreeTurns(): Promise<{ log: HTMLElement; metrics: { scrollHeight: number; clientHeight: number; scrollTop: number } }> {
    await act(async () => {
      root.render(
        <ChatTranscript
          events={[
            userMessage("最初の命令"),
            envelope({ type: "agentMessage", text: "了解" }),
            userMessage("二番目の命令"),
            userMessage("最後の命令"),
          ]}
        />,
      );
    });
    const log = host.querySelector('[role="log"]') as HTMLElement;
    const metrics = { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 };
    stubScrollMetrics(log, metrics);
    pinTurnRects(log);
    return { log, metrics };
  }

  async function scrollAwayFromBottom(log: HTMLElement, metrics: { scrollTop: number }): Promise<void> {
    metrics.scrollTop = 700;
    await act(async () => {
      log.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });
  }

  it("keeps jumps off a short legacy conversation after going to the first message", async () => {
    await act(async () => root.render(<ChatTranscript compact events={[userMessage("only turn")]} />));
    const log = host.querySelector<HTMLElement>("[role=log]")!;
    stubScrollMetrics(log, { scrollHeight: 200, clientHeight: 200, scrollTop: 0 });
    const first = host.querySelector<HTMLButtonElement>('button[aria-label="最初へ"]')!;
    await act(async () => first.click());
    expect(host.querySelectorAll(".cmux-dashboard-chat-latest button")).toHaveLength(0);
    expect(host.querySelectorAll("[data-dashboard-user-turn-nav] button")).toHaveLength(3);
  });

  it("announces a new reply but not tool-only updates while reading back in a legacy Grok conversation", async () => {
    const render = (events: SemanticEventEnvelope[]) => root.render(
      <ColumnNavigation.Provider value={{ header: null }}>
        <ChatTranscript compact archiveEnabled={false} agentKind="grok" events={events} />
      </ColumnNavigation.Provider>,
    );
    const initial = [userMessage("Check this"), envelope({ type: "agentMessage", text: "Checking" })];
    await act(async () => render(initial));
    const log = host.querySelector<HTMLElement>('[role="log"]')!;
    const metrics = { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 };
    stubScrollMetrics(log, metrics);
    const jumps = host.querySelector(".cmux-dashboard-chat-latest")!;
    const latest = () => jumps.querySelector<HTMLButtonElement>('button[aria-label="最新へ"]');
    const announcement = () => jumps.querySelector('[role="status"]')?.textContent;
    expect(jumps.querySelectorAll("button")).toHaveLength(0);
    await scrollAwayFromBottom(log, metrics);
    expect([...jumps.querySelectorAll("button")].map(button => button.getAttribute("aria-label")))
      .toEqual([PREV_LABEL, "次の指示へ", "最新へ"]);
    expect(announcement()).toBe("");

    const tools = [...initial,
      envelope({ type: "toolStart", call_id: "read", tool: "Read", target: null }),
      envelope({ type: "toolEnd", call_id: "read", tool: "Read", target: null, ok: true, summary: "tool output" }),
    ];
    await act(async () => render(tools));
    expect(latest()?.textContent).toBe("最新へ");
    expect(announcement()).toBe("");
    expect(log.textContent).not.toContain("tool output");
    expect(log.scrollTop).toBe(700);

    const reply = envelope({ type: "agentMessage", text: "Found" });
    await act(async () => render([...tools, reply]));
    expect(latest()?.textContent).toBe("新しい返答最新へ");
    expect(announcement()).toBe("新しい返答");
    expect(log.scrollTop).toBe(700);
    await act(async () => latest()!.click());
    expect(jumps.querySelectorAll("button")).toHaveLength(0);
    expect(announcement()).toBe("");

    // Grok can also extend the same reply without changing its event ID.
    await scrollAwayFromBottom(log, metrics);
    expect(announcement()).toBe("");
    await act(async () => render([...tools, { ...reply, kind: { type: "agentMessage", text: "Found it" } }]));
    expect(latest()?.textContent).toBe("新しい返答最新へ");
    expect(announcement()).toBe("新しい返答");
    expect(log.scrollTop).toBe(700);
  });

  it("keeps next enabled when the last turn is showing and the view is not following the bottom", async () => {
    const { log, metrics } = await mountThreeTurns();
    await scrollAwayFromBottom(log, metrics);
    const next = host.querySelector(`[aria-label="${NEXT_LABEL}"]`) as HTMLButtonElement;
    expect(host.querySelector('[data-dashboard-user-turn-count="3/3"]')).not.toBeNull();
    expect(next.disabled).toBe(false);
  });

  it("returns to the latest bottom when next is pressed on the last turn", async () => {
    const { log, metrics } = await mountThreeTurns();
    await scrollAwayFromBottom(log, metrics);
    const next = host.querySelector(`[aria-label="${NEXT_LABEL}"]`) as HTMLButtonElement;
    expect(next.disabled).toBe(false);
    await act(async () => { next.click(); });
    await flushFrame();
    expect(metrics.scrollTop).toBe(1000);
    expect(next.disabled).toBe(true);
  });

  it("disables next while following the bottom", async () => {
    await mountThreeTurns();
    const next = host.querySelector(`[aria-label="${NEXT_LABEL}"]`) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
  });
});

describe("ChatTranscript user-turn requests", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    useDashboardViewStore.setState({ userTurnRequests: {}, userTurnRequestSeq: 0 });
  });

  afterEach(async () => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    useDashboardViewStore.setState({ userTurnRequests: {}, userTurnRequestSeq: 0 });
  });

  function threeTurnEvents() {
    return [
      userMessage("最初の命令"),
      envelope({ type: "agentMessage", text: "了解" }),
      userMessage("二番目の命令"),
      userMessage("最後の命令"),
    ];
  }

  function spyScroll(id: string): ReturnType<typeof vi.fn> {
    const node = document.getElementById(`dashboard-event-${id}`);
    if (!node) throw new Error(`turn ${id} missing`);
    const scrollIntoView = vi.fn();
    node.scrollIntoView = scrollIntoView;
    return scrollIntoView;
  }

  it("consumes a relative step against the current nav index", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const events = threeTurnEvents();
    const firstId = events[0]?.eventId;
    const secondId = events[2]?.eventId;
    if (!firstId || !secondId) throw new Error("event ids missing");

    await act(async () => {
      root.render(<ChatTranscript tabId="tab-claude" events={events} detailLoaded />);
    });
    const firstScroll = spyScroll(firstId);
    const secondScroll = spyScroll(secondId);
    const log = host.querySelector('[role="log"]') as HTMLElement;
    stubScrollMetrics(log, { scrollHeight: 1000, clientHeight: 200, scrollTop: 800 });
    pinTurnRects(log);

    await act(async () => {
      useDashboardViewStore.getState().requestUserTurnStep("tab-claude", -1);
    });

    expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toBeUndefined();
    expect(secondScroll).toHaveBeenCalledTimes(1);
    expect(firstScroll).not.toHaveBeenCalled();
  });

  it("scrolls the newest user message whose label matches", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const events = threeTurnEvents();
    const secondId = events[2]?.eventId;
    if (!secondId) throw new Error("event ids missing");

    await act(async () => {
      root.render(<ChatTranscript tabId="tab-claude" events={events} detailLoaded />);
    });
    const secondScroll = spyScroll(secondId);

    await act(async () => {
      useDashboardViewStore.getState().requestUserTurnByLabel("tab-claude", "二番目の命令");
    });

    expect(secondScroll).toHaveBeenCalledTimes(1);
    expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toBeUndefined();
  });

  it("holds the request until detailLoaded becomes true", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const shallow = [
      userMessage("浅い12件の末尾"),
      envelope({ type: "agentMessage", text: "了解" }),
    ];
    const detail = [
      userMessage("詳細の古い命令"),
      envelope({ type: "agentMessage", text: "old" }),
      ...shallow,
    ];
    const oldId = detail[0]?.eventId;
    if (!oldId) throw new Error("event ids missing");

    await act(async () => {
      root.render(<ChatTranscript tabId="tab-claude" events={detail} detailLoaded={false} />);
    });
    const oldScroll = spyScroll(oldId);
    await act(async () => {
      useDashboardViewStore.getState().requestUserTurnByLabel("tab-claude", "詳細の古い命令");
    });
    expect(oldScroll).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toMatchObject({
      kind: "label",
      label: "詳細の古い命令",
    });

    await act(async () => {
      root.render(<ChatTranscript tabId="tab-claude" events={detail} detailLoaded />);
    });
    expect(oldScroll).toHaveBeenCalledTimes(1);
    expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toBeUndefined();
  });

  it("consumes a request that arrived before mount once detail is loaded", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const events = threeTurnEvents();
    const secondId = events[2]?.eventId;
    if (!secondId) throw new Error("event ids missing");
    useDashboardViewStore.getState().requestUserTurnStep("tab-claude", -1);
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      await act(async () => {
        root.render(<ChatTranscript tabId="tab-claude" events={events} detailLoaded />);
      });
      expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toBeUndefined();
      expect(scrollIntoView).toHaveBeenCalled();
      expect(document.getElementById(`dashboard-event-${secondId}`)).not.toBeNull();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("claims a request once under StrictMode so scroll runs a single time", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const events = threeTurnEvents();
    const secondId = events[2]?.eventId;
    if (!secondId) throw new Error("event ids missing");

    await act(async () => {
      root.render(
        <StrictMode>
          <ChatTranscript tabId="tab-claude" events={events} detailLoaded />
        </StrictMode>,
      );
    });
    const secondScroll = spyScroll(secondId);
    await act(async () => {
      useDashboardViewStore.getState().requestUserTurnStep("tab-claude", -1);
    });
    expect(secondScroll).toHaveBeenCalledTimes(1);
    expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toBeUndefined();
  });

  it("scrolls the latest user message instead of the transcript tail", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const events = [
      userMessage("最後の命令"),
      envelope({ type: "agentMessage", text: "長い応答" }),
    ];
    const userId = events[0]?.eventId;
    if (!userId) throw new Error("event ids missing");

    await act(async () => {
      root.render(<ChatTranscript tabId="tab-claude" events={events} detailLoaded />);
    });
    const userScroll = spyScroll(userId);
    const log = host.querySelector('[role="log"]') as HTMLElement;
    const metrics = { scrollHeight: 1000, clientHeight: 200, scrollTop: 0 };
    stubScrollMetrics(log, metrics);

    await act(async () => {
      useDashboardViewStore.getState().requestUserTurnLatest("tab-claude");
    });

    expect(userScroll).toHaveBeenCalledTimes(1);
    expect(metrics.scrollTop).toBe(0);
  });

  it("no-ops a step past the last user turn without sending the log to the tail", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const events = threeTurnEvents();
    await act(async () => {
      root.render(<ChatTranscript tabId="tab-claude" events={events} detailLoaded />);
    });
    const log = host.querySelector('[role="log"]') as HTMLElement;
    const metrics = { scrollHeight: 1000, clientHeight: 200, scrollTop: 400 };
    stubScrollMetrics(log, metrics);
    const latestId = events[3]?.eventId;
    if (!latestId) throw new Error("event ids missing");
    const latestScroll = spyScroll(latestId);

    await act(async () => {
      useDashboardViewStore.getState().requestUserTurnStep("tab-claude", 1);
    });

    expect(useDashboardViewStore.getState().userTurnRequests["tab-claude"]).toBeUndefined();
    expect(latestScroll).not.toHaveBeenCalled();
    expect(metrics.scrollTop).toBe(400);
  });


  it("jumps inside its own log when another mounted transcript has the same event ids", async () => {
    const events = threeTurnEvents();
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    await act(async () => root.render(<>
      <ChatTranscript events={events} tabId={null} detailLoaded />
      <ChatTranscript events={events} tabId="visible" detailLoaded />
    </>));
    const logs = host.querySelectorAll('[role="log"]');
    const first = logs[0].querySelectorAll("[data-dashboard-event]")[2] as HTMLElement;
    const second = logs[1].querySelectorAll("[data-dashboard-event]")[2] as HTMLElement;
    const hiddenScroll = vi.fn();
    const visibleScroll = vi.fn();
    first.scrollIntoView = hiddenScroll;
    second.scrollIntoView = visibleScroll;
    await act(async () => useDashboardViewStore.getState().requestUserTurnStep("visible", -1));
    expect(visibleScroll).toHaveBeenCalledTimes(1);
    expect(hiddenScroll).not.toHaveBeenCalled();
  });

  it("highlights and jumps to a merged message source once, without pinning later polling to it", async () => {
    const first = envelope({ type: "agentMessage", text: "first paragraph" });
    const second = envelope({ type: "agentMessage", text: "second paragraph" });
    const events = [first, second];
    await act(async () => root.render(<ChatTranscript events={events} />));
    const scroll = spyScroll(first.eventId);
    await act(async () => root.render(<ChatTranscript events={events} targetEventId={second.eventId} targetEventRequest={1} />));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".is-source-highlighted")?.getAttribute("data-dashboard-event")).toBe(first.eventId);
    await act(async () => root.render(<ChatTranscript events={[...events]} targetEventId={second.eventId} targetEventRequest={1} />));
    expect(scroll).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<ChatTranscript events={[...events]} targetEventId={second.eventId} targetEventRequest={2} />));
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it("updates the turn count after the StrictMode setup-cleanup-setup cycle", async () => {
    const events = [userMessage("first")];
    await act(async () => root.render(<StrictMode><ChatTranscript events={events} /></StrictMode>));
    await act(async () => {
      root.render(<StrictMode><ChatTranscript events={[...events, userMessage("second")]} /></StrictMode>);
    });
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(host.querySelector("[data-dashboard-user-turn-count]")?.getAttribute("data-dashboard-user-turn-count")).toBe("2/2");
  });

  it("ignores a request for a different tab", async () => {
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    useDashboardViewStore.getState().requestUserTurnStep("tab-other", -1);
    await act(async () => {
      root.render(
        <ChatTranscript
          tabId="tab-claude"
          events={[userMessage("最初の命令"), userMessage("最後の命令")]}
          detailLoaded
        />,
      );
    });
    expect(useDashboardViewStore.getState().userTurnRequests["tab-other"]).toMatchObject({
      kind: "step",
      delta: -1,
    });
  });
});

describe("ChatTranscript scroll work", () => {
  const turnCount = 48;
  let host: HTMLDivElement;
  let root: Root;

  function transcriptEvents(): SemanticEventEnvelope[] {
    return Array.from({ length: turnCount }, (_, index) => {
      const call_id = `call-${index}`;
      const target = `tool target ${index}`;
      return [
        userMessage(`Request ${index + 1}`),
        envelope({ type: "agentMessage", text: `Response ${index + 1}` }),
        envelope({ type: "toolStart", call_id, tool: "Read", target }),
        envelope({ type: "toolEnd", call_id, tool: "Read", target, ok: true, summary: null }),
      ];
    }).flat();
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });


  it.each([true, false])("forgets the oldest tool disclosure at the cap while retaining its conversation (separate first update: %s)", async separateFirst => {
    const events = Array.from({ length: 257 }, (_, index) => {
      const call_id = "disclosure-" + index;
      return [
        userMessage("request-" + index),
        envelope({ type: "toolStart", call_id, tool: "Read", target: call_id }),
        envelope({ type: "toolEnd", call_id, tool: "Read", target: call_id, ok: true, summary: null }),
      ];
    }).flat();
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    await act(async () => root.render(<ChatTranscript events={events} />));
    const groups = [...host.querySelectorAll<HTMLDetailsElement>(".cmux-dashboard-toolfold")];
    expect(groups).toHaveLength(257);
    const open = (group: HTMLDetailsElement) => {
      group.open = true;
      group.dispatchEvent(new Event("toggle"));
    };
    if (separateFirst) await act(async () => open(groups[0]));
    await act(async () => { for (const group of groups.slice(separateFirst ? 1 : 0)) open(group); });
    expect(groups[0].open).toBe(false);
    expect(groups.slice(1).every(group => group.open)).toBe(true);
    expect(host.textContent).toContain("request-0");
    expect(groups[0].textContent).toContain("disclosure-0");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual(["report_renderer_heartbeat", {
      diagnostic: expect.objectContaining({ event: "coalesced", numbers: { count_tool_disclosure_evicted: 1 } }),
    }]);
  });

  it("keeps both new tool groups open when their native toggle events arrive separately", async () => {
    const events = Array.from({ length: 258 }, (_, index) => {
      const call_id = "native-disclosure-" + index;
      return [
        userMessage("request-" + index),
        envelope({ type: "toolStart", call_id, tool: "Read", target: call_id }),
        envelope({ type: "toolEnd", call_id, tool: "Read", target: call_id, ok: true, summary: null }),
      ];
    }).flat();
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    await act(async () => root.render(<ChatTranscript events={events} />));
    const groups = [...host.querySelectorAll<HTMLDetailsElement>(".cmux-dashboard-toolfold")];
    expect(groups).toHaveLength(258);
    const click = (group: HTMLDetailsElement) => group.querySelector("summary")!.click();
    const toggled = (group: HTMLDetailsElement) =>
      new Promise<void>(resolve => group.addEventListener("toggle", () => resolve(), { once: true }));
    await act(async () => {
      for (const group of groups.slice(0, 256)) {
        group.open = true;
        group.dispatchEvent(new Event("toggle"));
      }
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const firstToggle = toggled(groups[256]);
    const secondToggle = toggled(groups[257]);
    await act(async () => {
      click(groups[256]);
      click(groups[257]);
      await firstToggle;
    });
    await act(async () => { await secondToggle; });
    expect(groups.slice(0, 2).map(group => group.open)).toEqual([false, false]);
    expect(groups.slice(2).every(group => group.open)).toBe(true);
    expect(host.textContent).toContain("request-0");
    expect(host.textContent).toContain("native-disclosure-0");
    const evictions = invoke.mock.calls.map(([, args]) => args.diagnostic.numbers.count_tool_disclosure_evicted);
    expect(evictions.reduce((total, count) => total + count, 0)).toBe(2);
  });

  function mountScrollProbe(sessionId?: string) {
    vi.spyOn(linkedTextModule, "DashboardLinkedText").mockImplementation(({ text }) => <>{text}</>);
    let events = [envelope({ type: "agentMessage", text: "**First reply**" })];
    const samples: number[] = [];
    function Probe({ slice }: { slice: SemanticEventEnvelope[] }) {
      useLayoutEffect(() => { samples.push(host.querySelector<HTMLElement>("[role=log]")!.scrollTop); }, [slice]);
      return <ChatTranscript compact events={slice} sessionId={sessionId} />;
    }
    act(() => root.render(<Probe slice={events} />));
    const log = host.querySelector<HTMLElement>("[role=log]")!;
    let height = 500, top = 300;
    Object.defineProperties(log, {
      clientHeight: { configurable: true, get: () => 200 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.min(value, height - 200); } },
    });
    samples.length = 0;
    return { log, samples,
      grow: (pixels: number) => { height += pixels; },
      append: () => act(() => {
        events = [...events, userMessage("next")];
        root.render(<Probe slice={events} />);
      }),
      wheel: (deltaY: number) => act(() => log.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }))),
      scroll: (position: number) => act(() => { log.scrollTop = position; log.dispatchEvent(new Event("scroll")); }),
    };
  }

  it("returns a compact event column to the bottom after its own send", () => {
    const { log, wheel, scroll, grow, append } = mountScrollProbe("legacy-pty");
    wheel(-100); scroll(200);
    grow(80); append();
    expect(log.scrollTop).toBe(200);
    const composer = useComposerStore.getState();
    act(() => {
      const id = composer.addDashboardOptimisticMessage("legacy-pty", "my reply");
      composer.setDashboardOptimisticMessageState("legacy-pty", id, "sent");
    });
    expect(log.scrollTop).toBe(380);
    act(() => useComposerStore.setState({ dashboardOptimisticMessagesBySession: {}, dashboardSentAtBySession: {} }));
  });

  it("0919 follows an appended message before the parent's layout sample", () => {
    const { log, samples, grow, append } = mountScrollProbe();
    samples.push(log.scrollTop);
    grow(80); append();
    samples.push(log.scrollTop);
    expect(samples).toEqual([300, 380, 380]);
  });

  it("0919 keeps a small upward wheel movement through an append until the user returns to the bottom", () => {
    const { log, samples, grow, append, wheel, scroll } = mountScrollProbe();
    wheel(-6); scroll(294); samples.push(log.scrollTop);
    grow(80); append(); samples.push(log.scrollTop);
    wheel(80); scroll(377);
    grow(30); append(); samples.push(log.scrollTop);
    wheel(40); scroll(410);
    grow(20); append(); samples.push(log.scrollTop);
    expect(samples).toEqual([294, 294, 294, 377, 377, 430, 430]);
  });

  it("0919 stops following on upward input even before the native scroll arrives", () => {
    const { log, samples, grow, append, wheel } = mountScrollProbe();
    wheel(-3);
    grow(80); append(); samples.push(log.scrollTop);
    expect(samples).toEqual([300, 300]);
  });

  it.each(["PageUp", "touch", "thumb"])("0919 protects the upward %s gesture while a message arrives", method => {
    const { log, samples, grow, append, scroll } = mountScrollProbe();
    act(() => {
      if (method === "PageUp") log.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
      if (method === "thumb") {
        log.dispatchEvent(new MouseEvent("pointerdown", { clientY: 70, buttons: 1, bubbles: true }));
        log.dispatchEvent(new MouseEvent("pointermove", { clientY: 66, buttons: 1, bubbles: true }));
      }
      if (method === "touch") {
        for (const [type, clientY] of [["touchstart", 70], ["touchmove", 74]] as const) {
          log.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY }] }));
        }
      }
    });
    grow(50); append(); samples.push(log.scrollTop);
    scroll(296);
    grow(20); append(); samples.push(log.scrollTop);
    expect(samples).toEqual([300, 300, 296, 296]);
  });

  it("0919 follows repeated intrinsic row growth before the next paint", () => {
    const observers = new Map<ResizeObserverCallback, Set<Element>>();
    vi.stubGlobal("ResizeObserver", class {
      targets = new Set<Element>();
      constructor(private callback: ResizeObserverCallback) { observers.set(callback, this.targets); }
      observe(target: Element) { this.targets.add(target); }
      disconnect() { observers.delete(this.callback); }
    });
    const { log, samples, grow } = mountScrollProbe();
    const row = log.querySelector("[data-dashboard-event]")!;
    samples.push(log.scrollTop);
    for (const pixels of [45, 25]) {
      grow(pixels);
      act(() => {
        for (const [callback, targets] of observers) {
          if (targets.has(row)) callback([{ target: row } as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
      samples.push(log.scrollTop);
    }
    expect(samples).toEqual([300, 345, 370]);
  });

  it("keeps dashboard answers and markdown but never renders a tool target or output", () => {
    const events = [userMessage("お願い"), envelope({ type: "agentMessage", text: "**確認中**" }),
      envelope({ type: "toolStart", call_id: "c", tool: "Read", target: "private target" }),
      envelope({ type: "toolEnd", call_id: "c", tool: "Read", target: "private target", ok: true, summary: "private output" }),
      envelope({ type: "agentMessage", text: "確認できました" })];
    useSessionAttentionStore.setState({ seatBySession: { seen: sampleSeat("working", { turn_active: true }) } });
    act(() => root.render(<ChatTranscript compact sessionId="seen" events={events} displayState="running"
      tail={<ConversationTail sessionId="seen" />} />));
    expect(host.querySelector(".is-user")?.textContent).toBe("お願い");
    expect(host.querySelectorAll(".is-agent")).toHaveLength(2);
    expect(host.querySelector(".is-agent strong")?.textContent).toBe("確認中");
    expect(host.querySelector("details")).toBeNull();
    expect(host.textContent).not.toContain("private");
    expect(host.querySelectorAll(".cmux-dashboard-thinking")).toHaveLength(1);
    expect(host.querySelector('[role="log"] > .cmux-conversation-tail:last-child .cmux-dashboard-thinking[role="status"]')?.textContent)
      .toBe("作業中");
    act(() => useSessionAttentionStore.setState({ seatBySession: { seen: sampleSeat("ended") } }));
    expect(host.textContent).not.toContain("作業中");
    useSessionAttentionStore.setState({ seatBySession: {} });
  });

  it("draws no tool work in a conversation, failed or not, and says so when only work has happened", () => {
    const call = (id: string, failed: boolean) => [
      envelope({ type: "toolStart", call_id: id, tool: "Bash", target: `target ${id}` }),
      envelope({ type: "toolEnd", call_id: id, tool: "Bash", target: `target ${id}`, ok: false, failed, summary: `output ${id}` }),
    ];
    act(() => root.render(<ChatTranscript compact events={[...call("refused", false), ...call("a", true)]} />));
    expect(host.querySelector("details")).toBeNull();
    expect(host.textContent).toBe("まだ返事はありません");
    const events = [userMessage("お願い"), ...call("a", true), ...call("b", false), ...call("c", true)];
    act(() => root.render(<ChatTranscript compact events={events} />));
    expect(host.querySelector("details")).toBeNull();
    expect(host.textContent).toContain("お願い");
    expect(host.textContent).not.toMatch(/target|output|失敗/);
    act(() => root.render(<ChatTranscript events={events} />));
    expect(host.querySelector("summary")?.textContent).toBe("▸ ツール実行 3件");
  });

  it("bounds lookups and row renders during settled wheel scrolling", () => {
    const linkedText = vi.spyOn(linkedTextModule, "DashboardLinkedText").mockImplementation(({ text }) => <>{text}</>);
    const events = transcriptEvents();
    act(() => root.render(<ChatTranscript compact events={events} displayState="idle" />));
    act(() => vi.advanceTimersToNextFrame());
    expect(linkedText.mock.calls.filter(([props]) => props.text.startsWith("tool target "))).toHaveLength(0);
    linkedText.mockClear();

    const log = host.querySelector<HTMLElement>(".cmux-dashboard-chat")!;
    const metrics = { scrollHeight: 5000, clientHeight: 400, scrollTop: 4600 };
    stubScrollMetrics(log, metrics);
    const containerRect = vi.spyOn(log, "getBoundingClientRect").mockReturnValue({ top: 0 } as DOMRect);
    const turns = Array.from(log.querySelectorAll<HTMLElement>(".cmux-dashboard-msg.is-user"));
    expect(turns).toHaveLength(turnCount);
    const turnRects = turns.map((turn, index) => vi.spyOn(turn, "getBoundingClientRect").mockImplementation(() => (
      { top: index * 90 - metrics.scrollTop } as DOMRect
    )));
    const selectors = vi.spyOn(log, "querySelectorAll");
    const frames = vi.spyOn(window, "requestAnimationFrame");
    const next = host.querySelector<HTMLButtonElement>('button[aria-label="次の指示へ"]')!;

    for (const [scrollTop, expectedTurn, followingBottom] of [
      [2250, 26, false],
      [1508, 17, false],
      [1509, 17, false],
      [3600, 41, false],
      [4576, 48, false],
      [4600, 48, true],
    ] as const) {
      act(() => {
        log.dispatchEvent(new WheelEvent("wheel", { deltaY: scrollTop - metrics.scrollTop, bubbles: true }));
        for (let offset = 3; offset >= 0; offset -= 1) {
          metrics.scrollTop = scrollTop - offset;
          log.dispatchEvent(new Event("scroll"));
        }
        vi.advanceTimersToNextFrame();
      });
      expect(host.querySelector("[data-dashboard-user-turn-nav]")?.getAttribute("aria-label"))
        .toBe(dashboardStrings.userTurnNavAriaLabel(expectedTurn, turnCount));
      expect(next.disabled).toBe(followingBottom);
      expect(metrics.scrollTop).toBe(scrollTop);
    }

    const eventLookups = selectors.mock.calls.flatMap(([selector], index) => (
      selector === "[data-dashboard-event]" ? [selectors.mock.results[index].value.length as number] : []
    ));
    const counts = {
      eventQueries: eventLookups.length,
      eventMatches: eventLookups.reduce((total, matches) => total + matches, 0),
      turnRects: turnRects.reduce((total, rect) => total + rect.mock.calls.length, 0),
      containerRects: containerRect.mock.calls.length,
      frameRequests: frames.mock.calls.length,
      toolRowRenders: linkedText.mock.calls.filter(([props]) => props.text.startsWith("tool target ")).length,
      userBubbleRenders: linkedText.mock.calls.filter(([props]) => props.text.startsWith("Request ")).length,
    };
    if (process.env.DASHBOARD_SCROLL_METRICS === "1") console.info("Settled scroll counts", counts);
    expect.soft(counts.eventQueries).toBe(0);
    expect.soft(counts.turnRects).toBeLessThanOrEqual(5 * Math.ceil(Math.log2(turnCount)));
    expect.soft(counts.containerRects).toBeLessThanOrEqual(5);
    expect.soft(counts.frameRequests).toBe(6);
    expect.soft(counts.toolRowRenders).toBe(0);
    expect.soft(counts.userBubbleRenders).toBe(0);
  });

  it("reuses transcript rows across refetched copies and rebuilds when an event changes without a new ID", () => {
    const projectRows = vi.spyOn(chatModel, "toChatTranscriptRows");
    const linkedText = vi.spyOn(linkedTextModule, "DashboardLinkedText").mockImplementation(({ text }) => <>{text}</>);
    const events = transcriptEvents();
    act(() => root.render(<ChatTranscript compact events={events} displayState="idle" />));
    expect(projectRows).toHaveBeenCalledTimes(1);
    expect(linkedText.mock.calls.filter(([props]) => props.text.startsWith("tool target "))).toHaveLength(0);

    for (let poll = 0; poll < 3; poll += 1) {
      const copy: SemanticEventEnvelope[] = JSON.parse(JSON.stringify(events));
      act(() => root.render(<ChatTranscript compact events={copy} displayState="idle" />));
      act(() => vi.advanceTimersToNextFrame());
    }

    const counts = {
      rowBuilds: projectRows.mock.calls.length,
      toolRowRenders: linkedText.mock.calls.filter(([props]) => props.text.startsWith("tool target ")).length,
      userBubbleRenders: linkedText.mock.calls.filter(([props]) => props.text.startsWith("Request ")).length,
    };
    if (process.env.DASHBOARD_SCROLL_METRICS === "1") console.info("Initial render and refetch counts", counts);
    expect.soft(counts.rowBuilds).toBe(1);
    expect.soft(counts.toolRowRenders).toBe(0);
    expect.soft(counts.userBubbleRenders).toBe(turnCount);

    const changed: SemanticEventEnvelope = {
      ...events[0],
      kind: { type: "userMessage", kind: "taskStart", text: "Corrected request", digest: "Request 1" },
    };
    act(() => root.render(<ChatTranscript compact events={[changed, ...events.slice(1)]} displayState="idle" />));
    expect(projectRows).toHaveBeenCalledTimes(counts.rowBuilds + 1);
    expect(host.querySelector(".cmux-dashboard-msg.is-user")?.textContent).toBe("Corrected request");
  });
});
