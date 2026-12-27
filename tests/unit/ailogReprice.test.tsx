// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { IndexBadge } from "../../src/components/ailog/IndexBadge";
import { RepriceStatus } from "../../src/components/ailog/RepriceStatus";
import type { IndexStatus } from "../../src/lib/ailog";
import { __resetAilogStoreForTests, useAilogStore } from "../../src/stores/ailogStore";
import { __resetAilogJobStoreForTests, useAilogJobStore } from "../../src/stores/useAilogJobStore";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

const host = document.createElement("div");
const reload = vi.fn();
let root: ReturnType<typeof createRoot>;
let status: IndexStatus;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(host);
  reload.mockReset();
  status = {
    running: false, filesDone: 0, filesTotal: 0, sessions: 1, lastFinishedAt: 1,
    lastError: null, mirrorWarningCode: null, reprice: null,
  };
  invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "ailog_index_status") return { ...status };
    if (command === "ailog_reprice_now") { status.reprice = "running"; return; }
    throw new Error("Unexpected command");
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  __resetAilogJobStoreForTests();
  __resetAilogStoreForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount() {
  await act(async () => {
    await useAilogJobStore.getState().refreshIndexStatus();
    root.render(<><IndexBadge /><RepriceStatus onDone={reload} /></>);
  });
}

it("follows startup, a memory hold, manual resume and one refresh without an import", async () => {
  await mount();
  expect(host.textContent).toBe("");
  status.reprice = "waiting";
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(host.textContent).toContain("空きメモリが増えたら続けます");
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("今すぐ計算し直す");
  await act(async () => button.click());
  expect(invoke).toHaveBeenCalledWith("ailog_reprice_now");
  expect(host.textContent).toContain("費用を計算し直しています");
  expect(host.querySelector("button")).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  status.reprice = "done";
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(host.textContent).toBe("");
  expect(reload).toHaveBeenCalledOnce();
  invoke.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps import progress visible and detects completion from another window", async () => {
  status.running = true;
  status.reprice = "waiting";
  await mount();
  expect(host.textContent).toContain("ファイルを確認中");
  expect(host.textContent).toContain("空きメモリが増えたら続けます");
  invoke.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(invoke).not.toHaveBeenCalled();
  status.reprice = "done";
  await act(async () => { await useAilogJobStore.getState().refreshIndexStatus(); });
  expect(host.textContent).toContain("ファイルを確認中");
  expect(host.querySelector("button")).toBeNull();
  expect(reload).toHaveBeenCalledOnce();
});

it("keeps the transcript and shares the final report refresh when both jobs finish together", async () => {
  status.running = true;
  status.reprice = "running";
  await mount();
  const detailKey = { kind: "codex", sessionId: "one" };
  const transcript = { messages: [], truncated: false, omittedCount: 0 };
  useAilogStore.setState({ detailKey, transcript });
  const updated = { session: { ...detailKey, costUsd: 1 } };
  invoke.mockClear().mockResolvedValueOnce(updated);
  await act(async () => {
    useAilogJobStore.setState(({ index }) => ({
      index: { ...index, status: { ...status, running: false, reprice: "done" } },
    }));
  });
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["ailog_session_detail"]);
  expect(useAilogStore.getState().detail).toEqual(updated);
  expect(useAilogStore.getState().transcript).toBe(transcript);
  expect(reload).not.toHaveBeenCalled();
});

it("allows retry without revealing a rejected request or starting an import", async () => {
  status.reprice = "failed";
  await mount();
  invoke.mockRejectedValueOnce(new Error("private detail"));
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("費用を計算し直せませんでした");
  expect(host.textContent).not.toContain("private detail");
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("費用を計算し直しています");
  expect(invoke.mock.calls.map(([command]) => command)).not.toContain("ailog_index_start");
});
