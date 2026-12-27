// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ToastHost from "../../src/components/common/ToastHost";
import { ResumeSessionsPanel } from "../../src/components/layout/ResumeSessionsPanel";
import type { ResumeCandidate } from "../../src/lib/resumeSelection";
import { useResumeStore, type ResumePanel } from "../../src/stores/resumeStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";

const at = Date.now() - 600_000;

function row(id: string, state: ResumeCandidate["state"] = "midway"): ResumeCandidate {
  return { tabId: "tab-" + id, agentSessionId: id, title: id, workspace: "北斗学院", at, state };
}

let host: HTMLDivElement;
let root: Root;
let panel: ResumePanel;
const show = (changes: Partial<ResumePanel>) => act(() => {
  panel = { ...panel, ...changes };
  useResumeStore.setState({ panel });
});
const check = (name: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text)!;
function click(target: HTMLElement) {
  act(() => target.click());
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  panel = {
    restorePending: false, rows: [], onContinue: vi.fn(), onDismiss: vi.fn(), onClose: vi.fn(),
  };
  act(() => root.render(<ResumeSessionsPanel />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useResumeStore.setState({ panel: null });
  __resetToastStoreForTests();
});

describe("interrupted conversations", () => {
  it("moves notices beside the list only while the list is on screen", () => {
    const offset = () => document.documentElement.style.getPropertyValue("--cmux-toast-right");
    show({ restorePending: true, rows: [row("模試")] });
    expect(offset()).toBe("");
    show({ restorePending: false });
    // The list is 420px wide, 12px from the edge.
    expect(offset()).toBe("444px");
    act(() => root.render(<><ResumeSessionsPanel /><ToastHost /></>));
    act(() => { useToastStore.getState().pushToast("確認", "info"); });
    const notices = host.querySelector<HTMLElement>('[role="status"]')!.parentElement!;
    expect(notices.getAttribute("style")).toContain("var(--cmux-toast-right)");
    click(button("もう出さない"));
    expect(host.querySelector("section")).toBeNull();
    expect(offset()).toBe("");
    show({ rows: [row("別の会話")] });
    expect(offset()).not.toBe("");
    click(button("閉じる"));
    expect(offset()).toBe("");
  });

  it("shows a reloaded queue without claiming low memory or sending before a click", () => {
    const onResume = vi.fn();
    show({ rows: [{ ...row("先頭"), result: "uncertain" }, row("次")],
      progress: { kind: "paused", remainingIds: ["次"], onResume } });
    expect(host.textContent).toContain("残り 1 件");
    expect(host.textContent).not.toContain("空きメモリ");
    expect(onResume).not.toHaveBeenCalled();
    click(button("残りを続ける"));
    expect(onResume).toHaveBeenCalledOnce();
  });

  it("shows why a send stopped and locks conversations that have already resumed", () => {
    show({ rows: [{ ...row("進行"), running: true },
      { ...row("下書き"), result: "notDelivered", reason: "入力欄を確認してください" }] });
    expect(host.textContent).toContain("もう動いています");
    expect(check("進行").disabled).toBe(true);
    expect(check("下書き").disabled).toBe(false);
    expect(host.textContent).toContain("届いていない。入力欄を確認してください");
  });

  it.each(["", "・ほか2"])("hides the saved workspace placeholder in the row and tooltip with suffix %s", suffix => {
    const saved = { ...row("再開"), workspace: "作業内容未取得" + suffix };
    show({ rows: [saved] });
    expect(host.querySelector<HTMLSpanElement>("span[title]")?.title).toBe("名前未定" + suffix);
    expect(host.textContent).toContain("名前未定" + suffix);
    expect(host.innerHTML).not.toContain("作業内容未取得");
    expect(saved.workspace).toBe("作業内容未取得" + suffix);
  });

  it("shows the fixed message and optional completed replies without selecting missing or exited records", () => {
    show({ rows: [row("返事"), row("質問", "question"), row("不明", "unknown"), row("完了", "finished"),
      row("なし", "missing"), row("終了", "exited"), { ...row("処理", "background"), workCount: 2 }] });
    expect(host.textContent).toContain("再起動したので、続きをお願いします");
    expect(host.textContent).toContain("北斗学院");
    expect(host.textContent).toContain("10分前");
    expect(host.textContent).toContain("実行中の処理 2 件");
    expect(host.textContent).toContain("状態が分からない");
    expect(host.textContent).toContain("元の会話の記録が見つかりません");
    expect(check("なし").disabled).toBe(true);
    expect(check("終了")).toBeNull();
    expect(check("完了")).toBeNull();
    click(button("返事が終わっていた会話 1 件"));
    expect(check("完了").checked).toBe(false);
    for (const name of ["完了", "質問", "不明"]) click(check(name));
    click(button("選んだ 5 件を続ける"));
    expect(panel.onContinue).toHaveBeenCalledExactlyOnceWith(["返事", "処理", "質問", "不明", "完了"]);
  });

  it("allows manual selection when only stopped and finished conversations remain", () => {
    show({ rows: [row("終了", "finished"), row("停止", "stopped")] });
    expect(check("停止").checked).toBe(false);
    expect(check("終了")).toBeNull();
    expect(button("選んだ 0 件を続ける").disabled).toBe(true);
    click(button("返事が終わっていた会話 1 件"));
    expect(check("終了").checked).toBe(false);
    click(check("停止"));
    click(check("終了"));
    click(button("選んだ 2 件を続ける"));
    expect(panel.onContinue).toHaveBeenCalledExactlyOnceWith(["停止", "終了"]);
  });

  it("shows errors, limits, unknown states and questions on their own without selecting them", () => {
    for (const state of ["limit", "error", "unknown", "question"] as const) {
      show({ rows: [row(state, state)] });
      expect(check(state).checked).toBe(false);
      expect(button("選んだ 0 件を続ける").disabled).toBe(true);
    }
  });

  it("transfers a check to the child and shows the reminder for a waiting parent", () => {
    const child = { ...row("子"), delegatedByTabId: "tab-親", delegatedByAgentSessionId: "親" };
    show({ rows: [child, row("親")] });
    expect(host.textContent).toContain("親のタブが進めます");
    expect(check("子").checked).toBe(false);
    click(check("親"));
    expect(check("子").checked).toBe(true);
    show({ rows: [child, row("親", "background")] });
    expect(host.textContent).toContain("子のタブが終わったら続けてください");
  });

  it("does not select the watching parent when its child is dismissed", () => {
    const child = { ...row("子"), delegatedByTabId: "tab-親", delegatedByAgentSessionId: "親" };
    show({ rows: [row("親", "background"), child, row("別")] });
    click(host.querySelector<HTMLButtonElement>('button[aria-label="子をもう出さない"]')!);
    expect(check("子")).toBeNull();
    expect(check("親").checked).toBe(false);
    expect(host.textContent).toContain("子のタブが終わったら続けてください");
    click(button("選んだ 1 件を続ける"));
    expect(panel.onContinue).toHaveBeenCalledExactlyOnceWith(["別"]);
  });

  it("refreshes elapsed time while visible and releases the clock on close", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(at + 600_000);
      const count = vi.getTimerCount();
      show({ rows: [row("会話")] });
      expect(host.textContent).toContain("10分前");
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(host.textContent).toContain("11分前");
      click(button("閉じる"));
      expect(vi.getTimerCount()).toBe(count);
    } finally { vi.useRealTimers(); }
  });

  it("keeps manually selected children and questions checked during sending and after stopping", () => {
    const child = { ...row("子"), delegatedByTabId: "tab-親", delegatedByAgentSessionId: "親" };
    show({ rows: [row("親"), child, row("質問", "question")] });
    click(check("子"));
    click(check("質問"));
    click(button("選んだ 3 件を続ける"));
    show({ progress: { kind: "sending", remainingIds: ["親", "子", "質問"], onStop: vi.fn() } });
    expect(check("子").checked).toBe(true);
    expect(check("質問").checked).toBe(true);
    expect(host.textContent).not.toContain("親のタブが進めます");
    click(button("止める"));
    show({ progress: undefined, rows: [{ ...row("親"), result: "continued" }, child, row("質問", "question")] });
    expect(check("子").checked).toBe(true);
    expect(check("質問").checked).toBe(true);
    expect(button("選んだ 2 件を続ける")).toBeDefined();
  });

  it("does not select an in-flight failure when restoring the unsent checks", () => {
    show({ rows: [row("先頭"), row("質問", "question")],
      progress: { kind: "sending", remainingIds: ["先頭", "質問"], onStop: () => "先頭" } });
    click(button("止める"));
    show({ progress: undefined, rows: [{ ...row("先頭"), result: "notDelivered" }, row("質問", "question")] });
    expect(check("先頭").checked).toBe(false);
    expect(check("質問").checked).toBe(true);
  });

  it("says at once that it stopped while the last one is still being checked", () => {
    show({ rows: [row("先頭"), row("質問", "question")],
      progress: { kind: "sending", remainingIds: ["先頭", "質問"], stopping: true, onStop: vi.fn() } });
    expect(host.querySelector('footer [role="status"]')?.textContent).toBe("止めました。途中だった 1 件の結果を確かめています");
    expect(button("止める")).toBeUndefined();
    expect(host.textContent).not.toContain("残り");
    expect(button("閉じる")).toBeDefined();
  });

  it("shows each delivery outcome and allows only explicit retry of a known failure", () => {
    show({ rows: [{ ...row("甲"), result: "continued" }, { ...row("乙"), result: "notDelivered" },
      { ...row("丙"), result: "uncertain" }] });
    for (const text of ["続けた", "届いていない", "届いたか確かめられない"]) expect(host.textContent).toContain(text);
    expect(check("甲").disabled).toBe(true);
    expect(check("丙").disabled).toBe(true);
    expect(check("乙").checked).toBe(false);
    click(check("乙"));
    click(button("選んだ 1 件を続ける"));
    expect(panel.onContinue).toHaveBeenCalledExactlyOnceWith(["乙"]);
  });

  it("lets the user dismiss an uncertain delivery without enabling another send", () => {
    show({ rows: [{ ...row("未確認"), result: "uncertain" }, { ...row("再開済み"), result: "continued" }] });
    expect(check("未確認").disabled).toBe(true);
    expect(check("未確認").checked).toBe(false);
    expect(host.querySelector('button[aria-label="再開済みをもう出さない"]')).toBeNull();
    click(host.querySelector<HTMLButtonElement>('button[aria-label="未確認をもう出さない"]')!);
    expect(panel.onDismiss).toHaveBeenCalledExactlyOnceWith("未確認");
    expect(check("未確認")).toBeNull();
    expect(panel.onContinue).not.toHaveBeenCalled();
  });

  it("does not carry previous consent into a retry, even after a manual selection", () => {
    show({ rows: [row("質問", "question")] });
    click(check("質問"));
    click(button("選んだ 1 件を続ける"));
    show({ rows: [{ ...row("質問", "question"), result: "notDelivered" }] });
    expect(check("質問").checked).toBe(false);
    click(check("質問"));
    click(button("選んだ 1 件を続ける"));
    expect(panel.onContinue).toHaveBeenCalledTimes(2);
    expect(check("質問").checked).toBe(false);
  });

  it("offers one remaining conversation per press, even if paused before the first one", () => {
    const onContinueOne = vi.fn();
    const rows = Array.from({ length: 45 }, (_, i) => row(String(i)));
    show({ rows, progress: { kind: "memory", remainingIds: rows.map(r => r.agentSessionId), onContinueOne } });
    expect(host.textContent).toContain("残り 45 件");
    expect(host.textContent).not.toContain("選んだ 45 件を続ける");
    click(button("それでも 1 件続ける"));
    expect(onContinueOne).toHaveBeenCalledExactlyOnceWith("0");
    const onStop = vi.fn();
    show({ progress: { kind: "sending", remainingIds: rows.slice(1).map(r => r.agentSessionId), onStop } });
    expect(host.textContent).toContain("残り 44 件");
    expect(check("1").disabled).toBe(true);
    click(button("止める"));
    expect(onStop).toHaveBeenCalledOnce();
    show({ rows: [{ ...rows[0], result: "continued" }, ...rows.slice(1)],
      progress: { kind: "memory", remainingIds: ["0", "1", "2"], onContinueOne } });
    expect(host.textContent).toContain("残り 2 件");
    click(button("それでも 1 件続ける"));
    expect(onContinueOne).toHaveBeenLastCalledWith("1");
  });

  it("distinguishes dismissing one conversation from closing the list", () => {
    show({ rows: [row("甲"), row("乙")] });
    click(button("もう出さない"));
    expect(panel.onDismiss).toHaveBeenCalledExactlyOnceWith("甲");
    expect(check("甲")).toBeNull();
    expect(check("乙").checked).toBe(true);
    click(button("閉じる"));
    expect(host.textContent).toBe("");
    expect(panel.onClose).toHaveBeenCalledOnce();
    expect(panel.onDismiss).toHaveBeenCalledOnce();
  });

  it("waits for the layout choice and uses the final set of tabs without moving focus", () => {
    const input = document.createElement("input");
    document.body.append(input);
    try {
      input.focus();
      show({ restorePending: true, rows: [row("元")] });
      expect(host.textContent).toBe("");
      show({ restorePending: false, rows: [row("元"), row("復元"), { ...row("なし"), tabId: null }] });
      expect(button("選んだ 2 件を続ける")).toBeDefined();
      expect(check("復元").checked).toBe(true);
      expect(check("なし")).toBeNull();
      expect(document.activeElement).toBe(input);
    } finally { input.remove(); }
  });
});

/** A CSS length as a browser would work it out. jsdom does no layout. */
function px(css: string, viewport: number, parent = 0): number {
  const page = document.documentElement.style;
  const sum = css
    // The stylesheet's own value of the offset is 16px.
    .replace(/var\((--[\w-]+)(?:, *([^()]+))?\)/g, (_, name: string, fallback?: string) =>
      page.getPropertyValue(name) || fallback || (name === "--cmux-toast-right" ? "16px" : "unset"))
    .replaceAll("100vw", String(viewport)).replaceAll("100%", String(parent))
    .replaceAll("px", "").replaceAll("calc", "").replace(/(min|max)\(/g, "Math.$1(");
  return Function(`return (${sum})`)() as number;
}

describe("the list and the notices in one window", () => {
  const HEIGHT = 600;
  const NOTICES = 120;
  const startWidth = window.innerWidth;
  const resize = (viewport: number) => act(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: viewport });
    window.dispatchEvent(new Event("resize"));
  });
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => NOTICES });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
    resize(startWidth);
  });

  function open() {
    show({ rows: [row("会話")] });
    act(() => root.render(<><ResumeSessionsPanel /><ToastHost /></>));
    act(() => { useToastStore.getState().pushToast("確認", "info"); });
  }
  const notices = () => host.querySelector<HTMLElement>('[role="status"]')!.parentElement!;
  function noticeBox(viewport: number) {
    const style = notices().style;
    const right = viewport - px(style.right, viewport);
    const bottom = HEIGHT - px(style.bottom, viewport);
    return { left: right - px(style.width, viewport), right, top: bottom - NOTICES, bottom };
  }
  // With the sidebar closed the list's area is the whole window.
  function listBox(viewport: number) {
    const style = host.querySelector("section")!.style;
    const right = viewport - px(style.right, viewport);
    const top = px(style.top, viewport);
    const width = Math.min(px(style.width, viewport), px(style.maxWidth, viewport, viewport));
    return { left: right - width, right, top,
      bottom: top + px(style.maxHeight, viewport, HEIGHT) };
  }

  it.each([640, 699, 700, 808, 1200])("do not overlap %ipx wide", viewport => {
    resize(viewport);
    open();
    const notice = noticeBox(viewport), list = listBox(viewport);
    const apart = notice.right <= list.left || list.right <= notice.left
      || notice.bottom <= list.top || list.bottom <= notice.top;
    expect(apart, JSON.stringify({ notice, list })).toBe(true);
    expect(notice.left).toBeGreaterThanOrEqual(16);
    expect(notice.right - notice.left).toBeGreaterThanOrEqual(240);
    expect(list.bottom - list.top).toBeGreaterThanOrEqual(180);
  });

  it("follow a window that changes width, and give the height back", () => {
    resize(1200);
    open();
    expect(listBox(1200).bottom).toBe(HEIGHT - 12);
    resize(640);
    expect(listBox(640).bottom).toBeLessThan(noticeBox(640).top);
    act(() => { for (const toast of useToastStore.getState().toasts) useToastStore.getState().dismissToast(toast.id); });
    expect(listBox(640).bottom).toBe(HEIGHT - 12);
  });

  it.each([320, 640, 1200])("leave the notices where they were without the list, %ipx wide", viewport => {
    resize(viewport);
    open();
    click(button("閉じる"));
    const { left, right } = noticeBox(viewport);
    expect([viewport - right, right - left]).toEqual([16, Math.min(360, viewport - 32)]);
  });
});
