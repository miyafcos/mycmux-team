// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsTab } from "../../src/components/settings/tabs/NotificationsTab";
import { TabsAndInputTab } from "../../src/components/settings/tabs/TabsAndInputTab";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { agentTabStrings } from "../../src/components/terminal/agentTabStrings";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const switchFor = (label: string) => {
  const found = container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);
  if (!found) throw new Error(`Switch not found: ${label}`);
  return found;
};

const notificationsOn = {
  notificationsEnabled: true,
  notificationSoundEnabled: true,
  toastAiActivityEnabled: true,
  toastUserActionEnabled: true,
  toastSystemEnabled: true,
};

beforeEach(() => {
  useSettingsStore.setState({
    ...notificationsOn,
    groupingApplyAnimationEnabled: useSettingsStore.getInitialState().groupingApplyAnimationEnabled,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("notification settings", () => {
  it("says under the master switch what still shows, and links to the automation screen", () => {
    const onNavigate = vi.fn();
    act(() => root.render(<NotificationsTab onNavigate={onNavigate} />));
    expect(switchFor("お知らせを出す").closest(".cmux-set-row")!.textContent).toContain("オフでも、失敗とエラーは出る");
    expect(container.querySelectorAll('input[type="checkbox"], input[type="radio"], select')).toHaveLength(0);
    const link = Array.from(container.querySelectorAll("button")).find((item) => item.textContent === "開く")!;
    expect(link.closest(".cmux-set-row")!.textContent).toContain("回答待ち・検査の不合格・送り忘れ");
    expect(link.closest(".cmux-set-row")!.textContent).toContain("「作業の補助と自動化」で決める");
    act(() => link.click());
    expect(onNavigate).toHaveBeenCalledWith("automation");
  });

  it("dims and takes out of reach everything below the master switch while it is off", () => {
    useSettingsStore.setState({ notificationsEnabled: false });

    act(() => root.render(<NotificationsTab />));

    for (const label of ["音を鳴らす", "AI が自動で行った作業の結果", "自分がした操作の結果", "接続とシステム"]) {
      expect(switchFor(label).disabled).toBe(true);
      expect(switchFor(label).getAttribute("aria-checked")).toBe("true");
      expect(switchFor(label).closest("[inert]")).not.toBeNull();
    }
    expect(switchFor("お知らせを出す").disabled).toBe(false);
    expect(switchFor("お知らせを出す").closest("[inert]")).toBeNull();
    const below = container.querySelectorAll(".cmux-set-card")[1];
    expect(below.classList.contains("is-off")).toBe(true);
    expect(below.hasAttribute("inert")).toBe(true);
  });

  it("turns each switch without changing the others", () => {
    act(() => root.render(<NotificationsTab />));

    const expected = { ...notificationsOn };
    for (const [label, key] of [
      ["AI が自動で行った作業の結果", "toastAiActivityEnabled"],
      ["音を鳴らす", "notificationSoundEnabled"],
      ["自分がした操作の結果", "toastUserActionEnabled"],
      ["接続とシステム", "toastSystemEnabled"],
      ["お知らせを出す", "notificationsEnabled"],
    ] as const) {
      act(() => switchFor(label).click());
      expected[key] = false;
      expect(useSettingsStore.getState()).toMatchObject(expected);
    }
  });
});

describe("tab and input settings keep every operation they had", () => {
  it("has one row per thing, with switches, side-by-side buttons and check boxes", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Win32");
    expect(useSettingsStore.getInitialState().groupingApplyAnimationEnabled).toBe(true);
    act(() => root.render(<TabsAndInputTab />));

    expect(switchFor("並べ替えを動きで見せる").getAttribute("aria-checked")).toBe("true");
    const headings = [...container.querySelectorAll(".cmux-set-heading")].map((item) => item.textContent);
    expect(headings).toEqual(["タブ", "会話", "入力欄"]);
    const names = [...container.querySelectorAll(".cmux-set-name")].map((item) => item.textContent);
    expect(names).toEqual([
      "入力先の選び方",
      "見出しに出すボタン",
      "左の一覧にタブの出力を出す",
      "並べ替えを動きで見せる",
      "新しい切り離し方を使う",
      "エージェントのタブの中身",
      "前の会話を読む操作",
      "「⋮」に会話の履歴を出す",
      "タブの下に入力欄を出す",
    ]);
    expect(container.textContent).not.toContain("試す");
    const groups = [...container.querySelectorAll('[role="group"].cmux-set-seg')]
      .map((group) => [group.getAttribute("aria-label"), [...group.querySelectorAll("button")].map((item) => item.textContent)]);
    expect(groups).toEqual([
      ["入力先の選び方", ["クリック", "マウスを乗せる"]],
      ["エージェントのタブの中身", ["端末", "会話"]],
      ["前の会話を読む操作", ["上へスクロール", "端末の先頭で上へ", "ボタンとキー", "前の方式"]],
    ]);
    for (const label of ["左の一覧にタブの出力を出す", "並べ替えを動きで見せる", "「⋮」に会話の履歴を出す", "タブの下に入力欄を出す"]) {
      expect(switchFor(label)).toBeTruthy();
    }
  });

  it("documents the terminal default and the two current agent tab choices", () => {
    const guide = readFileSync("README.md", "utf8").split("### エージェントのタブを読みやすくしたい")[1].split("| したいこと")[0];
    const { settingTerminal, settingConversation, settingLabel } = agentTabStrings;
    expect(useSettingsStore.getInitialState().agentTabContent).toBe("terminal");
    expect(guide).toContain(`既定では「${settingTerminal}」`);
    expect(guide).toContain(`「${settingLabel}」で「${settingConversation}」`);
    expect(guide).toContain(`設定が「${settingTerminal}」のとき`);
    expect(guide).not.toContain("端末 (今まで)");
  });

  it("puts the short note of each row beside its name, and keeps no radio buttons or select boxes", () => {
    act(() => root.render(<TabsAndInputTab />));

    const notes = Object.fromEntries([...container.querySelectorAll(".cmux-set-row")].map((row) => [
      row.querySelector(".cmux-set-name")!.textContent,
      row.querySelector(".cmux-set-note")?.textContent ?? null,
    ]));
    expect(notes).toMatchObject({
      "入力先の選び方": "打った文字が入るタブ",
      "見出しに出すボタン": "「⋮」にも出る",
      "左の一覧にタブの出力を出す": "最後の 1 行・少し重くなる",
      "並べ替えを動きで見せる": "タブ再配置のとき",
      "エージェントのタブの中身": "タブごとのボタンでも変えられる",
      "前の会話を読む操作": "前の方式は、直近 200 件まで",
      "「⋮」に会話の履歴を出す": null,
      "タブの下に入力欄を出す": "Enter で送信・Shift+Enter で改行",
    });
    expect(container.querySelectorAll('input[type="radio"], select')).toHaveLength(0);
  });

  it.each([
    ["Win32", "試験中・タブを別のウィンドウへ移す操作"],
    ["MacIntel", "Mac 用の試験中・タブを別のウィンドウへ移す操作"],
  ])("switches the new way of moving tabs out on %s", (platform, note) => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
    useSettingsStore.setState({ nativePaneTearoutEnabled: false });
    act(() => root.render(<TabsAndInputTab />));
    const toggle = switchFor("新しい切り離し方を使う");
    expect(toggle.closest(".cmux-set-row")!.querySelector(".cmux-set-note")?.textContent).toBe(note);
    act(() => toggle.click());
    expect(useSettingsStore.getState().nativePaneTearoutEnabled).toBe(true);
  });

  it.each([
    ["右にタブを開く", "showSplitRightButton"],
    ["下にタブを開く", "showSplitDownButton"],
  ] as const)("checks %s on its own", (label, key) => {
    useSettingsStore.setState({ showSplitRightButton: true, showSplitDownButton: true });
    act(() => root.render(<TabsAndInputTab />));
    const box = [...container.querySelectorAll("label")].find((item) => item.textContent === label)!.querySelector("input")!;
    act(() => box.click());
    expect(useSettingsStore.getState()[key]).toBe(false);
    expect([useSettingsStore.getState().showSplitRightButton, useSettingsStore.getState().showSplitDownButton].filter(Boolean)).toHaveLength(1);
  });

  it.each([
    ["並べ替えを動きで見せる", "groupingApplyAnimationEnabled"],
    ["左の一覧にタブの出力を出す", "sidebarLiveTailEnabled"],
    ["「⋮」に会話の履歴を出す", "showTerminalHistoryButton"],
    ["タブの下に入力欄を出す", "paneComposerEnabled"],
  ] as const)("switches %s", (label, key) => {
    const before = useSettingsStore.getState()[key];
    act(() => root.render(<TabsAndInputTab />));
    act(() => switchFor(label).click());
    expect(useSettingsStore.getState()[key]).toBe(!before);
  });

  it("chooses how earlier conversation is read", () => {
    act(() => root.render(<TabsAndInputTab />));
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="前の会話を読む操作"] button')];
    for (const [index, mode] of [[1, "boundary"], [2, "manual"], [3, "legacy"], [0, "agent-wheel"]] as const) {
      act(() => buttons[index].click());
      expect(useSettingsStore.getState().conversationHistoryMode).toBe(mode);
      expect(buttons[index].getAttribute("aria-pressed")).toBe("true");
    }
  });
});
