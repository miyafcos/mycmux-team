// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pocketMocks = vi.hoisted(() => ({
  getPocketEntry: vi.fn(),
  getPocketSetup: vi.fn(),
  openWithDefault: vi.fn(),
  retryPocketSettings: vi.fn(),
  setPocketEnabled: vi.fn(),
}));
const shellMocks = vi.hoisted(() => ({ open: vi.fn() }));
const eventMocks = vi.hoisted(() => ({ listen: vi.fn(), unlisten: vi.fn() }));

vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: eventMocks.listen,
}));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: shellMocks.open }));

vi.mock("../../src/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/ipc")>()),
  ...pocketMocks,
}));

import { PocketTab, TAILSCALE_DOWNLOAD_URL, TAILSCALE_HTTPS_ADMIN_URL } from "../../src/components/settings/tabs/PocketTab";
import { settingsStrings } from "../../src/components/settings/settingsStrings";
import * as keybindings from "../../src/lib/keybindings";
import * as windowContext from "../../src/lib/windowContext";

const POCKET_URL = "https://pc.example.ts.net/pocket/";
const PAIR_URL = "pocketios://pair?u=https%3A%2F%2Fpc.example.ts.net%2Fpocket%2F&m=PC";
const QR_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect x="1" y="1" /></svg>';

describe("PocketTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = async () => {
    await act(async () => {
      root.render(<PocketTab />);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    // The setup panel is optional: by default it cannot be read, which must
    // leave the QR / URL behaviour below exactly as it was.
    pocketMocks.openWithDefault.mockReset().mockResolvedValue(undefined);
    pocketMocks.getPocketSetup.mockReset();
    pocketMocks.getPocketSetup.mockResolvedValue(null);
    pocketMocks.retryPocketSettings.mockReset();
    pocketMocks.setPocketEnabled.mockReset();
    shellMocks.open.mockReset();
    shellMocks.open.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("shows the QR and the URL when the phone app is published", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });

    await render();

    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(POCKET_URL);
    // A reachable entry carries no warning.
    expect(container.textContent).not.toContain(settingsStrings.pocketUnreachableNote);
  });

  it("warns when the route is published but nothing answers", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: false,
    });

    await render();

    // The QR still shows: the address is right, the server is down.
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketUnreachableNote);
  });

  it("explains itself instead of showing an empty QR box when nothing is served", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: "",
      pair_url: "",
      qr_svg: "",
      reachable: false,
    });

    await render();

    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketMissingHeading);
  });

  it("S1FR-011: distinguishes initial loading, lookup failure, and confirmed unpublished states without mixing notices", async () => {
    let resolvePending!: (value: { url: string; pair_url: string; qr_svg: string; reachable: boolean }) => void;
    pocketMocks.getPocketEntry.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePending = resolve;
      }),
    );

    await render();
    expect(container.textContent).toContain(settingsStrings.pocketLoading);
    expect(container.textContent).not.toContain(settingsStrings.pocketMissingHeading);
    expect(container.textContent).not.toContain("接続先のURLを確認できませんでした");

    await act(async () => {
      resolvePending({ url: "", pair_url: "", qr_svg: "", reachable: false });
    });
    expect(container.textContent).toContain(settingsStrings.pocketMissingHeading);
    expect(container.textContent).not.toContain("接続先のURLを確認できませんでした");
  });

  it("keeps the panel usable when the entry cannot be read without claiming it is unpublished", async () => {
    pocketMocks.getPocketEntry.mockRejectedValue(new Error("tailscale is not installed"));

    await render();

    expect(container.textContent).toContain("接続先のURLを確認できませんでした");
    expect(container.textContent).not.toContain(settingsStrings.pocketMissingHeading);
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toContain("確かめ直す");
  });

  it("S1R-018 / S1FR-011: keeps phone guidance concise and matches confirmed reachability facts", async () => {
    expect(settingsStrings.pocketDescription).not.toContain("ホーム画面に追加すれば");
    expect(settingsStrings.pocketDescription.length).toBeLessThanOrEqual(60);
    expect(settingsStrings.pocketUnreachableNote).toContain("確かめ直す");
    expect(settingsStrings.pocketUnreachableNote).not.toContain("サーバを再起動");
    expect(settingsStrings.pocketMissingBody).toContain("確かめ直す");

    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: false,
    });
    await render();
    const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["URL をコピー", "確かめ直す"]);
  });

  it("S1F2R-010: renders lookup error instead of keeping a stale QR or claiming unpublished when a refresh fails", async () => {
    pocketMocks.getPocketEntry.mockResolvedValueOnce({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });
    await render();
    expect(container.querySelector("svg")).not.toBeNull();

    pocketMocks.getPocketEntry.mockRejectedValueOnce(new Error("failed to query tailscale serve status"));
    const refreshBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === settingsStrings.pocketRefreshButton,
    )!;
    await act(async () => {
      refreshBtn.click();
    });

    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketEntryError);
    expect(container.textContent).toContain(settingsStrings.pocketEntryErrorBody);
    expect(container.textContent).not.toContain(settingsStrings.pocketMissingHeading);
  });

  it("S1F2R-011: ignores an older out-of-order refresh response after a newer refresh has already completed", async () => {
    const published = { url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: true };
    const unpublished = { url: "", pair_url: "", qr_svg: "", reachable: false };
    pocketMocks.getPocketEntry.mockResolvedValueOnce(published);
    await render();
    expect(container.querySelector("svg")).not.toBeNull();

    let resolveFirst!: (entry: typeof published) => void;
    let resolveSecond!: (entry: typeof published) => void;
    pocketMocks.getPocketEntry.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
    pocketMocks.getPocketEntry.mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }));

    const refreshBtn = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === settingsStrings.pocketRefreshButton)!;
    await act(async () => {
      refreshBtn().click();
    });
    await act(async () => {
      refreshBtn().click();
    });

    await act(async () => {
      resolveSecond(unpublished);
    });
    expect(container.textContent).toContain(settingsStrings.pocketMissingHeading);
    expect(container.querySelector("svg")).toBeNull();

    await act(async () => {
      resolveFirst(published);
    });
    expect(container.textContent).toContain(settingsStrings.pocketMissingHeading);
    expect(container.textContent).not.toContain(POCKET_URL);
    expect(container.querySelector("svg")).toBeNull();
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      settingsStrings.pocketRefreshButton,
    ]);
  });

  // ---- setup panel (bundled server) ----

  const EMPTY_ENTRY = { url: "", pair_url: "", qr_svg: "", reachable: false };
  const baseSetup = (over: Record<string, unknown> = {}, stages: Record<string, string> = {}) => ({
    enabled: false,
    bundle_present: true,
    managed: false,
    external: false,
    stages: {
      tailscale_installed: "ok",
      tailscale_login: "ok",
      https_certificate: "ok",
      server: "todo",
      published: "todo",
      ...stages,
    },
    error: "",
    app_install_url: "",
    app_install_qr_svg: "",
    ...over,
  });
  // The one switch has no text of its own: it is asked about separately.
  const buttonLabels = () => [...container.querySelectorAll("button:not([role='switch'])")].map((b) => b.textContent);
  const theSwitch = () => container.querySelector<HTMLButtonElement>("[role='switch']")!;
  const isOn = () => theSwitch().getAttribute("aria-checked") === "true";
  const buttonByLabel = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;

  it("updates the other open window's switch and QR on both changes without a manual refresh", async () => {
    let enabled = false;
    const setup = () => enabled
      ? baseSetup({ enabled, managed: true }, { server: "ok", published: "ok" })
      : baseSetup();
    pocketMocks.getPocketSetup.mockImplementation(async () => setup());
    pocketMocks.getPocketEntry.mockImplementation(async () => enabled ? published : EMPTY_ENTRY);
    vi.spyOn(windowContext, "windowLabel").mockReturnValueOnce("main").mockReturnValueOnce("mycmux-w2");
    await act(async () => root.render(<><PocketTab /><PocketTab /></>));
    const switches = () => [...container.querySelectorAll<HTMLButtonElement>("[role='switch']")];
    const notify = eventMocks.listen.mock.calls.filter(([name]) => name === "mycmux://pocket-changed");
    expect(notify).toHaveLength(2);
    let source = "mycmux-w2";
    pocketMocks.setPocketEnabled.mockImplementation(async (on: boolean) => {
      enabled = on;
      for (const [, handler] of notify) handler({ payload: source });
      return setup();
    });

    await act(async () => switches()[1].click());
    expect(switches().map(b => b.getAttribute("aria-checked"))).toEqual(["true", "true"]);
    expect(container.querySelectorAll("svg")).toHaveLength(2);
    source = "main";
    await act(async () => switches()[0].click());
    expect(switches().map(b => b.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    expect(container.querySelector("svg")).toBeNull();
    expect(pocketMocks.setPocketEnabled.mock.calls).toEqual([[true], [false]]);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(4);
  });

  it("can recheck from off and pick up the switch and QR enabled by another window", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup());

    await render();

    expect(container.querySelectorAll("[role='switch']")).toHaveLength(1);
    expect(isOn()).toBe(false);
    expect(container.querySelectorAll("[data-stage]")).toHaveLength(0);
    expect(container.textContent).toContain("この PC のタブを見て、文を送る");
    expect(buttonLabels()).toEqual(["確かめ直す"]);

    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }),
    );
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    await act(async () => buttonByLabel("確かめ直す").click());
    expect(isOn()).toBe(true);
    expect(container.textContent).toContain(POCKET_URL);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
  });

  it("lists the five steps on one row once it is on, with only one next thing to do", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, managed: true }));

    await render();

    const stages = [...container.querySelectorAll("[data-stage]")];
    expect(stages.map((n) => n.getAttribute("data-stage"))).toEqual(["ok", "ok", "ok", "todo", "todo"]);
    expect(stages.map((n) => n.textContent)).toEqual(["✓ Tailscale", "✓ ログイン", "✓ 証明書", "サーバー", "公開"]);
    expect(container.textContent!.split(settingsStrings.pocketNextName)).toHaveLength(2);
    expect(container.textContent).toContain(settingsStrings.pocketHintServerChecking);
    expect(container.textContent).not.toContain(settingsStrings.pocketHintServerRetrying);
    expect(container.textContent).not.toContain(settingsStrings.pocketHintPublish);
    expect(container.textContent).not.toContain("やり直す");
    expect(buttonLabels()).toEqual(["確かめ直す"]);
    expect(buttonByLabel("確かめ直す").disabled).toBe(false);
    await act(async () => buttonByLabel("確かめ直す").click());
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(2);
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
  });

  it("pressing the switch turns the feature on, then reloads the entry to show the new QR", async () => {
    pocketMocks.getPocketEntry.mockResolvedValueOnce(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup());
    await render();

    pocketMocks.setPocketEnabled.mockResolvedValue(
      baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }),
    );
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }),
    );
    await act(async () => theSwitch().click());

    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(true);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(POCKET_URL);
    expect(isOn()).toBe(true);
    expect(buttonLabels()).toEqual(["URL をコピー", "確かめ直す"]);
  });

  it("the same switch turns the feature off and returns to the not-ready view", async () => {
    pocketMocks.getPocketEntry.mockResolvedValueOnce({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });
    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup({ enabled: true, managed: true }));
    await render();

    pocketMocks.setPocketEnabled.mockResolvedValue(baseSetup());
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup());
    expect(isOn()).toBe(true);
    await act(async () => theSwitch().click());

    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(false);
    expect(container.querySelector("svg")).toBeNull();
    expect(isOn()).toBe(false);
  });

  it.each([false, true])("retries saving %s in the requested direction even after a refresh", async enabled => {
    const failed = baseSetup({ enabled: !enabled, error: "settings_failed", log_path: "C:/data/server.log" });
    const saved = baseSetup({ enabled, managed: enabled }, enabled ? { server: "ok", published: "ok" } : {});
    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup({ enabled: !enabled, managed: !enabled }))
      .mockResolvedValue(failed);
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.setPocketEnabled.mockResolvedValueOnce(failed).mockResolvedValueOnce(saved);
    await render();
    await act(async () => theSwitch().click());
    await act(async () => buttonByLabel("確かめ直す").click());

    expect(isOn()).toBe(!enabled);
    expect(container.textContent).toContain(settingsStrings.pocketErrors.settings_failed);
    expect(container.textContent).toContain("C:/data/server.log");
    expect(container.textContent!.includes("次の起動時")).toBe(!enabled);
    expect(buttonByLabel("やり直す").disabled).toBe(false);

    pocketMocks.getPocketSetup.mockResolvedValue(saved);
    pocketMocks.getPocketEntry.mockResolvedValue(enabled ? published : EMPTY_ENTRY);
    await act(async () => buttonByLabel("やり直す").click());
    expect(pocketMocks.setPocketEnabled.mock.calls).toEqual([[enabled], [enabled]]);
    expect(pocketMocks.retryPocketSettings).not.toHaveBeenCalled();
    expect(isOn()).toBe(enabled);
    expect(container.textContent).not.toContain(settingsStrings.pocketErrors.settings_failed);
    expect(container.textContent).not.toContain(settingsStrings.pocketOffWarning);
    expect(buttonLabels()).not.toContain("やり直す");
  });

  it("keeps a failed stop and its retry when the follow-up setup read fails", async () => {
    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup({ enabled: true, managed: true }))
      .mockRejectedValueOnce(new Error("cannot read setup"))
      .mockResolvedValue(baseSetup());
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.setPocketEnabled.mockResolvedValueOnce(baseSetup({ enabled: true, error: "settings_failed" }))
      .mockResolvedValue(baseSetup());
    await render();
    await act(async () => theSwitch().click());
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(1);
    await act(async () => buttonByLabel(settingsStrings.pocketRefreshButton).click());
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(settingsStrings.pocketOffWarning);
    await act(async () => buttonByLabel("やり直す").click());
    expect(pocketMocks.setPocketEnabled.mock.calls).toEqual([[false], [false]]);
    expect(isOn()).toBe(false);
  });

  it("keeps retrying on after a failed restart even if on was already saved", async () => {
    const failed = baseSetup({ enabled: true, error: "settings_failed" });
    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup({ enabled: true, error: "start_timeout" }))
      .mockResolvedValue(failed);
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.setPocketEnabled.mockResolvedValue(failed);
    await render();
    await act(async () => buttonByLabel("やり直す").click());
    expect(container.textContent).not.toContain(settingsStrings.pocketOffWarning);
    await act(async () => buttonByLabel("やり直す").click());
    expect(pocketMocks.setPocketEnabled.mock.calls).toEqual([[true], [true]]);
  });

  it("an already working server (not started by mycmux) shows its QR with the switch off", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ external: true }, { server: "ok", published: "ok" }));

    await render();

    expect(container.querySelector("svg")).not.toBeNull();
    expect(buttonLabels()).toEqual(["URL をコピー", "確かめ直す"]);
  });

  it.each([
    ["tailscale_installed", { tailscale_installed: "todo", tailscale_login: "waiting", https_certificate: "waiting", published: "waiting" }, settingsStrings.pocketHintInstall, TAILSCALE_DOWNLOAD_URL],
    ["https_certificate", { https_certificate: "todo", published: "waiting" }, settingsStrings.pocketHintHttps, TAILSCALE_HTTPS_ADMIN_URL],
  ])("says what to do when the step %s is missing", async (_name, stages, hint, link) => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, managed: true }, stages as Record<string, string>));

    await render();

    expect(container.textContent).toContain(hint);
    const label = link === TAILSCALE_DOWNLOAD_URL ? settingsStrings.pocketHintInstallLink : settingsStrings.pocketHintHttpsLink;
    await act(async () => buttonByLabel(label).click());
    expect(shellMocks.open).toHaveBeenCalledWith(link);
  });

  it.each([
    [false, "C:\\Program Files\\Tailscale\\tailscale-ipn.exe"],
    [true, "/Applications/Tailscale.app"],
  ] as const)("opens Tailscale for login and rechecks the next step (Mac %s)", async (mac, app) => {
    vi.spyOn(keybindings, "isMacPlatform").mockReturnValue(mac);
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true }, { tailscale_login: "todo", https_certificate: "waiting", published: "waiting" }),
    );
    await render();
    expect(container.textContent).toContain("Tailscale を開いて、ログインする");
    expect(container.textContent).not.toContain("iPhone");
    expect(buttonLabels()).toEqual(["Tailscale を開く", "確かめ直す"]);
    await act(async () => buttonByLabel("Tailscale を開く").click());
    expect(pocketMocks.openWithDefault).toHaveBeenCalledWith(app);
    expect(shellMocks.open).not.toHaveBeenCalled();

    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true }, { https_certificate: "todo", published: "waiting" }),
    );
    await act(async () => buttonByLabel("確かめ直す").click());
    expect(container.textContent).not.toContain(settingsStrings.pocketHintLogin);
    expect(container.textContent).toContain(settingsStrings.pocketHintHttps);
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
  });

  it("explains how to open Tailscale when neither standard location works", async () => {
    vi.spyOn(keybindings, "isMacPlatform").mockReturnValue(false);
    pocketMocks.openWithDefault.mockRejectedValue(new Error("missing"));
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true }, { tailscale_login: "todo" }));
    await render();
    await act(async () => buttonByLabel("Tailscale を開く").click());
    expect(pocketMocks.openWithDefault).toHaveBeenLastCalledWith("C:\\Program Files (x86)\\Tailscale\\tailscale-ipn.exe");
    const loginRow = buttonByLabel("Tailscale を開く").closest(".cmux-set-row");
    expect(loginRow?.nextElementSibling?.textContent).toBe(settingsStrings.pocketOpenTailscaleError);
    pocketMocks.openWithDefault.mockResolvedValue(undefined);
    await act(async () => buttonByLabel("Tailscale を開く").click());
    expect(container.textContent).not.toContain(settingsStrings.pocketOpenTailscaleError);
  });

  it("only the first missing step gets a hint", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true }, { tailscale_login: "todo", https_certificate: "waiting", published: "waiting" }),
    );
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketHintLogin);
    expect(container.textContent).not.toContain(settingsStrings.pocketHintHttps);
    expect(container.textContent).not.toContain(settingsStrings.pocketHintServerRetrying);
    expect(buttonLabels()).not.toContain(settingsStrings.pocketRetryButton);
  });

  it.each([false, true])("disables the switch without a bundled server even with saved enabled=%s", async enabled => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled, bundle_present: false, error: "no_bundle" }));
    await render();
    // Said once, not again as a failure.
    expect(container.textContent!.split(settingsStrings.pocketNoBundle)).toHaveLength(2);
    expect(theSwitch().disabled).toBe(true);
    expect(isOn()).toBe(enabled);
    expect(container.querySelector("[data-testid='pocket-stages']")).toBeNull();
    expect(buttonLabels()).not.toContain(settingsStrings.pocketRetryButton);
    await act(async () => theSwitch().click());
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the switch disabled without a bundle when an external server answers (public=%s)", async exposed => {
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({
      bundle_present: false, external: true, error: exposed ? "funnel_external" : "",
    }, { server: "ok", published: exposed ? "todo" : "ok" }));
    await render();

    expect(theSwitch().disabled).toBe(true);
    expect(container.textContent).toContain(settingsStrings.pocketNoBundle);
    if (exposed) {
      expect(container.textContent).toContain(settingsStrings.pocketErrors.funnel_external);
      expect(container.querySelector("svg")).toBeNull();
      expect(pocketMocks.getPocketEntry).not.toHaveBeenCalled();
    } else {
      expect(container.textContent).toContain(POCKET_URL);
      expect(container.querySelector("svg")).not.toBeNull();
    }
  });

  it("shows a plain message for a failure code and never the raw code", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, error: "serve_failed" }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketErrors.serve_failed);
    expect(container.textContent).not.toContain("serve_failed");

    act(() => root.unmount());
    root = createRoot(container);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, error: "something_new" }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketUnknownError);
    expect(container.textContent).not.toContain("something_new");
  });

  it("says nothing about a failed lookup to someone who never turned it on", async () => {
    pocketMocks.getPocketEntry.mockRejectedValue(new Error("tailscale is not installed"));
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({}, { tailscale_installed: "todo", tailscale_login: "waiting" }),
    );
    await render();
    expect(container.textContent).not.toContain(settingsStrings.pocketEntryError);
    expect(container.textContent).not.toContain(settingsStrings.pocketNextName);
    expect(theSwitch().disabled).toBe(false);
  });

  it("shows why it failed under the switch even when the switch stayed off", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ error: "settings_failed" }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketFailName);
    expect(container.textContent).toContain(settingsStrings.pocketErrors.settings_failed);
    expect(isOn()).toBe(false);
  });

  it("keeps the white margin inside both QR images and lets the card show around them", async () => {
    const svg = '<svg viewBox="0 0 29 29"><rect width="29" height="29" fill="#fff"/><rect x="4" y="4" width="1" height="1"/></svg>';
    pocketMocks.getPocketEntry.mockResolvedValue({ url: POCKET_URL, pair_url: PAIR_URL, qr_svg: svg, reachable: true });
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup(
      { enabled: true, app_install_url: "https://example.com/app", app_install_qr_svg: svg },
      { server: "ok", published: "ok" },
    ));
    await render();

    const style = document.createElement("style");
    const css = readFileSync("src/components/settings/SettingsDialog.css", "utf8");
    style.textContent = css.match(/\.cmux-set-qr[^{}]*\{[^}]*\}/g)!.join("\n");
    container.append(style);
    const frames = container.querySelectorAll<HTMLElement>(".cmux-set-qr");
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      const outer = getComputedStyle(frame);
      expect(outer.padding).toBe("8px");
      expect(outer.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      const image = frame.querySelector("svg")!;
      expect(image.getAttribute("viewBox")).toBe("0 0 29 29");
      expect(image.firstElementChild?.getAttribute("fill")).toBe("#fff");
      expect(getComputedStyle(image).width).toBe("100%");
      expect(getComputedStyle(image).height).toBe("100%");
    }
  });

  it("shows the iPhone install QR only when its URL is set", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup());
    await render();
    expect(container.querySelector("[data-testid='pocket-install-qr']")).toBeNull();
    expect(container.textContent).not.toContain(settingsStrings.pocketInstallHeading);

    act(() => root.unmount());
    root = createRoot(container);
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ app_install_url: "https://testflight.apple.com/join/XXXX", app_install_qr_svg: QR_SVG }),
    );
    await render();
    expect(container.querySelector("[data-testid='pocket-install-qr'] svg")).not.toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketInstallHeading);
  });

  it("keeps the QR and URL when the setup cannot be read", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });
    pocketMocks.getPocketSetup.mockRejectedValue(new Error("no such command"));
    await render();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(POCKET_URL);
    expect(buttonLabels()).toEqual(["URL をコピー", "確かめ直す"]);
  });

  it("still shows the setup steps and the install link when the entry cannot be read because Tailscale is not installed", async () => {
    pocketMocks.getPocketEntry.mockRejectedValue(new Error("failed to query tailscale serve status"));
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true }, { tailscale_installed: "todo", tailscale_login: "waiting", https_certificate: "waiting", published: "waiting" }),
    );

    await render();

    expect(container.textContent).not.toContain(settingsStrings.pocketEntryError);
    expect(container.textContent).not.toContain(settingsStrings.pocketEntryErrorBody);
    expect(container.textContent).not.toContain(settingsStrings.pocketMissingBody);
    expect(buttonLabels()).toEqual([settingsStrings.pocketHintInstallLink, "確かめ直す"]);
    const stages = [...container.querySelectorAll("[data-stage]")];
    expect(stages.map((n) => n.getAttribute("data-stage"))).toEqual(["todo", "waiting", "waiting", "todo", "waiting"]);
    expect(container.textContent).toContain(settingsStrings.pocketHintInstall);
    await act(async () => {
      buttonByLabel(settingsStrings.pocketHintInstallLink).click();
    });
    expect(shellMocks.open).toHaveBeenCalledWith(TAILSCALE_DOWNLOAD_URL);
    expect(isOn()).toBe(true);
  });

  it("offers a retry button when it is on but the server is not running, and presses it", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, error: "start_timeout", log_path: "C:/data/pocket/state/server.log" }),
    );
    pocketMocks.setPocketEnabled.mockResolvedValue(baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }));

    await render();

    expect(container.textContent).toContain(settingsStrings.pocketErrors.start_timeout);
    // The log location is named for the failures the screen cannot explain.
    expect(container.textContent).toContain("C:/data/pocket/state/server.log");
    expect(buttonLabels()).toContain(settingsStrings.pocketRetryButton);
    expect(isOn()).toBe(true);
    await act(async () => {
      buttonByLabel(settingsStrings.pocketRetryButton).click();
    });
    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(true);
  });

  it("offers the retry button when it is on and nothing is running even with no error code", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true }));
    await render();
    expect(buttonLabels()).toContain(settingsStrings.pocketRetryButton);
    expect(container.textContent).toContain(settingsStrings.pocketHintServerRetrying);
  });

  it("says it is preparing, with the retry button held, while a start is running", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, starting: true }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketBusy);
    expect(buttonByLabel(settingsStrings.pocketRetryButton).disabled).toBe(true);
  });

  it("shows the foreign-route notice in plain Japanese and offers a retry, never an overwrite", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, error: "foreign_route" }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketErrors.foreign_route);
    expect(buttonLabels()).toContain(settingsStrings.pocketRetryButton);
  });

  it("tells apart a foreign route that does not answer and one that points at another PC", async () => {
    expect(settingsStrings.pocketErrors.foreign_route_remote).not.toBe(settingsStrings.pocketErrors.foreign_route);
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, error: "foreign_route_remote" }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketErrors.foreign_route_remote);
    expect(container.textContent).not.toContain(settingsStrings.pocketErrors.foreign_route);
    expect(buttonLabels()).toContain(settingsStrings.pocketRetryButton);
  });

  it("keeps the switch beside a dead QR when the feature is off but its route was left behind", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({ url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: false });
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: false }));
    pocketMocks.setPocketEnabled.mockResolvedValue(baseSetup({ enabled: true, managed: true }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketUnreachableNote);
    expect(isOn()).toBe(false);
    await act(async () => theSwitch().click());
    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(true);
  });

  it("names the missing step below the QR when Tailscale was disconnected after publishing", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({ url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: false });
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true }, { tailscale_login: "todo", server: "ok", published: "ok" }),
    );
    await render();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketStagesHeading);
    expect(container.textContent).toContain(settingsStrings.pocketHintLogin);
    expect(container.textContent).not.toContain(settingsStrings.pocketUnreachableNote);
    expect(buttonLabels()).toEqual(["Tailscale を開く", "確かめ直す", "URL をコピー"]);
  });

  it.each(["funnel_in_use", "settings_failed"] as const)("explains %s in words of its own", async (error) => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, error }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketErrors[error]);
    expect(container.textContent).not.toContain(settingsStrings.pocketUnknownError);
    expect(buttonLabels()).toContain(settingsStrings.pocketRetryButton);
  });

  const published = { url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: true };
  const blocked = (error: "funnel_stopped" | "funnel_external") => baseSetup({
    error,
    enabled: true,
    external: error === "funnel_external",
    app_install_url: "https://testflight.apple.com/join/XXXX",
    app_install_qr_svg: QR_SVG,
  }, { server: error === "funnel_external" ? "ok" : "todo" });

  it.each(["funnel_stopped", "funnel_external"] as const)(
    "hides both QR codes and the URL and explains %s on opening",
    async (error) => {
      pocketMocks.getPocketEntry.mockResolvedValue(published);
      const unsafe = blocked(error);
      unsafe.stages.published = "ok";
      pocketMocks.getPocketSetup.mockResolvedValue(unsafe);
      await render();
      expect(container.querySelector("svg")).toBeNull();
      expect(container.textContent).not.toContain(POCKET_URL);
      expect(container.textContent).toContain(settingsStrings.pocketErrors[error]);
      expect(container.textContent).toContain("Funnel");
      expect(container.textContent).not.toContain(settingsStrings.pocketHintServerRetrying);
      expect(container.textContent).not.toContain(settingsStrings.pocketHintPublish);
      expect(container.querySelector("[data-stage]:last-child")?.getAttribute("data-stage")).toBe("todo");
      expect(pocketMocks.getPocketEntry).not.toHaveBeenCalled();
      if (error === "funnel_external") {
        expect(container.textContent).toContain("このポケットは、インターネットからも届く状態です");
        expect(container.textContent).not.toContain(settingsStrings.pocketErrors.funnel_stopped);
      }
    },
  );

  const advance = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  };

  it("waits for saved settings and retries a failed read without turning Pocket on", async () => {
    vi.useFakeTimers();
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValueOnce(
      baseSetup({ starting: true, error: "settings_retrying" }, { server: "ok", published: "ok" }),
    ).mockResolvedValue(baseSetup({ error: "settings_unreadable" }));
    await render();
    expect(container.textContent).toContain("設定を読み直しています");
    expect(buttonLabels()).toEqual([settingsStrings.pocketDisableButton]);
    await advance(3000);
    expect(container.textContent).toContain("設定を読み込めませんでした");
    expect(container.textContent).not.toContain(settingsStrings.pocketHintServerRetrying);
    expect(buttonLabels()).toEqual([settingsStrings.pocketRetryButton, settingsStrings.pocketDisableButton]);
    await advance(30000);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(2);
    expect(pocketMocks.getPocketEntry).not.toHaveBeenCalled();

    pocketMocks.retryPocketSettings.mockResolvedValue(baseSetup());
    await act(async () => { buttonByLabel(settingsStrings.pocketRetryButton).click(); });
    expect(pocketMocks.retryPocketSettings).toHaveBeenCalledTimes(1);
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
    expect(isOn()).toBe(false);
    expect(theSwitch().disabled).toBe(false);
    expect(buttonLabels()).not.toContain(settingsStrings.pocketRetryButton);
  });

  it("ignores a pending settings check after turning Pocket off", async () => {
    vi.useFakeTimers();
    const waiting = baseSetup({ starting: true, error: "settings_retrying" });
    let resolveCheck!: (value: typeof waiting) => void;
    pocketMocks.getPocketSetup.mockResolvedValueOnce(waiting)
      .mockReturnValueOnce(new Promise((resolve) => { resolveCheck = resolve; }));
    pocketMocks.setPocketEnabled.mockResolvedValue(baseSetup());
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    await render();
    await advance(3000);
    await act(async () => { buttonByLabel(settingsStrings.pocketDisableButton).click(); });
    await act(async () => { resolveCheck(waiting); });
    await advance(30000);
    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(false);
    expect(isOn()).toBe(false);
    expect(theSwitch().disabled).toBe(false);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer Funnel warning when a settings retry finishes late", async () => {
    let resolveRetry!: (value: ReturnType<typeof baseSetup>) => void;
    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup({ error: "settings_unreadable" }))
      .mockResolvedValue(blocked("funnel_stopped"));
    pocketMocks.retryPocketSettings.mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    await render();
    await act(async () => { buttonByLabel(settingsStrings.pocketRetryButton).click(); });
    await act(async () => { eventMocks.listen.mock.calls[0][1](); });
    await act(async () => { resolveRetry(baseSetup({ enabled: true, managed: true })); });
    expect(container.textContent).toContain(settingsStrings.pocketErrors.funnel_stopped);
    expect(pocketMocks.getPocketEntry).not.toHaveBeenCalled();
    expect(container.querySelector("svg")).toBeNull();
  });

  it("restores the QR after a settings retry finds the server enabled", async () => {
    const running = baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" });
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.getPocketSetup.mockResolvedValueOnce(running)
      .mockResolvedValue(baseSetup({
        enabled: true, error: "settings_unreadable", app_install_url: "https://example.com/app", app_install_qr_svg: QR_SVG,
      }));
    await render();
    expect(container.querySelector("svg")).not.toBeNull();
    await act(async () => { buttonByLabel(settingsStrings.pocketRefreshButton).click(); });
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).not.toContain(POCKET_URL);
    expect(container.querySelector("[data-testid='pocket-stages']")).toBeNull();
    expect(buttonLabels()).toEqual([settingsStrings.pocketRetryButton, settingsStrings.pocketDisableButton]);

    pocketMocks.retryPocketSettings.mockResolvedValue(running);
    await act(async () => { buttonByLabel(settingsStrings.pocketRetryButton).click(); });
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
    expect(container.textContent).toContain(POCKET_URL);
    expect(isOn()).toBe(true);
    expect(theSwitch().disabled).toBe(false);
  });

  it.each([
    ["disable_failed", "オフを保存できませんでした。次に起動すると、また動くことがあります"],
    ["cleanup_failed", "ログイン情報のコピーを消せませんでした"],
  ])("keeps the stop action available after %s even while locally off", async (error, message) => {
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, managed: true }));
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.setPocketEnabled.mockResolvedValueOnce(baseSetup({ error })).mockResolvedValue(baseSetup());
    await render();
    expect(isOn()).toBe(true);
    await act(async () => { theSwitch().click(); });
    expect(container.textContent).toContain(message);
    expect(buttonLabels()).toEqual([settingsStrings.pocketDisableButton]);
    expect(container.querySelector("svg")).toBeNull();

    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    await act(async () => { buttonByLabel(settingsStrings.pocketDisableButton).click(); });
    expect(pocketMocks.setPocketEnabled.mock.calls).toEqual([[false], [false]]);
    expect(container.textContent).not.toContain(message);
    expect(isOn()).toBe(false);
    expect(theSwitch().disabled).toBe(false);
  });

  it("withholds a healthy QR if the saved settings cannot be read during a check", async () => {
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true, starting: true, error: "settings_unreadable" },
        { server: "ok", published: "ok" }),
    );
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    await render();
    expect(pocketMocks.getPocketEntry).not.toHaveBeenCalled();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketErrors.settings_unreadable);
    expect(buttonLabels()).toEqual([settingsStrings.pocketRetryButton, settingsStrings.pocketDisableButton]);
  });

  it("shows a healthy private QR immediately during a background check", async () => {
    vi.useFakeTimers();
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true, starting: true }, { server: "ok", published: "ok" }),
    );
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    await render();
    expect(container.textContent).toContain(POCKET_URL);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).not.toContain(settingsStrings.pocketMissingHeading);
    expect(container.textContent).not.toContain(settingsStrings.pocketBusy);
    await advance(10000);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(1);
    expect(pocketMocks.getPocketEntry).toHaveBeenCalledTimes(1);
  });

  it("checks a Funnel warning every ten seconds and restores the QR after startup", async () => {
    vi.useFakeTimers();
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.getPocketSetup.mockResolvedValue(blocked("funnel_stopped"));
    await render();
    await advance(9999);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(2);
    expect(container.querySelector("svg")).toBeNull();

    pocketMocks.getPocketSetup.mockResolvedValueOnce(baseSetup({ enabled: true, starting: true }))
      .mockResolvedValue(baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }));
    await advance(10000);
    expect(container.textContent).toContain(settingsStrings.pocketBusy);
    expect(container.querySelector("svg")).toBeNull();
    await advance(3000);
    expect(container.textContent).toContain(POCKET_URL);
    expect(container.querySelector("svg")).not.toBeNull();
    await advance(30000);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(4);
    expect(pocketMocks.getPocketEntry).toHaveBeenCalledTimes(1);
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
  });

  it("hides an existing QR on a Funnel event and stops checking when the panel closes", async () => {
    vi.useFakeTimers();
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ external: true }, { server: "ok", published: "ok" }));
    await render();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(eventMocks.listen).toHaveBeenCalledWith("mycmux://pocket-funnel", expect.any(Function));
    const notify = eventMocks.listen.mock.calls[0][1];
    let resolveSetup!: (value: ReturnType<typeof blocked>) => void;
    pocketMocks.getPocketSetup.mockReturnValueOnce(new Promise((resolve) => { resolveSetup = resolve; }));
    await act(async () => { notify(); });
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).not.toContain(POCKET_URL);
    await act(async () => { resolveSetup(blocked("funnel_external")); });
    expect(container.textContent).toContain(settingsStrings.pocketErrors.funnel_external);
    pocketMocks.getPocketSetup.mockRejectedValueOnce(new Error("cannot read status"));
    await advance(10000);
    expect(container.textContent).toContain(settingsStrings.pocketErrors.funnel_external);
    expect(container.querySelector("svg")).toBeNull();
    await act(async () => { root.render(null); });
    expect(eventMocks.unlisten).toHaveBeenCalledTimes(2);
    await advance(30000);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(3);
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
  });

  it("shows a private external server again on the next check without switching it on", async () => {
    vi.useFakeTimers();
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.getPocketSetup.mockResolvedValueOnce(blocked("funnel_external"))
      .mockResolvedValue(baseSetup({ external: true }, { server: "ok", published: "ok" }));
    await render();
    await advance(10000);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(POCKET_URL);
    expect(pocketMocks.setPocketEnabled).not.toHaveBeenCalled();
    await advance(30000);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(2);
  });

  it("keeps a private QR and does not poll when only another site uses Funnel", async () => {
    vi.useFakeTimers();
    pocketMocks.getPocketEntry.mockResolvedValue(published);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ external: true }, { server: "ok", published: "ok" }));
    await render();
    await advance(30000);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(POCKET_URL);
    expect(pocketMocks.getPocketSetup).toHaveBeenCalledTimes(1);
    expect(pocketMocks.getPocketEntry).toHaveBeenCalledTimes(1);
  });

  it("offers no retry button when all is well", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({ url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: true });
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }),
    );
    await render();
    expect(buttonLabels()).not.toContain(settingsStrings.pocketRetryButton);
    expect(isOn()).toBe(true);
  });

  it("every new on-screen string is plain Japanese without internal words", () => {
    const leaves: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "string") leaves.push(v);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(Object.fromEntries(Object.entries(settingsStrings).filter(([k]) => k.startsWith("pocket"))));
    for (const text of leaves) {
      expect(text, text).not.toMatch(/serve_failed|bundle|sidecar|supervis|\/pocket\/api/i);
    }
    expect(settingsStrings.pocketMissingBody).toContain("確かめ直す");
  });
});
