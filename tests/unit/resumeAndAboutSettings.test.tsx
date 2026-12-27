// @vitest-environment jsdom

import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn().mockResolvedValue("0.91.5") }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../src/lib/windowContext", () => ({
  hasWindowRole: () => true,
  isMainWindow: () => true,
  windowLabel: () => "main",
  useWindowRole: () => true,
  subscribeWindowRole: () => () => {},
}));
vi.mock("../../src/components/feedback/feedbackApi", () => ({
  getFeedbackDestinationStatus: vi.fn().mockResolvedValue({ configured: true }),
  saveFeedbackDestination: vi.fn(),
  removeFeedbackDestination: vi.fn(),
}));

import { AppInfoTab } from "../../src/components/settings/tabs/AppInfoTab";
import { ResumeTab } from "../../src/components/settings/tabs/ResumeTab";
import { useSettingsStore } from "../../src/stores/settingsStore";
import * as ipc from "../../src/lib/ipc";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const names = () => [...host.querySelectorAll(".cmux-set-name")].map((e) => e.textContent);
const rowOf = (name: string) => [...host.querySelectorAll<HTMLElement>(".cmux-set-row")]
  .find((row) => row.querySelector(".cmux-set-name")?.textContent === name)!;
const click = (element: HTMLElement) => act(async () => element.click());

describe("resume settings", () => {
  it("has one thing per row and keeps every choice working", async () => {
    useSettingsStore.setState({
      crsmShowClaude: true, crsmShowCodex: true, crsmShowClaudeCodex: true, hideSessionsWithoutUserMessages: false,
      launcherHiddenIds: ["web-grok"],
    });
    const onOpen = vi.fn();
    const onClose = vi.fn();
    await act(async () => root.render(<ResumeTab onOpenCrsmPalette={onOpen} onClose={onClose} />));

    expect(names()).toEqual(["前の会話を続ける", "一覧に出す会話", "自分の発言が無い会話を隠す", "前の配置に戻す"]);
    expect(host.querySelector('input[type="radio"]')).toBeNull();

    expect(rowOf("前の配置に戻す").querySelector(".cmux-set-note")?.textContent)
      .toBe("タブが大きく減る前と、ウィンドウを閉じたとき");
    const boxes = [...rowOf("一覧に出す会話").querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((box) => box.closest("label")?.textContent?.trim())).toEqual(["Claude Code", "Codex", "claude-codex", "Grok"]);
    expect(boxes[3].checked).toBe(true);
    for (const box of boxes) await click(box);
    await click(rowOf("自分の発言が無い会話を隠す").querySelector<HTMLButtonElement>('[role="switch"]')!);
    expect(useSettingsStore.getState()).toMatchObject({
      crsmShowClaude: false, crsmShowCodex: false, crsmShowClaudeCodex: false, hideSessionsWithoutUserMessages: true,
      launcherHiddenIds: ["web-grok", "grok-resume"],
    });
    const saved = JSON.parse(localStorage.getItem("mycmux-settings")!).state;
    expect(saved.launcherHiddenIds).toEqual(["web-grok", "grok-resume"]);
    expect(saved).not.toHaveProperty("crsmShowGrok");
    await click(boxes[3]);
    expect(useSettingsStore.getState().launcherHiddenIds).toEqual(["web-grok"]);

    await click(rowOf("前の会話を続ける").querySelector("button")!);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens and folds the saved layouts under the description", async () => {
    const list = vi.spyOn(ipc, "listLayoutBackups").mockResolvedValue({ startup: null, backups: [] });
    try {
      await act(async () => root.render(<ResumeTab />));
      const row = rowOf("前の配置に戻す");
      const opener = row.querySelector<HTMLButtonElement>(".cmux-set-opener")!;
      expect(opener.getAttribute("aria-expanded")).toBe("false");
      expect(list).toHaveBeenCalledOnce();
      expect(opener.textContent).toContain("0 つ");
      await click(opener);
      expect(opener.getAttribute("aria-expanded")).toBe("true");
      expect(list).toHaveBeenCalledOnce();
      expect(row.nextElementSibling?.id).toBe(opener.getAttribute("aria-controls"));
      expect(row.nextElementSibling?.textContent).toContain("戻せる配置はありません");
      await click(opener);
      expect(opener.getAttribute("aria-expanded")).toBe("false");
      expect(host.textContent).not.toContain("戻せる配置はありません");
      expect(row.querySelector(".cmux-set-note")?.textContent).toBe("タブが大きく減る前と、ウィンドウを閉じたとき");
    } finally {
      list.mockRestore();
    }
  });
});

describe("app info settings", () => {
  it("explains why updates are off in a test profile", async () => {
    await vi.mocked(invoke).withImplementation(
      async (command) => command === "get_test_profile" ? "test" : null,
      async () => {
        await act(async () => root.render(<AppInfoTab />));
        expect(rowOf("mycmux 0.91.5").textContent).toContain("テスト用の設定では更新しません");
        expect(host.textContent).not.toContain("更新を確認");
      },
    );
  });

  it("lists the version, the destination, the licences and the trials, each folded", async () => {
    await act(async () => root.render(<AppInfoTab />));

    expect(names().filter((name) => name !== "この版で変わったこと")).toEqual([
      "mycmux 0.91.5", "改善の要望の送り先", "フォントのライセンス", "使っているソフトのライセンス", "接続の確認と開発者向けの機能",
    ]);
    expect([...rowOf("mycmux 0.91.5").querySelectorAll("button")].map((b) => b.textContent)).toEqual(["更新を確認"]);
    expect([...rowOf("改善の要望の送り先").querySelectorAll("button")].map((b) => b.textContent)).toEqual(["変える", "外す"]);
    expect(host.querySelector("pre")).toBeNull();
    expect(host.textContent).not.toContain("端末の表示の進み具合を診断用に記録する");

    await click(rowOf("接続の確認と開発者向けの機能").querySelector("button")!);
    expect(host.textContent).toContain("端末の表示の進み具合を診断用に記録する");
    // Folding keeps the trials mounted, so a running connection is not stopped.
    await click(rowOf("接続の確認と開発者向けの機能").querySelector("button")!);
    expect(host.querySelector<HTMLElement>("#cmux-about-dev")!.hidden).toBe(true);
  });
});
