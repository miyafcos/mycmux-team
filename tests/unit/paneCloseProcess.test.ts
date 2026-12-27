import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { confirmPaneClose } from "../../src/lib/paneCloseConfirmation";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import type { Pane } from "../../src/types";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), confirm: vi.fn(async () => false) }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: mocks.invoke }));
vi.mock("../../src/lib/appConfirmation", () => ({ confirm: mocks.confirm, cancelAppConfirmations: vi.fn() }));

const tab = { id: "t", sessionId: "shell", agentId: "shell", label: "bash" };
const pane: Pane = { id: "p", sessionId: "shell", agentId: "shell", activeTabId: tab.id, tabs: [tab] };
const running = () => ({
  session_id: "shell", session_epoch: 8, process_name: "PING.EXE", process_status: "working", observed_at: Date.now(),
});

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.confirm.mockClear();
  usePaneMetadataStore.setState({ metadata: { shell: { processIsShell: true } }, volatileMetadata: { shell: { ptyAlive: true } } });
});

afterEach(() => {
  vi.useRealTimers();
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
});

it.each(["tab", "pane"] as const)("asks before stopping a command started between monitor ticks in a %s", async scope => {
  mocks.invoke.mockImplementation(async () => ({ shell: running() }));
  await expect(confirmPaneClose([pane], scope)).resolves.toBe(false);
  expect(mocks.invoke).toHaveBeenCalledWith("get_pty_metadata_snapshot", { refreshProcessFor: ["shell"] });
  expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining("稼働中"), expect.anything());
  expect(usePaneMetadataStore.getState().metadata.shell.processIsShell).toBe(true);
});

it("checks each requested shell against the observation time in Unix milliseconds", async () => {
  vi.useFakeTimers();
  const now = 1_798_188_930_123;
  vi.setSystemTime(now);
  const tabs = [tab, { ...tab, id: "second", sessionId: "second" }];
  const idle = { ...running(), process_name: "bash.exe", process_status: "idle" };
  const busy = { ...running(), session_id: "second", session_epoch: 9, process_status_at: now - 9_000 };
  mocks.invoke.mockResolvedValueOnce({ shell: idle, second: { ...busy, observed_at: Math.floor(now / 1000) } })
    .mockResolvedValueOnce({ shell: idle, second: { ...busy, observed_at: now } });

  await expect(confirmPaneClose([{ ...pane, tabs }], "pane")).resolves.toBe(true);
  expect(mocks.confirm).not.toHaveBeenCalled();
  await expect(confirmPaneClose([{ ...pane, tabs }], "pane")).resolves.toBe(false);
  expect(mocks.invoke).toHaveBeenLastCalledWith("get_pty_metadata_snapshot", { refreshProcessFor: ["shell", "second"] });
  expect(mocks.confirm).toHaveBeenCalledWith(expect.stringContaining("稼働中のタブが 1 個"), expect.anything());
});

it("bounds a whole close to one process query, and skips inactive and nonterminal tabs", async () => {
  vi.useFakeTimers();
  usePaneMetadataStore.setState({ volatileMetadata: { dead: { ptyAlive: false } } });
  const tabs: Pane["tabs"] = [
    tab, { ...tab, id: "other", sessionId: "other" },
    { ...tab, id: "dead", sessionId: "dead" },
    { ...tab, id: "web", sessionId: "web", type: "web" },
    { ...tab, id: "new", sessionId: "new", lifecycle: "declared" },
  ];
  mocks.invoke.mockReturnValue(new Promise(() => {}));
  const result = confirmPaneClose([{ ...pane, tabs }], "pane");
  await vi.advanceTimersByTimeAsync(200);
  await expect(result).resolves.toBe(true);
  expect(mocks.invoke).toHaveBeenCalledOnce();
  expect(mocks.invoke).toHaveBeenCalledWith("get_pty_metadata_snapshot", { refreshProcessFor: ["shell", "other"] });
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("falls back on errors, old observations, missing data and a different terminal owner", async () => {
  mocks.invoke.mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce({ shell: { ...running(), observed_at: Date.now() - 10_000 } })
    .mockResolvedValueOnce({})
    .mockImplementationOnce(async () => ({ shell: { ...running(), session_id: "another" } }));
  for (let i = 0; i < 4; i++) await expect(confirmPaneClose([pane], "tab")).resolves.toBe(true);
  publishCodexRestoreNoticeEpoch("reused", 9);
  mocks.invoke.mockImplementationOnce(async () => ({ reused: { ...running(), session_id: "reused" } }));
  await expect(confirmPaneClose([{ ...pane, tabs: [{ ...tab, sessionId: "reused" }] }], "tab")).resolves.toBe(true);
  expect(mocks.confirm).not.toHaveBeenCalled();
});
