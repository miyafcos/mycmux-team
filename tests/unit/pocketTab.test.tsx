// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pocketMocks = vi.hoisted(() => ({
  getPocketEntry: vi.fn(),
  getPocketSetup: vi.fn(),
  setPocketEnabled: vi.fn(),
}));
const shellMocks = vi.hoisted(() => ({ open: vi.fn() }));

vi.mock("@tauri-apps/plugin-shell", () => ({ open: shellMocks.open }));

vi.mock("../../src/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/ipc")>()),
  ...pocketMocks,
}));

import { PocketTab, TAILSCALE_DOWNLOAD_URL, TAILSCALE_HTTPS_ADMIN_URL } from "../../src/components/settings/tabs/PocketTab";
import { settingsStrings } from "../../src/components/settings/settingsStrings";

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
    // The setup panel is optional: by default it cannot be read, which must
    // leave the QR / URL behaviour below exactly as it was.
    pocketMocks.getPocketSetup.mockReset();
    pocketMocks.getPocketSetup.mockResolvedValue(null);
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
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toContain("更新");
  });

  it("S1R-018 / S1FR-011: keeps phone guidance concise and matches confirmed reachability facts", async () => {
    expect(settingsStrings.pocketDescription).not.toContain("ホーム画面に追加すれば");
    expect(settingsStrings.pocketDescription.length).toBeLessThanOrEqual(60);
    expect(settingsStrings.pocketUnreachableNote).toContain("更新");
    expect(settingsStrings.pocketUnreachableNote).not.toContain("サーバを再起動");
    expect(settingsStrings.pocketMissingBody).toContain("更新");

    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: false,
    });
    await render();
    const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["URLをコピー", "更新"]);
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
  const buttonLabels = () => [...container.querySelectorAll("button")].map((b) => b.textContent);
  const buttonByLabel = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;

  it("offers the enable button while the feature is off, and lists every step", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup());

    await render();

    expect(container.textContent).toContain(settingsStrings.pocketMissingHeading);
    expect(buttonLabels()).toContain(settingsStrings.pocketEnableButton);
    expect(buttonLabels()).not.toContain(settingsStrings.pocketDisableButton);
    const stages = [...container.querySelectorAll("[data-stage]")];
    expect(stages.map((n) => n.getAttribute("data-stage"))).toEqual(["ok", "ok", "ok", "todo", "todo"]);
    expect(container.textContent).toContain(settingsStrings.pocketStageServer);
    expect(container.textContent).toContain(settingsStrings.pocketStagePublished);
  });

  it("pressing the button turns the feature on, then reloads the entry to show the new QR", async () => {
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
    await act(async () => {
      buttonByLabel(settingsStrings.pocketEnableButton).click();
    });

    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(true);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toContain(POCKET_URL);
    // The stop button is there because mycmux runs the server.
    expect(buttonLabels()).toEqual(["URLをコピー", "更新", settingsStrings.pocketDisableButton]);
  });

  it("the stop button turns the feature off and returns to the not-ready view", async () => {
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
    await act(async () => {
      buttonByLabel(settingsStrings.pocketDisableButton).click();
    });

    expect(pocketMocks.setPocketEnabled).toHaveBeenCalledWith(false);
    expect(container.querySelector("svg")).toBeNull();
    expect(buttonLabels()).toContain(settingsStrings.pocketEnableButton);
  });

  it("an already working server (not started by mycmux) shows its QR with no stop button", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({
      url: POCKET_URL,
      pair_url: PAIR_URL,
      qr_svg: QR_SVG,
      reachable: true,
    });
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ external: true }, { server: "ok", published: "ok" }));

    await render();

    expect(container.querySelector("svg")).not.toBeNull();
    expect(buttonLabels()).toEqual(["URLをコピー", "更新"]);
  });

  it.each([
    ["tailscale_installed", { tailscale_installed: "todo", tailscale_login: "waiting", https_certificate: "waiting", published: "waiting" }, settingsStrings.pocketHintInstall, TAILSCALE_DOWNLOAD_URL],
    ["tailscale_login", { tailscale_login: "todo", https_certificate: "waiting", published: "waiting" }, settingsStrings.pocketHintLogin, null],
    ["https_certificate", { https_certificate: "todo", published: "waiting" }, settingsStrings.pocketHintHttps, TAILSCALE_HTTPS_ADMIN_URL],
  ])("says what to do when the step %s is missing", async (_name, stages, hint, link) => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, managed: true }, stages as Record<string, string>));

    await render();

    expect(container.textContent).toContain(hint);
    const linkLabel = link
      ? [...container.querySelectorAll("button")].find((b) => b.textContent === (link === TAILSCALE_DOWNLOAD_URL ? settingsStrings.pocketHintInstallLink : settingsStrings.pocketHintHttpsLink))
      : null;
    if (link) {
      expect(linkLabel).toBeTruthy();
      await act(async () => {
        linkLabel!.click();
      });
      expect(shellMocks.open).toHaveBeenCalledWith(link);
    } else {
      expect(shellMocks.open).not.toHaveBeenCalled();
      // The login hint also tells the user about the iPhone side.
      expect(settingsStrings.pocketHintLogin).toContain("iPhone");
    }
  });

  it("only the first missing step gets a hint", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true }, { tailscale_login: "todo", https_certificate: "waiting", published: "waiting" }),
    );
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketHintLogin);
    expect(container.textContent).not.toContain(settingsStrings.pocketHintHttps);
    expect(container.textContent).not.toContain(settingsStrings.pocketHintServer);
  });

  it("says so, with no enable button, when this build carries no server", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ bundle_present: false, error: "no_bundle" }));
    await render();
    // Said once, not again as a failure.
    expect(container.textContent!.split(settingsStrings.pocketNoBundle)).toHaveLength(2);
    expect(buttonLabels()).not.toContain(settingsStrings.pocketEnableButton);
    expect(container.querySelector("[data-testid='pocket-stages']")).toBeNull();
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
    expect(buttonLabels()).toEqual(["URLをコピー", "更新"]);
  });

  it("still shows the setup steps and the install link when the entry cannot be read because Tailscale is not installed", async () => {
    pocketMocks.getPocketEntry.mockRejectedValue(new Error("failed to query tailscale serve status"));
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({}, { tailscale_installed: "todo", tailscale_login: "waiting", https_certificate: "waiting", published: "waiting" }),
    );

    await render();

    expect(container.textContent).toContain(settingsStrings.pocketEntryError);
    const stages = [...container.querySelectorAll("[data-stage]")];
    expect(stages.map((n) => n.getAttribute("data-stage"))).toEqual(["todo", "waiting", "waiting", "todo", "waiting"]);
    expect(container.textContent).toContain(settingsStrings.pocketHintInstall);
    await act(async () => {
      buttonByLabel(settingsStrings.pocketHintInstallLink).click();
    });
    expect(shellMocks.open).toHaveBeenCalledWith(TAILSCALE_DOWNLOAD_URL);
    expect(buttonLabels()).toContain(settingsStrings.pocketEnableButton);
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
    expect(buttonLabels()).not.toContain(settingsStrings.pocketEnableButton);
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

  it("offers the enable button beside a dead QR when the feature is off but its route was left behind", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({ url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: false });
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: false }));
    pocketMocks.setPocketEnabled.mockResolvedValue(baseSetup({ enabled: true, managed: true }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketUnreachableNote);
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === settingsStrings.pocketEnableButton);
    expect(button).toBeDefined();
    await act(async () => button!.click());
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
  });

  it.each(["funnel_in_use", "settings_failed"] as const)("explains %s in words of its own", async (error) => {
    pocketMocks.getPocketEntry.mockResolvedValue(EMPTY_ENTRY);
    pocketMocks.getPocketSetup.mockResolvedValue(baseSetup({ enabled: true, error }));
    await render();
    expect(container.textContent).toContain(settingsStrings.pocketErrors[error]);
    expect(container.textContent).not.toContain(settingsStrings.pocketUnknownError);
    expect(buttonLabels()).toContain(settingsStrings.pocketRetryButton);
  });

  it("offers no retry button when all is well", async () => {
    pocketMocks.getPocketEntry.mockResolvedValue({ url: POCKET_URL, pair_url: PAIR_URL, qr_svg: QR_SVG, reachable: true });
    pocketMocks.getPocketSetup.mockResolvedValue(
      baseSetup({ enabled: true, managed: true }, { server: "ok", published: "ok" }),
    );
    await render();
    expect(buttonLabels()).not.toContain(settingsStrings.pocketRetryButton);
    expect(buttonLabels()).toContain(settingsStrings.pocketDisableButton);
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
    expect(settingsStrings.pocketEnableButton.length).toBeLessThanOrEqual(20);
    expect(settingsStrings.pocketDisableButton.length).toBeLessThanOrEqual(20);
    expect(settingsStrings.pocketMissingBody).toContain("更新");
  });
});
