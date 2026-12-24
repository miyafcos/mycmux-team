import { dashboardText } from "../helpers/dashboardA11y";
// @vitest-environment jsdom
//
// 気づき欄を外部 JSON から自前データへ移した回 (2026-09-16) の受け皿。
// 「観測できた事実だけを出す・判定は出さない」を DOM で固定する。

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  attentionListCards: vi.fn(),
  attentionResolveCard: vi.fn(),
  attentionSetTracked: vi.fn(),
}));
const eventMocks = vi.hoisted(() => ({ listen: vi.fn() }));

vi.mock("../../src/lib/attentionBridge", async () => ({
  ...(await vi.importActual<object>("../../src/lib/attentionBridge")),
  ...bridgeMocks,
}));
vi.mock("@tauri-apps/api/event", () => eventMocks);

import { AttentionCards, type AttentionCardActions } from "../../src/components/dashboard/AttentionCards";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import { DashboardSessionList } from "../../src/components/dashboard/DashboardSessionList";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { buildDashboardCards, type DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { AttentionFactSource } from "../../src/components/dashboard/attentionModel";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import type { Workspace } from "../../src/types";
import { __resetAttentionStoreForTests } from "../../src/stores/attentionStore";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useToastStore, __resetToastStoreForTests } from "../../src/stores/toastStore";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const now = 1_000_000;

function brief(overrides: Partial<LiveSessionBrief> = {}): LiveSessionBrief {
  return {
    ptySessionId: "s-1",
    agentSessionId: "agent-1",
    agentKind: "claude",
    ptyInstanceId: "pty-1",
    ptyGeneration: 1,
    sourceRevision: 1,
    ptyInputRevision: 1,
    task: null,
    latestInstruction: null,
    taskSourceEventIds: [],
    activityKind: null,
    activityText: null,
    activitySourceEventId: null,
    checkpoint: null,
    checkpointEvidenceEventIds: [],
    pendingInputKind: null,
    pendingPrompt: null,
    pendingOptions: [],
    promptEventId: null,
    promptHash: null,
    eventSeq: 1,
    operationalState: "running",
    telemetryHealth: "live",
    lastEventAt: now,
    lastSuccessfulReadAt: now,
    updatedAt: now,
    serviceEpoch: "epoch",
    briefRevision: 1,
    ...overrides,
  };
}

function source(overrides: Partial<AttentionFactSource> = {}): AttentionFactSource {
  return { sessionId: "s-1", label: "アルファ", brief: brief(), noUpdateMinutes: null, ...overrides };
}

function actions(): AttentionCardActions & { openSession: ReturnType<typeof vi.fn> } {
  const openSession = vi.fn();
  return {
    sessionLabel: () => "アルファ",
    openCardSession: vi.fn(),
    openSession,
    answerQuestion: vi.fn(),
    retryWorkItem: vi.fn().mockResolvedValue(undefined),
    openWorkOrder: vi.fn(),
    resolveCard: vi.fn().mockResolvedValue(undefined),
  };
}

function workspace(): Workspace {
  return {
    id: "ws-1",
    name: "Workspace A",
    gridTemplateId: "single",
    status: "active",
    createdAt: now,
    panes: [{
      id: "pane-1",
      sessionId: "s-1",
      activeTabId: "tab-1",
      tabs: [{ id: "tab-1", sessionId: "s-1", agentId: "claude", label: "アルファ", type: "terminal" }],
    }],
  } as Workspace;
}

function rowCard(activityText: string | null): DashboardCardModel {
  return buildDashboardCards([workspace()], {
    metadataBySession: {},
    volatileMetadataBySession: {},
    lastLogBySession: {},
    lastLogAtBySession: { "s-1": now },
    attentionBySession: {},
    seenAttentionByTab: new Map(),
    doneMarkByTab: new Map(),
    stallsBySession: {},
    briefsBySession: { "s-1": brief({ activityText }) },
    now,
    hasTerminalBuffer: () => true,
  })[0];
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  __resetAttentionStoreForTests();
  useAskQuestionStore.getState().resetForTests();
  vi.clearAllMocks();
  bridgeMocks.attentionListCards.mockResolvedValue([]);
  eventMocks.listen.mockResolvedValue(vi.fn());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  __resetAttentionStoreForTests();
  useAskQuestionStore.getState().resetForTests();
});

async function renderAttention(sessions: readonly AttentionFactSource[], handlers = actions()) {
  await act(async () => {
    root.render(<AttentionCards {...handlers} sessions={sessions} />);
    await Promise.resolve();
  });
  return handlers;
}

describe("気づき欄の事実カード", () => {
  it("keeps 45 elapsed minutes in visible fact-card text independently of accessible words", async () => {
    await renderAttention([source({
      noUpdateMinutes: 45,
      brief: brief({ activityText: "Synthetic activity" }),
    })]);
    const card = container.querySelector<HTMLElement>("[data-attention-fact-card]")!;
    expect(card.textContent).toContain("45分");
    expect(card.querySelector(".cmux-attention-fact-elapsed")?.textContent).toBe("45分");
    expect(card.querySelector(".cmux-attention-fact-elapsed")?.classList.contains("is-stalled")).toBe(true);
    expect(card.querySelector("[data-dashboard-status=noUpdate] svg")).toBeNull();
    const mark = card.querySelector("[data-dashboard-status=noUpdate][role=img]")!;
    expect(mark.getAttribute("title")).toBe(dashboardStrings.attentionFactKindLabel("noUpdate", 45));
    expect(mark.getAttribute("aria-label")).toBe(dashboardStrings.attentionFactKindLabel("noUpdate", 45));
  });

  it.each(["throw", "reject"])("reports an unavailable fact-card target on %s", async mode => {
    __resetToastStoreForTests();
    const handlers = actions();
    handlers.openSession.mockImplementation(() => {
      if (mode === "throw") throw new Error("gone");
      return Promise.reject(new Error("gone"));
    });
    await renderAttention([source({ noUpdateMinutes: 45 })], handlers);
    await act(async () => { container.querySelector<HTMLButtonElement>(".cmux-attention-card-session-chip")!.click(); });
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(dashboardStrings.attentionActionFailed);
    __resetToastStoreForTests();
  });
  it("初回の読み取り失敗で別途確認できた質問を隠さない", async () => {
    useAskQuestionStore.getState().clearScreen("s-1", "read_failure");
    await renderAttention([source({ brief: brief({ pendingInputKind: "choice", pendingPrompt: "続けますか？" }) })]);
    expect(container.querySelector("[data-attention-fact-prompt]")?.textContent).toBe("続けますか？");
    expect(container.querySelector("[data-ask-question-session]")).toBeNull();
    expect(container.querySelector("[data-ask-question-option]")).toBeNull();
  });

  it("質問を出したまま待っている席は、質問文と選択肢をそのまま出す", async () => {
    const handlers = await renderAttention([source({
      brief: brief({
        pendingInputKind: "choice",
        pendingPrompt: "このまま進めますか\n(残りは 3 ファイル)",
        pendingOptions: [{ id: "1", label: "進める" }, { id: "2", label: "やめる" }],
      }),
    })]);

    const card = container.querySelector<HTMLElement>("[data-attention-fact-card]");
    expect(card?.dataset.attentionFactKind).toBe("pendingQuestion");
    expect(card?.querySelector("[data-attention-fact-prompt]")?.textContent)
      .toBe("このまま進めますか\n(残りは 3 ファイル)");
    const options = [...container.querySelectorAll("[data-attention-fact-options] li")].map((item) => item.textContent);
    expect(options).toEqual(["進める", "やめる"]);

    const chip = card?.querySelector<HTMLButtonElement>(".cmux-attention-card-session-chip");
    expect(chip?.textContent).toBe("アルファ");
    await act(async () => { chip?.click(); await Promise.resolve(); });
    expect(handlers.openSession).toHaveBeenCalledWith({ type: "pty", pty_session_id: "s-1" });
  });

  it("質問がなく 5 分しか経っていない席は、カードにしない", async () => {
    await renderAttention([source({ noUpdateMinutes: 5 })]);

    expect(container.querySelector("[data-attention-fact-card]")).toBeNull();
    expect(container.querySelector("[data-attention-section]")?.textContent).toBe("");
  });

  it("45 分 出力のない席は、経過と直前の一行を出す", async () => {
    await renderAttention([source({
      noUpdateMinutes: 45,
      brief: brief({ activityText: "テストを実行中\n2 本目" }),
    })]);

    const card = container.querySelector<HTMLElement>("[data-attention-fact-card]");
    expect(card?.dataset.attentionFactKind).toBe("noUpdate");
    expect(dashboardText(card)).toContain(dashboardStrings.attentionFactKindLabel("noUpdate", 45));
    expect(card?.querySelector(".cmux-attention-fact-detail")?.textContent).toBe("テストを実行中");
    expect(card?.textContent).not.toContain("2 本目");
  });

  it("45 分 静かな自走中の席からは、更新なしの気づきを出さない", async () => {
    await renderAttention([source({
      noUpdateMinutes: 45,
      brief: brief({ activityText: "テストを実行中\n2 本目", autonomy: { turnState: "active", openToolCount: 0, armedBackgroundCount: 0 } }),
    })]);

    const card = container.querySelector<HTMLElement>("[data-attention-fact-card]");
    expect(card).toBeNull();
    expect(container.querySelector("[data-attention-section]")?.textContent).toBe("");
  });
});

describe("一覧の行", () => {
  it("最後に言ったことを 1 行だけ出す", async () => {
    await act(async () => {
      root.render(<DashboardCardRow
        card={rowCard("ファイルを書き換えています\n2 件目")}
        selected={false}
        open={false}
        now={now}
        hideWorkspaceBadge={false}
        onSelect={() => undefined}
        onJump={() => undefined}
      />);
      await Promise.resolve();
    });

    expect(container.querySelector(".cmux-dash-row-preview")?.textContent).toBe("ファイルを書き換えています");
  });
});

describe("セッション一覧のナビ", () => {
  it("keeps list and attention navigation as named icons without visible headings", async () => {
    const openAttention = vi.fn();
    await act(async () => root.render(<DashboardSessionList
      attentionCount={0} sections={[]} mode="project" onModeChange={vi.fn()} hideWorkspaceBadge={false} selectedTabId={null} now={now}
      onSelect={vi.fn()} onJump={vi.fn()} onHoverChange={vi.fn()}
      query="" searchInputRef={createRef<HTMLInputElement>()} onQueryChange={vi.fn()}
      onListFocusChange={vi.fn()} onClose={vi.fn()} clearDoneCount={0}
      onClearDone={vi.fn()} filteredSummary={null} attentionOpen={false}
      onOpenAttention={openAttention} collapsed={false} onToggleCollapsed={vi.fn()}
    />));
    const navigation = container.querySelector(".cmux-dashboard-list-tabs")!;
    const buttons = navigation.querySelectorAll<HTMLButtonElement>("button");
    expect(buttons).toHaveLength(2);
    expect(navigation.textContent).not.toMatch(/一覧|気づき/);
    expect(buttons[0].getAttribute("aria-label")).toBe("一覧");
    expect(buttons[0].title).toBe("一覧");
    expect(buttons[0].textContent).toBe("");
    expect(buttons[1].getAttribute("aria-label")).toContain("気づき");
    expect(buttons[1].textContent).toBe("0");
    for (const button of buttons) expect(button.querySelector("svg[aria-hidden=true]")).not.toBeNull();
    await act(async () => buttons[1].click());
    expect(openAttention).toHaveBeenCalledTimes(1);
  });

  it("keeps the filtered count and total in visible text independently of accessible words", async () => {
    await act(async () => root.render(<DashboardSessionList
      attentionCount={0} sections={[]} mode="project" onModeChange={vi.fn()} hideWorkspaceBadge={false} selectedTabId={null} now={now}
      onSelect={() => undefined} onJump={() => undefined} onHoverChange={() => undefined}
      query="target" searchInputRef={createRef<HTMLInputElement>()} onQueryChange={() => undefined}
      onListFocusChange={() => undefined} onClose={() => undefined} clearDoneCount={0}
      onClearDone={() => undefined} filteredSummary={dashboardStrings.filteredSummary(2, 7)}
      attentionOpen={false} onOpenAttention={() => undefined} collapsed={false} onToggleCollapsed={() => undefined}
    />));
    const summary = container.querySelector(".cmux-dash-list-search .cmux-dashboard-count")!;
    expect(summary.textContent).toBe("2 / 7");
    expect(summary.textContent).toContain("2");
    expect(summary.textContent).toContain("7");
    expect(summary.querySelector("svg")).toBeNull();
    expect(summary.querySelector("b")?.textContent).toBe("2 / 7");
    expect(summary.getAttribute("title")).toBe(dashboardStrings.filteredSummary(2, 7));
    expect(summary.getAttribute("aria-label")).toBe(dashboardStrings.filteredSummary(2, 7));
  });

  it("報告インボックスのナビを出さない", async () => {
    await act(async () => {
      root.render(<DashboardSessionList
        attentionCount={0}
        sections={[]}
        mode="project"
        onModeChange={vi.fn()}
        hideWorkspaceBadge={false}
        selectedTabId={null}
        now={now}
        onSelect={() => undefined}
        onJump={() => undefined}
        onHoverChange={() => undefined}
        query=""
        searchInputRef={createRef<HTMLInputElement>()}
        onQueryChange={() => undefined}
        onListFocusChange={() => undefined}
        onClose={() => undefined}
        clearDoneCount={0}
        onClearDone={() => undefined}
        filteredSummary={null}
        attentionOpen={false}
        onOpenAttention={() => undefined}
        collapsed={false}
        onToggleCollapsed={() => undefined}
      />);
      await Promise.resolve();
    });

    expect(container.querySelector("[data-report-inbox-nav]")).toBeNull();
    expect(container.textContent).not.toContain("報告インボックス");
    expect(dashboardText(container.querySelector("[data-attention-nav='true']")))
      .toContain(dashboardStrings.attentionTitle);
  });
});
