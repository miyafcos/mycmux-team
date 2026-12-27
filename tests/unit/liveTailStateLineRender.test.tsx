// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveTailList } from "../../src/components/layout/LiveTailList";
import { restartSeatWaitForTests } from "../../src/lib/seatPresentation";
import { __resetPtyReadGenerationsForTests, observePtyEpoch, replacePtyReadOwners } from "../../src/lib/ptyReadGeneration";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import type { SessionAttentionKind, SessionUiState } from "../../src/lib/ipc";
import { sampleSeat } from "../helpers/sampleSeat";
import type { Seat, SeatKind } from "../../src/lib/seat";
import { LIVE_TAIL_KINDS, LIVE_TAIL_TEST_NOW as now, liveTailFixtureScene } from "../fixtures/liveTailList";

vi.mock("../../src/lib/jumpToPaneTab", () => ({ jumpToPaneTab: vi.fn() }));
const owner = Symbol("state-line-render");
const forbidden = ["画面の読み取り", "画面を読めた", "画面を確認中", "画面を読めない", "読めない", "前の画面", "端末の最後の出力", "会話記録の最後の書き込み"];
let host: HTMLDivElement, root: Root, style: HTMLStyleElement;
let scene: ReturnType<typeof liveTailFixtureScene>;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  __resetPtyReadGenerationsForTests(); useSessionAttentionStore.getState().resetForTests();
  host = document.createElement("div"); host.dataset.cmuxThemedRoot = "true"; document.body.append(host); root = createRoot(host);
  style = document.createElement("style");
  style.textContent = readFileSync(join(__dirname, "../../src/components/layout/LiveTailList.css"), "utf8"); document.head.append(style);
  scene = liveTailFixtureScene(["progress"]);
  replacePtyReadOwners(owner, new Set(["sample-session-0"])); observePtyEpoch("sample-session-0", 17);
  attention("none", now, "idle");
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); style.remove();
  useSessionAttentionStore.getState().resetForTests(); __resetPtyReadGenerationsForTests(); vi.useRealTimers();
});
function attention(kind: SessionAttentionKind, stateSince = now - 180_000, uiState: SessionUiState = kind === "done" ? "done" : "waiting") {
  useSessionAttentionStore.setState({ attentionBySession: { "sample-session-0": {
    sessionId: "sample-session-0", sessionEpoch: 17, sessionRevision: 1, attentionId: "attention-1",
    kind, detail: null, uiState, stateSince, occurrenceOrder: 1,
  } } });
}
function seat(kind: SeatKind, over: Partial<Seat> = {}) {
  useSessionAttentionStore.setState({ seatBySession: { "sample-session-0": sampleSeat(kind, over) } });
}
async function open() {
  await act(async () => root.render(<LiveTailList {...scene} />));
  const toggle = host.querySelector<HTMLButtonElement>(".live-tail-idle");
  if (toggle?.getAttribute("aria-expanded") === "false") await act(async () => toggle.click());
  const row = host.querySelector<HTMLButtonElement>(".live-tail-row")!;
  await act(async () => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  return { row, popup: host.querySelector<HTMLElement>('[role="tooltip"]')! };
}

describe("live-tail state-line rendering", () => {
  it.each([
    ["needs_answer", "waiting", "要回答", "var(--cmux-live-tail-waiting)"],
    ["limit", "stopped", "利用上限", "var(--cmux-live-tail-error)"],
    ["error", "stopped", "エラー", "var(--cmux-live-tail-error)"],
  ] as const)("renders the %s seat with its badge and popup words", async (kind, tone, words, color) => {
    seat(kind);
    const { row, popup } = await open();
    expect(row.dataset.tone).toBe(tone); expect(popup.dataset.tone).toBe(tone);
    expect(row.querySelector(".live-tail-badge")?.textContent).toBe(words);
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe(words);
    expect(getComputedStyle(row).getPropertyValue("--live-tail-color")).toBe(color);
    expect(getComputedStyle(popup).getPropertyValue("--live-tail-color")).toBe(color);
  });
  it("shows a cut in an unopened workspace before there is a terminal to read", async () => {
    __resetPtyReadGenerationsForTests();
    useSessionAttentionStore.setState({ attentionBySession: {} });
    scene = liveTailFixtureScene(["unreadable"]);
    seat("cut", { since: now - 720_000 });
    const { row, popup } = await open();
    expect(row.dataset.tone).toBe("stopped");
    expect(row.querySelector(".live-tail-badge")?.textContent).toBe("途中で停止");
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe("途中で停止 · 12分前");
  });
  it("keeps the badge across a terminal change until the backend clears the seat", async () => {
    seat("error");
    const { row, popup } = await open();
    expect(row.querySelector(".live-tail-badge")?.textContent).toBe("エラー");
    expect(popup.textContent).toContain("失敗して止まっています");
    await act(async () => observePtyEpoch("sample-session-0", 18));
    expect(row.querySelector(".live-tail-badge")?.textContent).toBe("エラー");
    await act(async () => { useSessionAttentionStore.setState({ seatBySession: {} }); });
    expect(row.querySelector(".live-tail-badge")).toBeNull();
    expect(popup.textContent).not.toContain("エラー");
    expect(popup.textContent).not.toContain("失敗して止まっています");
    expect(row.dataset.tone).toBe("neutral");
    expect(popup.dataset.tone).toBe("neutral");
  });
  it("folds a quiet row when the backend replaces the error seat", async () => {
    scene = liveTailFixtureScene(["idle"]);
    scene.targets[0].status = "waiting";
    seat("error");
    await act(async () => root.render(<LiveTailList {...scene} />));
    expect(host.querySelector(".live-tail-badge")?.textContent).toBe("エラー");
    await act(async () => observePtyEpoch("sample-session-0", 18));
    expect(host.querySelector(".live-tail-badge")?.textContent).toBe("エラー");
    await act(async () => seat("idle"));
    expect(host.querySelector(".live-tail-row")).toBeNull();
    expect(host.textContent).toContain("ほか 入力待ち 1");
  });
  it("renders a reply that ended 12 minutes ago without a badge", async () => {
    seat("ended", { turn_ended_at: now - 720_000 });
    const { row, popup } = await open();
    expect(row.querySelector(".live-tail-badge")).toBeNull();
    expect(row.dataset.tone).toBe("neutral"); expect(popup.dataset.tone).toBe("neutral");
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe("返答終了 · 12分前");
  });
  it.each(["frozen", "stale", "error"] as const)("badges nothing for a %s screen when the seat is working", async kind => {
    scene = liveTailFixtureScene([kind]); seat("working");
    const { row, popup } = await open();
    expect(row.dataset.fact).toBe(kind); expect(popup.dataset.fact).toBe(kind);
    expect(row.querySelector(".live-tail-badge")).toBeNull();
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe("作業中");
  });
  it("omits the state element while the first value is still on the way", async () => {
    restartSeatWaitForTests(now);
    scene = liveTailFixtureScene(["unreadable"]);
    const { row, popup } = await open();
    expect(popup.querySelector(".live-tail-fact")).toBeNull();
    expect(row.dataset.tone).toBe("neutral"); expect(row.querySelector(".live-tail-badge")).toBeNull();
  });
  it("dims previous screen rows while keeping the current attention and summary", async () => {
    attention("input"); seat("needs_answer");
    const entry = scene.entries["sample-session-0"]; entry.attentionKey = null;
    const { row, popup } = await open();
    expect(popup.querySelector(".live-tail-popup-rows--previous")?.textContent).toBe(entry.evidence.observation.crop.rows.join(""));
    expect(getComputedStyle(popup.querySelector(".live-tail-popup-rows")!).opacity).toBe("0.55");
    expect(row.querySelector(".live-tail-line")?.textContent).toBe(entry.evidence.observation.crop.marker);
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe("要回答");
    expect(popup.textContent).not.toContain("前の画面");
  });
  it.each(LIVE_TAIL_KINDS)("R1-R6 never expose acquisition diagnostics for %s with any status or attention", async kind => {
    for (const status of ["working", "waiting", "idle", "unknown"] as const) {
      for (const attentionKind of [null, "none", "input", "approval", "rate_limited", "error", "done"] as const) {
        await act(async () => root.render(null));
        scene = liveTailFixtureScene([kind]); scene.targets[0].status = status;
        if (attentionKind) attention(attentionKind, now - 180_000, status);
        else useSessionAttentionStore.setState({ attentionBySession: {} });
        const { row, popup } = await open();
        for (const text of forbidden) {
          expect(row.textContent, `${kind}/${status}/${attentionKind}/row`).not.toContain(text);
          expect(popup.textContent, `${kind}/${status}/${attentionKind}/popup`).not.toContain(text);
        }
        expect(popup.querySelector(".live-tail-evidence")).toBeNull();
      }
    }
  });
  it("follows a changed seat without a parent prop change or timer tick", async () => {
    seat("needs_answer"); const { row, popup } = await open();
    await act(async () => seat("limit"));
    expect(row.querySelector(".live-tail-badge")?.textContent).toBe("利用上限");
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe("利用上限");
    await act(async () => seat("working"));
    expect(row.querySelector(".live-tail-badge")).toBeNull();
    expect(popup.querySelector(".live-tail-fact")?.textContent).toBe("作業中");
    expect(Date.now()).toBe(now);
  });
});
