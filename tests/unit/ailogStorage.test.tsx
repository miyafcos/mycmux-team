// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { IndexBadge } from "../../src/components/ailog/IndexBadge";
import { __resetAilogJobStoreForTests, useAilogJobStore } from "../../src/stores/useAilogJobStore";

afterEach(__resetAilogJobStoreForTests);

it("shows concurrent storage holds and the last searchable positions without hiding the mirror", () => {
  const status = {
    running: false, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: new Date(2026, 10, 30).getTime(),
    lastError: null, mirrorWarningCode: "ailog.mirror.warning.tier2_low_space",
    historyHold: { reason: "low" as const, sources: 2, firstPendingAt: new Date(2026, 11, 2).getTime() },
    indexHold: { reason: "low" as const, lastFinishedAt: new Date(2026, 10, 30).getTime() },
    mirrorPending: 7,
  };
  useAilogJobStore.setState((s) => ({ index: { ...s.index, status } }));
  const el = document.createElement("div");
  const root = createRoot(el);
  flushSync(() => root.render(<IndexBadge />));
  const html = el.querySelector("span")!.title;
  expect(el.textContent).toBe("空きが少ないため、取り込みを止めています");
  root.unmount();
  for (const text of ["空き容量", "履歴", "新しい会話", "検索", "2件", "11/30", "12/2", "7件", "4 GB", "11 GB"]) {
    expect(html).toContain(text);
  }
});

it("storage_r2 keeps one short chip and puts the measured volume and position in its title", () => {
  const status = {
    running: false, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: new Date(2026, 10, 30).getTime(),
    lastError: null, mirrorWarningCode: null,
    indexHold: { reason: "low" as const, lastFinishedAt: null, drive: "D", freeBytes: 1.5 * 2 ** 30 },
  };
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    useAilogJobStore.setState((s) => ({ index: { ...s.index, status } }));
    flushSync(() => root.render(<IndexBadge />));
    expect(el.textContent).toBe("空きが少ないため、取り込みを止めています");
    const chip = el.querySelector("span")!;
    expect(chip.style.whiteSpace).toBe("nowrap");
    expect(chip.title).toContain("D ドライブの空きを 4 GB 以上にすると、自動で再開します。");
    expect(chip.title).toContain("1.5 GB");
    expect(chip.title).toContain("11/30");
    expect(chip.title).toContain("検索");
  } finally { root.unmount(); }
});

it("shows the full reimport threshold and rounds even a one-byte shortfall up", () => {
  const el = document.createElement("div");
  const root = createRoot(el);
  const reimportResumeBytes = 6 * 2 ** 30;
  try {
    for (const [freeBytes, missing] of [[2 ** 30, "5.4"], [reimportResumeBytes - 1, "0.1"]] as const) {
      const status = {
        running: false, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: 0,
        lastError: null, mirrorWarningCode: null,
        indexHold: { reason: "low" as const, lastFinishedAt: null, drive: "D", freeBytes, reimportResumeBytes },
      };
      useAilogJobStore.setState((s) => ({ index: { ...s.index, status } }));
      flushSync(() => root.render(<IndexBadge />));
      const title = el.querySelector("span")!.title;
      expect(title).toContain("全記録の取り込み直し");
      expect(title).toContain("D ドライブ");
      expect(title).toContain("6.5 GB");
      expect(title).toContain(`あと ${missing} GB`);
      expect(title).not.toContain("空きを 4 GB");
    }
  } finally { root.unmount(); }
});

it("does not promise a 4 GB restart when a full reimport cannot measure its requirement", () => {
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    for (const reason of ["low", "unknown"] as const) {
      const status = {
        running: false, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: 0,
        lastError: null, mirrorWarningCode: null,
        indexHold: { reason, full: true, lastFinishedAt: null, reimportResumeBytes: null },
      };
      useAilogJobStore.setState((s) => ({ index: { ...s.index, status } }));
      flushSync(() => root.render(<IndexBadge />));
      const title = el.querySelector("span")!.title;
      expect(title).toContain("確かめられません");
      expect(title).not.toMatch(/あと |4 GB|自動で再開/);
    }
  } finally { root.unmount(); }
});

it("storage_r2 explains an unreadable volume without exposing internal retry details", () => {
  const status = {
    running: false, filesDone: 0, filesTotal: 0, sessions: 0, lastFinishedAt: 0,
    lastError: null, mirrorWarningCode: "ailog.mirror.warning.tier2_space_unknown",
    historyHold: { reason: "unknown" as const, sources: 1, firstPendingAt: new Date(2026, 11, 2).getTime() },
    mirrorPending: 3,
  };
  useAilogJobStore.setState((s) => ({ index: { ...s.index, status } }));
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    flushSync(() => root.render(<IndexBadge />));
    expect(el.textContent).toBe("空きを確かめられないため、取り込みを止めています");
    const title = el.querySelector("span")!.title;
    expect(title).toContain("保存先のディスク");
    expect(title).not.toMatch(/原本の読み直し|保存位置の記録|再確認/);
  } finally { root.unmount(); }
});

it("storage_merge names only the full-text mirror when indexing continues and gives its settings path", () => {
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    for (const reason of ["low_space", "space_unknown"]) {
      const status = {
        running: true, filesDone: 1, filesTotal: 2, sessions: 0, lastFinishedAt: 0,
        lastError: null, mirrorWarningCode: "ailog.mirror.warning.tier2_" + reason,
      };
      useAilogJobStore.setState((s) => ({ index: { ...s.index, status } }));
      flushSync(() => root.render(<IndexBadge />));
      expect(el.textContent).toBe("全文の控えの保存を止めています");
      const title = el.querySelector("span")!.title;
      expect(title.includes("設定 → 作業の補助と自動化 → 会話の記録を残す で保存先を確認してください")).toBe(reason === "space_unknown");
      expect(title).not.toContain("検索や集計に出ません");
    }
  } finally { root.unmount(); }
});
