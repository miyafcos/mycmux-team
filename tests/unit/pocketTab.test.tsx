// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pocketMocks = vi.hoisted(() => ({
  getPocketEntry: vi.fn(),
}));

vi.mock("../../src/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/ipc")>()),
  ...pocketMocks,
}));

import { PocketTab } from "../../src/components/settings/tabs/PocketTab";
import { settingsStrings } from "../../src/components/settings/settingsStrings";

const POCKET_URL = "https://pc.example.ts.net/pocket/";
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
      qr_svg: "",
      reachable: false,
    });

    await render();

    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).toContain(settingsStrings.pocketMissingHeading);
  });

  it("S1FR-011: distinguishes initial loading, lookup failure, and confirmed unpublished states without mixing notices", async () => {
    let resolvePending!: (value: { url: string; qr_svg: string; reachable: boolean }) => void;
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
      resolvePending({ url: "", qr_svg: "", reachable: false });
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
    const published = { url: POCKET_URL, qr_svg: QR_SVG, reachable: true };
    const unpublished = { url: "", qr_svg: "", reachable: false };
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
});
