// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changelogSection } from "../../src/lib/changelogSection";

const mocks = vi.hoisted(() => ({
  pushToast: vi.fn(),
  invoke: vi.fn(),
  runUpdateCheck: vi.fn(),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.10.0" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("../../src/lib/agentWireProduct", () => ({ trialUpdateFixture: () => undefined }));
vi.mock("../../src/lib/forcedAutoUpdater", () => ({
  runUpdateCheck: mocks.runUpdateCheck, UPDATE_CHECK_TIMEOUT_MS: 30_000, UPDATE_RETRY_MS: 300_000,
}));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: mocks.pushToast }) },
}));
vi.mock("../../src/stores/settingsStore", () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock("../../src/components/layout/UpdateConfirmation", () => ({ UpdateConfirmation: () => null }));
vi.mock("../../src/components/feedback/FeedbackDestinationSection", () => ({ FeedbackDestinationSection: () => null }));
vi.mock("../../src/components/settings/tabs/CodexAppServerSection", () => ({ CodexAppServerSection: () => null }));
vi.mock("../../src/components/settings/tabs/DshAcpSection", () => ({ DshAcpSection: () => null }));

describe("bundled changes", () => {
  it("requires a nonempty Japanese section for the version being shipped", () => {
    const { version } = JSON.parse(readFileSync("package.json", "utf8"));
    const notes = changelogSection(readFileSync("CHANGELOG.md", "utf8"), version);
    expect(notes, `Missing CHANGELOG.md section for ${version}`).toMatch(/[ぁ-んァ-ヶ一-龯]/);
    expect(notes).not.toMatch(/^## /m);
  });

  it("matches an exact version through a BOM and CRLF and stops at the next section", () => {
    const history = [
      "\uFEFF## [1.10.0] - 2026-01-03", "", "- 新しい版", "",
      "## [1.1.0] - 2026-01-02", "", "### 資料", "- 資料を開けます。", "",
      "## [1.0.0] - 2026-01-01", "- 前の版",
    ].join("\r\n");
    expect(changelogSection(history, "1.10.0")).toBe("- 新しい版");
    expect(changelogSection(history, "1.1.0")).toBe("### 資料\n- 資料を開けます。");
    expect(changelogSection(history, "1.0.0")).toBe("- 前の版");
    expect(changelogSection(history, "1.1")).toBe("");
    expect(changelogSection("## [1.0.0] - 2026-01-01\n\n## [0.9.0] - 2025-12-24\n- 旧版", "1.0.0")).toBe("");
  });
});

const release = { version: "1.10.0", body: "- 資料を開けます。\n- <img src='https://example.test/image'> も文字です。" };
const key = "mycmux-last-app-version";
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("DEV", false);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__MYCMUX_RELEASE_NOTES__", release);
  mocks.invoke.mockResolvedValue(null);
});

afterEach(() => {
  stop?.();
  stop = undefined;
  localStorage.removeItem(key);
  localStorage.removeItem("mycmux-settings");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function start(owner = true) {
  const context = await import("../../src/lib/windowContext");
  context.setWindowRole(owner);
  const scheduler = await import("../../src/lib/updateAvailabilityScheduler");
  stop = scheduler.startAutomaticUpdateChecks();
  await Promise.resolve();
  return context;
}

it("announces an upgrade once across restarts and role changes, and opens App Info offline", async () => {
  localStorage.setItem(key, "1.9.9");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const context = await start(false);
  expect(mocks.pushToast).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBe("1.9.9");
  context.setWindowRole(true);
  await Promise.resolve();
  expect(mocks.pushToast).toHaveBeenCalledOnce();
  const [message, kind, action, , , category] = mocks.pushToast.mock.calls[0];
  expect(message).toContain(release.version);
  expect(kind).toBe("info");
  expect(category).toBe("system");
  expect(action.label).toContain("変わったこと");
  action.run();
  const { useUiStore } = await import("../../src/stores/uiStore");
  expect(useUiStore.getState().requestedSettingsTab).toBe("appInfo");
  useUiStore.getState().clearRequestedSettingsTab();
  const { AppInfoTab } = await import("../../src/components/settings/tabs/AppInfoTab");
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AppInfoTab />));
    expect(host.textContent).toContain("この版で変わったこと");
    expect(host.querySelector('[aria-controls="cmux-about-changes"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("資料を開けます。");
    expect(host.textContent).toContain("<img src=");
    expect(host.querySelector("img")).toBeNull();
    await act(async () => root.render(null));
    await act(async () => root.render(<AppInfoTab />));
    expect(host.textContent).not.toContain("資料を開けます。");
    await act(async () => action.run());
    expect(host.textContent).toContain("資料を開けます。");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
  context.setWindowRole(false);
  context.setWindowRole(true);
  await Promise.resolve();
  stop?.();
  vi.resetModules();
  await start();
  expect(mocks.pushToast).toHaveBeenCalledOnce();
  expect(localStorage.getItem(key)).toBe(release.version);
});

it("expands an already open App Info once and leaves a later manual visit folded", async () => {
  localStorage.setItem(key, "1.9.9");
  await start();
  const { AppInfoTab } = await import("../../src/components/settings/tabs/AppInfoTab");
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AppInfoTab />));
    expect(host.querySelector("#cmux-about-changes")).toBeNull();
    await act(async () => mocks.pushToast.mock.calls[0][2].run());
    expect(host.querySelector("#cmux-about-changes")?.textContent).toContain("資料を開けます。");
    await act(async () => root.render(null));
    await act(async () => root.render(<AppInfoTab />));
    expect(host.querySelector("#cmux-about-changes")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not mistake settings initialized during the first launch for an upgrade", async () => {
  const context = await start(false);
  localStorage.setItem("mycmux-settings", JSON.stringify({ version: 7, state: {} }));
  context.setWindowRole(true);
  await Promise.resolve();
  expect(mocks.pushToast).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBe(release.version);
});

it("recognizes an existing installation from before the version marker", async () => {
  const saved = JSON.stringify({ version: 7, state: {} });
  localStorage.setItem("mycmux-settings", saved);
  await start();
  expect(mocks.pushToast).toHaveBeenCalledOnce();
  expect(localStorage.getItem("mycmux-settings")).toBe(saved);
});

it.each([null, "1.10.0", "1.11.0", "bad data"])("records the running version quietly after %s", async (previous) => {
  if (previous) localStorage.setItem(key, previous);
  await start();
  expect(localStorage.getItem(key)).toBe(release.version);
  expect(mocks.pushToast).not.toHaveBeenCalled();
});

it("does not consume a production announcement in a test profile", async () => {
  localStorage.setItem(key, "1.9.9");
  mocks.invoke.mockResolvedValue("trial");
  await start();
  expect(localStorage.getItem(key)).toBe("1.9.9");
  expect(mocks.pushToast).not.toHaveBeenCalled();
});

it("keeps automatic checks working if the version cannot be saved", async () => {
  vi.useFakeTimers();
  try {
    localStorage.setItem(key, "1.9.9");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("unavailable"); });
    await start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(mocks.runUpdateCheck).toHaveBeenCalledOnce();
  } finally {
    stop?.();
    vi.useRealTimers();
  }
});
