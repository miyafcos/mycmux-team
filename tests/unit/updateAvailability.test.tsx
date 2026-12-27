// @vitest-environment jsdom
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  downloadAndInstall: vi.fn(),
  relaunch: vi.fn(),
  invoke: vi.fn(),
  prepareDrafts: vi.fn(),
  pushToast: vi.fn(),
  close: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<object>(),
  invoke: mocks.invoke,
  Channel: class {},
}));
vi.mock("../../src/components/feedback/FeedbackDestinationSection", () => ({
  FeedbackDestinationSection: () => null,
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: mocks.pushToast }) },
}));

let updater: typeof import("../../src/lib/forcedAutoUpdater");
let context: typeof import("../../src/lib/windowContext");
let availability: typeof import("../../src/stores/updateAvailabilityStore").useUpdateAvailabilityStore;
let scheduler: typeof import("../../src/lib/updateAvailabilityScheduler");
let UpdateButton: typeof import("../../src/components/layout/UpdateButton").UpdateButton;
let AppInfoTab: typeof import("../../src/components/settings/tabs/AppInfoTab").AppInfoTab;
let host: HTMLDivElement;
let root: Root;
let stops: Array<() => void>;

const label = "v1.1.0 に更新できます";
const warning = "更新すると mycmux を再起動します。タブは開き直されますが、動いている作業は止まります。入力欄の書きかけは消えます。保存していない資料の変更がある場合は、破棄するかどうかを確認します。";
const failure = "更新できませんでした。時間をおいてもう一度押してください。";

function update() {
  return { version: "1.1.0", currentVersion: "1.0.0",
    downloadAndInstall: mocks.downloadAndInstall, close: mocks.close };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function mount(node: ReactNode) {
  await act(async () => root.render(node));
}
function mark() {
  return host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}
function button(text: string) {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text);
  expect(found, text).toBeDefined();
  return found!;
}
async function click(text: string) {
  await act(async () => button(text).click());
}
async function discover() {
  await act(async () => { await updater.runUpdateCheck({ source: "manual" }); });
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
async function start() {
  await act(async () => { stops.push(scheduler.startAutomaticUpdateChecks()); });
}
async function event(name: "online" | "visibilitychange" | "focus") {
  await act(async () => {
    (name === "visibilitychange" ? document : window).dispatchEvent(new Event(name));
  });
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.removeItem("mycmux.lastUpdateCheck");
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => window.setTimeout(() => callback(performance.now()), 16));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => window.clearTimeout(frame));
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("DEV", false);
  vi.stubGlobal("__MYCMUX_RELEASE_NOTES__", { version: "1.0.0", body: "" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.check.mockResolvedValue(update());
  let pending: { version: string; currentVersion: string } | null = null;
  mocks.prepareDrafts.mockImplementation(approved => ({ attempt: approved ? 2 : 1, dirty: false }));
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command !== "update_restart_pending") return null;
    const request = args?.request;
    if (request?.kind === "checkDrafts" || request?.kind === "prepareRestart") {
      return mocks.prepareDrafts(request.approvedAttempt);
    }
    if (!pending && request?.kind === "install") {
      await mocks.downloadAndInstall();
      pending = { version: request.version, currentVersion: "1.0.0" };
    }
    return pending;
  });
  mocks.downloadAndInstall.mockResolvedValue(undefined);
  mocks.relaunch.mockResolvedValue(undefined);
  mocks.close.mockResolvedValue(undefined);
  context = await import("../../src/lib/windowContext");
  context.setWindowRole(true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  stops = [];
  updater = await import("../../src/lib/forcedAutoUpdater");
  availability = (await import("../../src/stores/updateAvailabilityStore")).useUpdateAvailabilityStore;
  scheduler = await import("../../src/lib/updateAvailabilityScheduler");
  UpdateButton = (await import("../../src/components/layout/UpdateButton")).UpdateButton;
  AppInfoTab = (await import("../../src/components/settings/tabs/AppInfoTab")).AppInfoTab;
});
afterEach(async () => {
  stops.forEach((stop) => stop());
  await act(async () => { root.unmount(); context.setWindowRole(false); });
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("update mark and confirmation", () => {
  it("renders nothing, including a wrapper, when no update is available", async () => {
    await mount(createElement(UpdateButton, { testProfile: null }));
    expect(host.childNodes).toHaveLength(0);
    mocks.check.mockResolvedValue(null);
    await discover();
    expect(host.childNodes).toHaveLength(0);
    expect(availability.getState().state).toBe("none");
  });

  it("keeps the update handle private and renders the blue download mark and shared copy", async () => {
    await mount(createElement(UpdateButton, { testProfile: null }));
    await discover();
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(availability.getState()).toEqual({
      state: "available", version: "1.1.0", currentVersion: "1.0.0", message: "",
    });
    expect(mark()?.title).toBe(label);
    expect(mark()?.style.color).toBe("var(--cmux-accent)");
    expect(mark()?.querySelector("svg")?.getAttribute("stroke-width")).toBe("2");
    await act(async () => mark()?.click());
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("mycmux を更新");
    expect(dialog?.textContent).toContain("v1.0.0 → v1.1.0");
    expect(dialog?.textContent).toContain(warning);
    expect(button("更新して再起動").disabled).toBe(false);
    expect(button("あとで")).toBeDefined();
  });

  it.each(["later", "escape", "outside"] as const)("closes with %s and leaves the mark available", async (gesture) => {
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    await act(async () => mark()?.click());
    expect(mark()?.getAttribute("aria-expanded")).toBe("true");
    if (gesture === "later") await click("あとで");
    if (gesture === "escape") {
      await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect(document.activeElement).toBe(mark());
    }
    if (gesture === "outside") {
      await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    }
    expect(mark()?.getAttribute("aria-expanded")).toBe("false");
    await advance(121);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(mark()).not.toBeNull();
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("0912-010 waits for explicit discard in every window before installing", async () => {
    mocks.prepareDrafts.mockResolvedValueOnce({ attempt: 7, dirty: true });
    await discover();
    const task = updater.installAvailableUpdate();
    await act(async () => {});
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("すべてのウィンドウ");
    expect(document.activeElement?.textContent).toBe("戻って保存する");
    dialog?.querySelectorAll("button")[1].click();
    expect(await task).toMatchObject({ phase: "ready", updateInstalled: true });
    expect(mocks.invoke).toHaveBeenCalledWith("update_restart_pending", {
      request: { kind: "install", version: "1.1.0", approvedAttempt: 7 },
    });
    expect(mocks.prepareDrafts.mock.calls).toEqual([[undefined], [7]]);
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("0912-010 returns to save without installing, then asks again on the next click", async () => {
    mocks.prepareDrafts.mockResolvedValue({ attempt: 3, dirty: true });
    await discover();
    for (let click = 0; click < 2; click++) {
      const task = updater.installAvailableUpdate();
      await act(async () => {});
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(await task).toMatchObject({ skipped: true, updateInstalled: false });
      expect(availability.getState().state).toBe("available");
    }
    expect(mocks.prepareDrafts).toHaveBeenCalledTimes(2);
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });

  it("keeps the update available after returning from an unconfirmed layout save", async () => {
    await discover();
    mocks.downloadAndInstall.mockRejectedValueOnce("update_save_cancelled");
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "skipped", updateInstalled: false });
    expect(availability.getState()).toMatchObject({ state: "available", version: "1.1.0", message: "" });
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "ready", updateInstalled: true });
    expect(mocks.downloadAndInstall).toHaveBeenCalledTimes(2);
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("lets the user return from an unsaved restart and retry without reinstalling", async () => {
    await discover();
    mocks.prepareDrafts.mockResolvedValueOnce({ attempt: 1, dirty: false })
      .mockRejectedValueOnce("update_save_cancelled");
    expect(await updater.installAvailableUpdate()).toMatchObject({ skipped: true, updateInstalled: true });
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(availability.getState().message).toContain("再起動");
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "ready", updateInstalled: true });
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("0912-010 refuses a missing window response and allows a fresh check", async () => {
    mocks.prepareDrafts.mockRejectedValueOnce("update_drafts_unconfirmed");
    await discover();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "error", updateInstalled: false });
    expect(availability.getState().message).toContain("資料");
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "ready" });
  });

  it("0912-010 stops before install when download-time edits invalidate the approval", async () => {
    mocks.downloadAndInstall.mockRejectedValueOnce("update_drafts_changed");
    await discover();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "error", updateInstalled: false });
    expect(availability.getState().message).toContain("更新を見送りました");
    expect(mocks.prepareDrafts).toHaveBeenCalledOnce();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "ready", updateInstalled: true });
  });

  it("starts the restart hold timeout after the user answers the save question", async () => {
    await discover();
    mocks.prepareDrafts.mockResolvedValueOnce({ attempt: 1, dirty: false }).mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 31_000);
      return { attempt: 2, dirty: false, heldAt: Date.now() };
    });
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "ready", updateInstalled: true });
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("0912-010 never relaunches on an expired reply and releases only that hold", async () => {
    await discover();
    mocks.prepareDrafts.mockResolvedValueOnce({ attempt: 41, dirty: false }).mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 31_000);
      return { attempt: 43, dirty: false };
    });
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "error", updateInstalled: true });
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("update_restart_pending", {
      request: { kind: "releaseRestart", attempt: 43 },
    });
  });

  it("0912-010 rechecks after install and asks before a pending restart without reinstalling", async () => {
    mocks.prepareDrafts.mockResolvedValueOnce({ attempt: 1, dirty: false })
      .mockRejectedValueOnce("update_drafts_changed")
      .mockResolvedValueOnce({ attempt: 4, dirty: true });
    await discover();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "error", updateInstalled: true });
    expect(availability.getState().message).toContain("資料");
    expect(mocks.relaunch).not.toHaveBeenCalled();
    const retry = updater.installAvailableUpdate();
    await act(async () => {});
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("再起動");
    document.querySelector<HTMLButtonElement>('[role="dialog"] button')?.click();
    expect(await retry).toMatchObject({ skipped: true, updateInstalled: true });
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "ready" });
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("0912-010 releases the restart hold on failure or a change of leader", async () => {
    await discover();
    mocks.relaunch.mockRejectedValueOnce(new Error("restart failed"));
    expect(await updater.installAvailableUpdate()).toMatchObject({ phase: "error", updateInstalled: true });
    expect(mocks.invoke).toHaveBeenCalledWith("update_restart_pending", {
      request: { kind: "releaseRestart", attempt: 2 },
    });
    mocks.prepareDrafts.mockResolvedValueOnce({ attempt: 3, dirty: false })
      .mockImplementationOnce(() => {
        context.setWindowRole(false);
        return { attempt: 4, dirty: false };
      });
    expect(await updater.installAvailableUpdate()).toMatchObject({ skipped: true, updateInstalled: true });
    expect(mocks.invoke).toHaveBeenCalledWith("update_restart_pending", {
      request: { kind: "releaseRestart", attempt: 4 },
    });
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("downloads once for repeated confirmation and relaunches only after download finishes", async () => {
    const download = deferred<void>();
    mocks.downloadAndInstall.mockReturnValue(download.promise);
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    await act(async () => mark()?.click());
    await act(async () => {
      button("更新して再起動").click();
      button("更新して再起動").click();
    });
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(button("更新して再起動").disabled).toBe(true);
    expect(host.textContent).toContain("v1.1.0 を取得しています…");
    await act(async () => download.resolve());
    expect(mocks.relaunch).toHaveBeenCalledOnce();
    expect(mocks.downloadAndInstall.mock.invocationCallOrder[0]).toBeLessThan(mocks.relaunch.mock.invocationCallOrder[0]);
  });

  it("shows a download failure, retains the mark and handle, and allows retry", async () => {
    mocks.downloadAndInstall.mockRejectedValueOnce(new Error("offline"));
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    await act(async () => mark()?.click());
    await click("更新して再起動");
    expect(host.textContent).toContain(failure);
    expect(availability.getState().message).toBe(failure);
    expect(availability.getState().state).toBe("error");
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(mark()).not.toBeNull();
    expect(button("更新して再起動").disabled).toBe(false);
    await click("更新して再起動");
    expect(mocks.downloadAndInstall).toHaveBeenCalledTimes(2);
    expect(mocks.check).toHaveBeenCalledOnce();
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("reports that installation succeeded while the restart can be retried", async () => {
    mocks.relaunch.mockRejectedValueOnce(new Error("restart failed"));
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    await act(async () => mark()?.click());
    await click("更新して再起動");
    expect(host.textContent).toContain("v1.1.0 の更新は完了しました。もう一度押すと再起動します。");
    expect(button("更新して再起動").disabled).toBe(false);
    expect(mark()).not.toBeNull();
  });

  it("does not start installation after the window loses its role", async () => {
    await discover();
    context.setWindowRole(false);
    await updater.installAvailableUpdate();
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });

  it("rechecks the TEST guard before installation", async () => {
    await discover();
    mocks.invoke.mockResolvedValue("test");
    await updater.installAvailableUpdate();
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("does not replace an in-flight installation with a new check", async () => {
    const download = deferred<void>();
    mocks.downloadAndInstall.mockReturnValue(download.promise);
    await discover();
    const installation = updater.installAvailableUpdate();
    await act(async () => {});
    const checking = updater.runUpdateCheck({ source: "manual" });
    expect(mocks.check).toHaveBeenCalledOnce();
    download.resolve();
    await Promise.all([installation, checking]);
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
  });

  it("ends the settings check even if a separate installation is waiting for draft confirmation", async () => {
    await discover();
    const drafts = deferred<{ attempt: number; dirty: boolean }>();
    mocks.prepareDrafts.mockReturnValueOnce(drafts.promise);
    const installation = updater.installAvailableUpdate();
    await act(async () => {});
    await mount(createElement(AppInfoTab));
    await click("更新を確認");
    await advance(30_000);
    expect(button("更新を確認").disabled).toBe(false);
    expect(host.textContent).toContain("更新の確認に失敗しました");
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.check).toHaveBeenCalledOnce();
    await act(async () => {
      drafts.resolve({ attempt: 1, dirty: false });
      await installation;
    });
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
  });

  it("disposes the old handle when the feed no longer reports an update", async () => {
    await discover();
    mocks.check.mockResolvedValue(null);
    await discover();
    expect(availability.getState().state).toBe("none");
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("does not publish a check that finishes after losing the role", async () => {
    const checking = deferred<ReturnType<typeof update>>();
    mocks.check.mockReturnValue(checking.promise);
    const task = updater.runUpdateCheck({ source: "manual" });
    await act(async () => {});
    context.setWindowRole(false);
    checking.resolve(update());
    await task;
    expect(availability.getState().state).toBe("none");
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping checks into one request", async () => {
    const checking = deferred<ReturnType<typeof update>>();
    mocks.check.mockReturnValue(checking.promise);
    const a = updater.runUpdateCheck({ source: "manual" });
    const b = updater.runUpdateCheck({ source: "manual" });
    await act(async () => {});
    expect(mocks.check).toHaveBeenCalledOnce();
    checking.resolve(update());
    await Promise.all([a, b]);
  });
});

describe("automatic discovery", () => {
  it("checks at 30 seconds and leaves time for a slow response within 15 minutes", async () => {
    await start();
    await advance(29_999);
    expect(mocks.check).not.toHaveBeenCalled();
    await advance(1);
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(15 * 60_000 - 30_000 - 1);
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(1);
    expect(mocks.check).toHaveBeenCalledTimes(2);
    stops.forEach((stop) => stop());
    await advance(120 * 60_000);
    await event("online");
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("throttles online and visible resumes for five minutes and ignores hidden resumes", async () => {
    await start();
    await advance(30_000);
    await advance(4 * 60_000 + 55_000);
    await event("online");
    await event("visibilitychange");
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(5_001);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await event("visibilitychange");
    expect(mocks.check).toHaveBeenCalledOnce();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await event("visibilitychange");
    expect(mocks.check).toHaveBeenCalledTimes(2);
    await event("online");
    expect(mocks.check).toHaveBeenCalledTimes(2);
    await advance(5 * 60_000 + 1);
    await event("online");
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("keeps the last check unchanged when focus returns during a long download", async () => {
    await start();
    await advance(30_000);
    const last = scheduler.useLastUpdateCheck.getState().last;
    expect(last?.phase).toBe("available");
    const download = deferred<void>();
    mocks.downloadAndInstall.mockReturnValueOnce(download.promise);
    const installation = updater.installAvailableUpdate();
    await act(async () => {});
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();

    await event("focus");
    await advance(30_000);
    expect(scheduler.useLastUpdateCheck.getState().last).toBe(last);
    expect(availability.getState().state).toBe("installing");
    download.resolve();
    expect((await installation).phase).toBe("ready");
    await advance(5 * 60_000);
    expect(scheduler.useLastUpdateCheck.getState().last).toBe(last);
    expect(mocks.check).toHaveBeenCalledOnce();
  });

  it("checks on focus after five minutes, including after a manual check, and stops on role loss", async () => {
    await start();
    await advance(30_000);
    await advance(60_000);
    await discover();
    await advance(5 * 60_000);
    await event("focus");
    expect(mocks.check).toHaveBeenCalledTimes(2);
    await advance(1);
    await event("focus");
    await event("visibilitychange");
    expect(mocks.check).toHaveBeenCalledTimes(3);
    const remove = vi.spyOn(window, "removeEventListener");
    await act(async () => context.setWindowRole(false));
    expect(remove).toHaveBeenCalledWith("focus", expect.any(Function));
    await advance(6 * 60_000);
    await event("focus");
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("shows the update button by the deadline even for a slow discovery", async () => {
    await mount(createElement(UpdateButton, { testProfile: null }));
    mocks.check.mockResolvedValueOnce(null).mockImplementationOnce(() =>
      new Promise((resolve) => setTimeout(() => resolve(update()), 29_999)));
    await start();
    await advance(30_000);
    expect(mark()).toBeNull();
    await advance(15 * 60_000);
    expect(mark()).not.toBeNull();
  });

  it("does not throttle an explicit settings check", async () => {
    await start();
    await advance(30_000);
    await discover();
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("keeps automatic failures off the title bar and retries five minutes later", async () => {
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await mount(createElement(UpdateButton, { testProfile: null }));
    await start();
    await advance(30_000);
    expect(host.childNodes).toHaveLength(0);
    expect(availability.getState()).toMatchObject({ state: "none", message: "" });
    await advance(5 * 60_000 - 1);
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(1);
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(mark()).not.toBeNull();
  });

  it("times out a stalled check, retries and closes a late handle without replacing newer results", async () => {
    const stalled = deferred<ReturnType<typeof update>>();
    const close = vi.fn(async () => {});
    mocks.check.mockReturnValueOnce(stalled.promise);
    await start();
    await advance(30_000);
    expect(mocks.check).toHaveBeenCalledWith({ timeout: 30_000 });
    await mount(createElement(AppInfoTab));
    await click("更新を確認");
    await advance(29_999);
    expect(button("更新を確認").disabled).toBe(true);
    await advance(1);
    expect(button("更新を確認").disabled).toBe(false);
    expect(host.textContent).toContain("更新の確認に失敗しました");
    expect(mocks.pushToast).not.toHaveBeenCalled();
    await advance(5 * 60_000 - 1);
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(1);
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain("更新の確認に失敗しました");
    await act(async () => { stalled.resolve({ ...update(), version: "1.0.1", close }); });
    expect(close).toHaveBeenCalledOnce();
    expect(availability.getState().version).toBe("1.1.0");
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it.each(["profile", "pending", "feed"])("ends a manual check after 30 seconds even with a stalled %s", async (stage) => {
    await mount(createElement(AppInfoTab));
    const stalled = deferred<null>();
    if (stage === "profile") mocks.invoke.mockReturnValueOnce(stalled.promise);
    if (stage === "pending") mocks.invoke.mockResolvedValueOnce(null).mockReturnValueOnce(stalled.promise);
    if (stage === "feed") mocks.check.mockReturnValueOnce(stalled.promise);
    await click("更新を確認");
    await advance(30_000);
    expect(button("更新を確認").disabled).toBe(false);
    expect(host.textContent).toContain("更新の確認に失敗しました");
    expect(mocks.pushToast).not.toHaveBeenCalled();
    await click("更新を確認");
    expect(host.textContent).not.toContain("更新の確認に失敗しました");
    expect(availability.getState().version).toBe("1.1.0");
    await act(async () => { stalled.resolve(null); });
    expect(mocks.check).toHaveBeenCalledTimes(stage === "feed" ? 2 : 1);
    expect(availability.getState().version).toBe("1.1.0");
  });

  it("ignores a restart record that arrives after its check timed out", async () => {
    const stalled = deferred<{ version: string; currentVersion: string }>();
    mocks.invoke.mockResolvedValueOnce(null).mockReturnValueOnce(stalled.promise);
    const first = updater.runUpdateCheck();
    await advance(30_000);
    expect((await first).phase).toBe("error");
    stalled.resolve({ version: "1.0.1", currentVersion: "1.0.0" });
    await discover();
    expect(availability.getState()).toMatchObject({ state: "available", version: "1.1.0" });
  });

  const shortTime = () => {
    const now = new Date();
    return `今日 ${now.getHours()}:${String(now.getMinutes()).padStart(2, "0")} に確かめた`;
  };

  it("shows the last automatic failure when settings reopen, clears it on recovery and cancels the retry", async () => {
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await start();
    await advance(30_000);
    const checkedAt = shortTime();
    await advance(60_000);
    await mount(createElement(AppInfoTab));
    const versionRow = button("更新を確認").closest(".cmux-set-row")!;
    expect(versionRow.querySelector(".cmux-set-note")?.textContent).toBe(checkedAt);
    const failureNotice = versionRow.nextElementSibling;
    expect(failureNotice?.getAttribute("role")).toBe("alert");
    expect(failureNotice?.textContent).toContain("更新の確認に失敗しました。時間をおいて「更新を確認」を押してください。");
    expect(mocks.pushToast).not.toHaveBeenCalled();
    await event("online");
    expect(host.textContent).not.toContain("更新の確認に失敗しました");
    expect(host.textContent).toContain(shortTime());
    await advance(5 * 60_000);
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["available", "", "0.9.0"],
    ["ready", "v1.0.0 の更新は完了しました。もう一度押すと再起動します。", "0.9.0"],
    ["available", "", undefined],
  ] as const)("ignores a stale %s result on startup (case %#)", async (phase, message, appVersion) => {
    const key = "mycmux.lastUpdateCheck";
    localStorage.setItem(key, JSON.stringify({ appVersion, phase, message, updatedAt: Date.now() }));
    await start();
    await mount(createElement(AppInfoTab));
    expect(scheduler.useLastUpdateCheck.getState().last).toBeNull();
    expect(host.textContent).not.toContain(message || "新しい版がある");
    expect(mocks.check).not.toHaveBeenCalled();

    await advance(30_000);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ appVersion: "1.0.0", phase: "available" });
    expect(host.textContent).toContain("新しい版がある");
  });

  it("shares the last failure with a new window and carries recovery across a role change", async () => {
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await start();
    await advance(30_000);
    const failedAt = shortTime();

    // A newly opened peer has its own store and did not see the original event.
    stops.pop()!();
    context.setWindowRole(false);
    scheduler.useLastUpdateCheck.setState({ last: null });
    await start();
    await mount(createElement(AppInfoTab));
    expect(host.textContent).toContain(failedAt);
    expect(host.textContent).toContain("更新の確認に失敗しました");
    expect(host.textContent).not.toContain("更新を確認");
    expect(mocks.pushToast).not.toHaveBeenCalled();

    await advance(60_000);
    const key = "mycmux.lastUpdateCheck";
    const newValue = JSON.stringify({ appVersion: "1.0.0", phase: "latest", updatedAt: Date.now(), message: "最新版です" });
    localStorage.setItem(key, newValue);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key, newValue })); });
    expect(host.textContent).toContain(shortTime());
    expect(host.textContent).not.toContain("更新の確認に失敗しました");
    await act(async () => context.setWindowRole(true));
    expect(button("更新を確認")).toBeDefined();
    expect(host.textContent).toContain(shortTime());
    expect(mocks.check).toHaveBeenCalledOnce();
  });

  it("retries manual failures while settings are closed, then drops the next retry on cleanup", async () => {
    await start();
    await advance(30_000);
    await mount(createElement(AppInfoTab));
    mocks.check.mockRejectedValue(new Error("offline"));
    await click("更新を確認");
    expect(host.textContent).toContain("更新の確認に失敗しました");
    expect(mocks.pushToast).not.toHaveBeenCalled();
    await mount(null);
    await advance(5 * 60_000);
    expect(mocks.check).toHaveBeenCalledTimes(3);
    stops.forEach((stop) => stop());
    await advance(5 * 60_000);
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("finishes an explicit check that joins a failing automatic request", async () => {
    const checking = deferred<ReturnType<typeof update>>();
    mocks.check.mockReturnValue(checking.promise);
    await mount(createElement(AppInfoTab));
    await start();
    await advance(30_000);
    await act(async () => button("更新を確認").click());
    expect(button("更新を確認").disabled).toBe(true);
    await act(async () => checking.reject(new Error("offline")));
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(button("更新を確認").disabled).toBe(false);
    expect(host.textContent).toContain("更新の確認に失敗しました");
    expect(host.textContent).not.toContain(warning);
  });

  it("keeps an existing update unchanged when an automatic refresh fails", async () => {
    await discover();
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await start();
    await advance(30_000);
    expect(availability.getState()).toMatchObject({ state: "available", message: "" });
  });

  it.each(["development", "no role", "TEST", "unknown profile"] as const)(
    "hides the mark and skips automatic checks for %s", async (reason) => {
      let profile: string | null | undefined = null;
      if (reason === "development") vi.stubEnv("DEV", true);
      if (reason === "no role") context.setWindowRole(false);
      if (reason === "TEST") { profile = "test"; mocks.invoke.mockResolvedValue(profile); }
      if (reason === "unknown profile") { profile = undefined; mocks.invoke.mockRejectedValue(new Error("unavailable")); }
      availability.setState({ state: "available", version: "1.1.0", currentVersion: "1.0.0", message: "" });
      await mount(createElement(UpdateButton, { testProfile: profile }));
      await start();
      await advance(120 * 60_000);
      await event("online");
      await event("visibilitychange");
      expect(mocks.check).not.toHaveBeenCalled();
      expect(host.childNodes).toHaveLength(0);
    },
  );

  it("starts after a late role grant and stops on revocation, then starts again", async () => {
    const onlineRemove = vi.spyOn(window, "removeEventListener");
    const visibleRemove = vi.spyOn(document, "removeEventListener");
    context.setWindowRole(false);
    await start();
    await advance(30_000);
    expect(mocks.check).not.toHaveBeenCalled();
    await act(async () => context.setWindowRole(true));
    await advance(30_000);
    expect(mocks.check).toHaveBeenCalledOnce();
    const saved = localStorage.getItem("mycmux.lastUpdateCheck");
    expect(JSON.parse(saved ?? "null")).toMatchObject({ phase: "available" });
    // Let jsdom deliver the queued storage event before checking scheduler teardown.
    await advance(1);
    expect(vi.getTimerCount()).toBe(1); // Only the periodic check remains.
    await act(async () => context.setWindowRole(false));
    expect(vi.getTimerCount()).toBe(0);
    expect(onlineRemove).toHaveBeenCalledWith("online", expect.any(Function));
    expect(visibleRemove).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    await advance(60 * 60_000);
    await event("online");
    expect(mocks.check).toHaveBeenCalledOnce();
    await act(async () => context.setWindowRole(true));
    await advance(30_000);
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("retries a stalled startup profile lookup without accepting its late answer", async () => {
    const profile = deferred<null>();
    mocks.invoke.mockReturnValueOnce(profile.promise);
    await start();
    await advance(30_000);
    expect(mocks.check).not.toHaveBeenCalled();
    await mount(createElement(AppInfoTab));
    expect(host.textContent).toContain("更新の確認に失敗しました");
    await advance(5 * 60_000 - 1);
    expect(mocks.check).not.toHaveBeenCalled();
    await advance(1);
    expect(mocks.check).toHaveBeenCalledOnce();
    await act(async () => { profile.resolve(null); });
    await advance(30_000);
    expect(mocks.check).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain("更新の確認に失敗しました");
  });

  it("does not arm timers when a pending profile lookup completes after cleanup", async () => {
    const profile = deferred<null>();
    mocks.invoke.mockReturnValue(profile.promise);
    await start();
    stops.forEach((stop) => stop());
    profile.resolve(null);
    await advance(120 * 60_000);
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("hides and restores an already-rendered mark with the live window role", async () => {
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    expect(mark()).not.toBeNull();
    await act(async () => context.setWindowRole(false));
    expect(host.childNodes).toHaveLength(0);
    await act(async () => context.setWindowRole(true));
    expect(mark()).not.toBeNull();
  });
});


describe("update scheduling and confirmation regressions", () => {
  it("waits for the startup delay before subscribing to online and visible resumes", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await start();
    await advance(10_000);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await event("visibilitychange");
    await event("online");
    expect(mocks.check).not.toHaveBeenCalled();
    await advance(20_000);
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(5 * 60_000 + 1);
    await event("visibilitychange");
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("keeps the periodic check after a recent resume check", async () => {
    await start();
    await advance(30_000);
    await advance(12 * 60_000);
    await event("visibilitychange");
    expect(mocks.check).toHaveBeenCalledTimes(2);
    await advance(2 * 60_000 + 30_000);
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("retries online one minute after a failed startup check", async () => {
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await start();
    await advance(30_000);
    expect(mocks.check).toHaveBeenCalledOnce();
    await advance(60_000);
    await event("online");
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("restores the preceding successful automatic timestamp after a failed resume", async () => {
    await updater.checkForUpdateAvailability({ source: "startup" });
    await advance(30 * 60_000 + 1);
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await updater.checkForUpdateAvailability({ source: "resume" });
    await advance(60_000);
    await updater.checkForUpdateAvailability({ source: "online" });
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("waits for an automatic check and runs a fresh manual check without replaying a stale error", async () => {
    mocks.check.mockRejectedValueOnce(new Error("previous failure"));
    await updater.runUpdateCheck();
    const profile = deferred<null>();
    mocks.invoke.mockReturnValueOnce(profile.promise);
    const automatic = updater.checkForUpdateAvailability({ source: "startup" });
    const statuses: Array<{ phase: string; source?: string }> = [];
    const manual = updater.runUpdateCheck({ onStatus: (status) => statuses.push(status) });
    const earlyStatuses = [...statuses];
    profile.resolve(null);
    const [, result] = await Promise.all([automatic, manual]);
    expect(earlyStatuses).toEqual([]);
    expect(statuses.map(({ phase, source }) => ({ phase, source }))).toEqual([
      { phase: "checking", source: "manual" },
      { phase: "available", source: "manual" },
    ]);
    expect(mocks.check).toHaveBeenCalledTimes(3);
    expect(result.phase).toBe("available");
  });

  it("performs an unthrottled manual check after an automatic check is skipped", async () => {
    await updater.checkForUpdateAvailability({ source: "startup" });
    const profile = deferred<null>();
    mocks.invoke.mockReturnValueOnce(profile.promise);
    const automatic = updater.checkForUpdateAvailability({ source: "resume" });
    const statuses: string[] = [];
    const manual = updater.runUpdateCheck({ onStatus: ({ phase }) => statuses.push(phase) });
    profile.resolve(null);
    const [automaticResult, manualResult] = await Promise.all([automatic, manual]);
    expect(automaticResult.skipped).toBe(true);
    expect(manualResult.phase).toBe("available");
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(statuses).toEqual(["checking", "available"]);
  });

  it("only replays checking when manual checks coalesce", async () => {
    mocks.check.mockRejectedValueOnce(new Error("previous failure"));
    await updater.runUpdateCheck();
    const profile = deferred<null>();
    mocks.invoke.mockReturnValueOnce(profile.promise);
    const first = updater.runUpdateCheck();
    const statuses: string[] = [];
    const second = updater.runUpdateCheck({ onStatus: ({ phase }) => statuses.push(phase) });
    profile.resolve(null);
    await Promise.all([first, second]);
    expect(statuses).toEqual(["checking", "available"]);
    expect(mocks.check).toHaveBeenCalledTimes(2);

    const checking = deferred<ReturnType<typeof update>>();
    mocks.check.mockReturnValueOnce(checking.promise);
    const third = updater.runUpdateCheck();
    await act(async () => {});
    const checkingStatuses: string[] = [];
    const fourth = updater.runUpdateCheck({ onStatus: ({ phase }) => checkingStatuses.push(phase) });
    checking.resolve(update());
    await Promise.all([third, fourth]);
    expect(checkingStatuses).toEqual(["checking", "available"]);
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("returns installation results without subscribing a manual check to download statuses", async () => {
    await discover();
    const download = deferred<void>();
    mocks.downloadAndInstall.mockReturnValueOnce(download.promise);
    const installation = updater.installAvailableUpdate();
    await act(async () => {});
    const statuses: string[] = [];
    const checking = updater.runUpdateCheck({ onStatus: ({ phase }) => statuses.push(phase) });
    download.resolve();
    const [installed, checked] = await Promise.all([installation, checking]);
    expect(checked).toEqual(installed);
    expect(checked.phase).toBe("ready");
    expect(statuses).toEqual([]);
    expect(mocks.check).toHaveBeenCalledOnce();
  });

  it("retries only relaunch after the retained update was installed", async () => {
    mocks.relaunch.mockRejectedValueOnce(new Error("restart failed"));
    await discover();
    expect((await updater.installAvailableUpdate()).phase).toBe("error");
    expect((await updater.installAvailableUpdate()).phase).toBe("ready");
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(mocks.relaunch).toHaveBeenCalledTimes(2);
  });

  it("focuses Later when opening and reopening the update panel", async () => {
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    await act(async () => mark()?.click());
    await advance(20);
    expect(document.activeElement).toBe(button("あとで"));
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await advance(121);
    expect(document.activeElement).toBe(mark());
    await act(async () => mark()?.click());
    await advance(20);
    expect(document.activeElement).toBe(button("あとで"));
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("leaves focus on the settings check instead of automatically focusing restart", async () => {
    await mount(createElement(AppInfoTab));
    button("更新を確認").focus();
    const focused = document.activeElement;
    await click("更新を確認");
    await advance(20);
    expect(document.activeElement).toBe(focused);
    expect(button("更新して再起動")).toBeDefined();
  });

  it("installs the selected version after a pending check and only closes the old handle", async () => {
    const oldUpdate = update();
    mocks.check.mockResolvedValueOnce(oldUpdate);
    await discover();
    await mount(createElement(UpdateButton, { testProfile: null }));
    await act(async () => mark()?.click());
    const checking = deferred<ReturnType<typeof update>>();
    mocks.check.mockReturnValueOnce(checking.promise);
    const refresh = updater.runUpdateCheck();
    await act(async () => {});
    await click("更新して再起動");
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    const newClose = vi.fn(async () => {});
    await act(async () => {
      checking.resolve({ ...update(), version: "1.2.0", close: newClose });
      await refresh;
    });
    expect(mocks.invoke).toHaveBeenCalledWith("update_restart_pending", {
      request: { kind: "install", version: "1.2.0", approvedAttempt: 1 },
    });
    expect(newClose).not.toHaveBeenCalled();
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(oldUpdate.close).toHaveBeenCalledOnce();
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("does not remove event subscriptions that were never armed before startup", async () => {
    const onlineAdd = vi.spyOn(window, "addEventListener");
    const visibleAdd = vi.spyOn(document, "addEventListener");
    const onlineRemove = vi.spyOn(window, "removeEventListener");
    const visibleRemove = vi.spyOn(document, "removeEventListener");
    await start();
    await advance(10_000);
    stops.forEach((stop) => stop());
    expect(vi.getTimerCount()).toBe(0);
    expect(onlineAdd.mock.calls.filter(([name]) => name === "online")).toHaveLength(0);
    expect(visibleAdd.mock.calls.filter(([name]) => name === "visibilitychange")).toHaveLength(0);
    expect(onlineRemove.mock.calls.filter(([name]) => name === "online")).toHaveLength(0);
    expect(visibleRemove.mock.calls.filter(([name]) => name === "visibilitychange")).toHaveLength(0);
  });

  it("logs only the update discovery failure category", async () => {
    const error = new Error("check failed");
    mocks.check.mockRejectedValueOnce(error);
    await updater.runUpdateCheck();
    expect(console.warn).toHaveBeenCalledWith("[updater] Update check failed");
  });

  it("logs only the update restart failure category", async () => {
    const error = new Error("restart failed");
    mocks.relaunch.mockRejectedValueOnce(error);
    await discover();
    await updater.installAvailableUpdate();
    expect(console.warn).toHaveBeenCalledWith("[updater] Update restart failed");
  });
});

describe("settings confirmation", () => {
  it("discovers without installing, shares the warning and mark, then installs on confirmation", async () => {
    await mount(createElement(Fragment, null,
      createElement(AppInfoTab), createElement(UpdateButton, { testProfile: null })));
    await click("更新を確認");
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(host.textContent).toContain(warning);
    expect(host.textContent).toContain("v1.0.0 → v1.1.0");
    expect(mark()).not.toBeNull();
    await click("更新して再起動");
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("still says the installed version is current", async () => {
    mocks.check.mockResolvedValue(null);
    await mount(createElement(AppInfoTab));
    await click("更新を確認");
    expect(host.textContent).toContain("最新版です");
    expect(host.textContent).not.toContain(warning);
  });

  it("hides the confirmation when an open settings dialog loses the role", async () => {
    await mount(createElement(AppInfoTab));
    await click("更新を確認");
    expect(button("更新して再起動")).toBeDefined();
    await act(async () => context.setWindowRole(false));
    const labels = [...host.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).not.toContain("更新を確認");
    expect(labels).not.toContain("更新して再起動");
    expect(host.textContent).not.toContain(warning);
  });
});


it("L6 fix3 disables the settings check while a restart is pending", async () => {
  await mount(createElement(AppInfoTab));
  await click("更新を確認");
  const restart = deferred<void>();
  mocks.relaunch.mockReturnValueOnce(restart.promise);
  try {
    await click("更新して再起動");
    expect(host.textContent).toContain("v1.1.0 を再起動しています…");
    expect(button("更新を確認").disabled).toBe(true);
  } finally {
    await act(async () => restart.resolve(undefined));
  }
});

it("L6 fix2 reports restarting while a retry is waiting for the process", async () => {
  mocks.relaunch.mockRejectedValueOnce(new Error("restart failed"));
  await discover();
  await mount(createElement(UpdateButton, { testProfile: null }));
  await act(async () => mark()?.click());
  await click("更新して再起動");

  const restart = deferred<void>();
  mocks.relaunch.mockReturnValueOnce(restart.promise);
  await click("更新して再起動");
  expect(mocks.relaunch).toHaveBeenCalledTimes(2);
  expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("v1.1.0 を再起動しています…");
  await act(async () => restart.resolve(undefined));
});
