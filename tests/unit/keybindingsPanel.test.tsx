// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import KeybindingsModal, { KeybindingsPanel } from "../../src/components/layout/KeybindingsModal";
import { DEFAULT_KEYBINDINGS, eventMatchesShortcut } from "../../src/lib/keybindings";
import { useKeybindingStore } from "../../src/stores/keybindingStore";

const expectedActions = [
  "sidebar.toggle", "settings.keybindings", "crsm.palette", "tab.sweep", "dashboard.open",
  "dashboard.column.prev", "dashboard.column.next", "dashboard.column.close", "dashboard.column.pin",
  "workspace.new", "workspace.new.advanced", "workspace.next", "workspace.prev", "workspace.close",
  "workspace.jump.1", "workspace.jump.2", "workspace.jump.3", "workspace.jump.4", "workspace.jump.5",
  "workspace.jump.6", "workspace.jump.7", "workspace.jump.8", "workspace.jump.9",
  "pane.focus.left", "pane.focus.right", "pane.focus.up", "pane.focus.down",
  "pane.split.right", "pane.split.down", "pane.close", "pane.reopen", "pane.zoom.toggle",
  "pane.tab.next", "pane.tab.prev", "pane.attention.next", "pane.tab.pin.toggle",
  "terminal.search", "composer.focus",
];

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useKeybindingStore.getState().resetAll();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<KeybindingsPanel embedded />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useKeybindingStore.getState().resetAll();
  vi.unstubAllGlobals();
});

const bound = (action: keyof typeof DEFAULT_KEYBINDINGS) => useKeybindingStore.getState().keybindings[action];
const row = (action: string) => host.querySelector<HTMLElement>(`[data-action="${action}"]`)!;
const key = (action: string) => row(action).querySelector<HTMLButtonElement>("[data-key]")!;
const labels = (action: string) => [...row(action).querySelectorAll("button")].map((b) => b.textContent);
const click = (element: HTMLElement) => act(async () => element.click());
const clickIn = (action: string, label: string) =>
  click([...row(action).querySelectorAll("button")].find((b) => b.textContent === label)!);
const press = (init: KeyboardEventInit) => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
});
const jumpOpener = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

describe("keyboard shortcut settings", () => {
  it("keeps every action, with the nine workspace numbers folded into one row", async () => {
    expect(host.querySelectorAll("[data-action]")).toHaveLength(expectedActions.length - 9);
    expect(host.textContent).toContain("番号のワークスペースへ");
    expect(row("pane.tab.next").textContent).toContain("同じ枠の次のタブ");
    expect(row("pane.tab.prev").textContent).toContain("同じ枠の前のタブ");
    expect(row("pane.attention.next").textContent).toContain("次の要対応のタブへ");
    expect(jumpOpener().textContent).toContain("Ctrl+1 – 9");

    await click(jumpOpener());
    expect([...host.querySelectorAll("[data-action]")].map((e) => e.getAttribute("data-action")).sort())
      .toEqual([...expectedActions].sort());

    await click(key("workspace.jump.4"));
    await press({ key: "F4", ctrlKey: true });
    expect(bound("workspace.jump.4")).toBe("ctrl+f4");
    expect(labels("workspace.jump.4")).toEqual(["戻す", "Ctrl+F4"]);
    await click(jumpOpener());
    expect(jumpOpener().textContent).toContain("9 個");
    expect(jumpOpener().textContent).not.toContain("– 9");
  });

  it("counts assigned keys instead of starting a range at 使わない", async () => {
    await click(jumpOpener());
    await click(key("workspace.jump.1"));
    await clickIn("workspace.jump.1", "使わない");
    await click(jumpOpener());
    expect(jumpOpener().textContent).toContain("8 個");
    expect(jumpOpener().textContent).not.toContain("– 9");
    await click(jumpOpener());
    await clickIn("workspace.jump.1", "戻す");
    await click(jumpOpener());
    expect(jumpOpener().textContent).toContain("Ctrl+1 – 9");
  });

  it("changes a shortcut by pressing the keys themselves, modifiers first", async () => {
    await click(key("sidebar.toggle"));
    expect(key("sidebar.toggle").textContent).toBe("キーを押す…");
    await press({ key: "Control", ctrlKey: true });
    await press({ key: "Shift", ctrlKey: true, shiftKey: true });
    expect(bound("sidebar.toggle")).toBe("ctrl+b");
    await press({ key: "J", ctrlKey: true, shiftKey: true });
    expect(bound("sidebar.toggle")).toBe("ctrl+shift+j");
    expect(key("sidebar.toggle").textContent).toBe("Ctrl+Shift+J");
  });

  it("records and matches Ctrl and the numpad plus key without closing a tab on Ctrl alone", async () => {
    await click(key("pane.close"));
    const plus = { key: "+", code: "NumpadAdd", ctrlKey: true };
    await press(plus);
    expect(bound("pane.close")).toBe("ctrl+plus");
    expect(key("pane.close").textContent).toBe("Ctrl++");
    const store = useKeybindingStore.getState();
    const ctrl = new KeyboardEvent("keydown", { key: "Control", ctrlKey: true });
    const ctrlPlus = new KeyboardEvent("keydown", plus);
    expect(store.getActionsForEvent(ctrl)).toEqual([]);
    expect(store.getActionsForEvent(ctrlPlus)).toEqual(["pane.close"]);
    expect(eventMatchesShortcut(ctrl, bound("pane.close"))).toBe(false);
    expect(eventMatchesShortcut(ctrlPlus, bound("pane.close"))).toBe(true);
  });

  it("ignores a modifier-only override on assignment and reload", async () => {
    await act(async () => useKeybindingStore.getState().setOverride("pane.close", "ctrl+shift"));
    expect(useKeybindingStore.getState().overrides).toEqual({});
    await act(async () => useKeybindingStore.getState().hydrateOverrides({ "pane.close": "ctrl" }));
    expect(useKeybindingStore.getState().overrides).toEqual({});
    expect(bound("pane.close")).toBe("ctrl+alt+w");
    expect(useKeybindingStore.getState().getActionsForEvent(
      new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }),
    )).toEqual([]);
  });

  it("can set 使わない and やめる with the mouse", async () => {
    await click(key("tab.sweep"));
    expect(labels("tab.sweep")).toEqual(["使わない", "やめる", "キーを押す…"]);
    await clickIn("tab.sweep", "やめる");
    expect(bound("tab.sweep")).toBe("ctrl+shift+k");

    await click(key("tab.sweep"));
    await clickIn("tab.sweep", "使わない");
    expect(bound("tab.sweep")).toBe("");
    expect(labels("tab.sweep")).toEqual(["戻す", "使わない"]);

    expect(useKeybindingStore.getState().getActionsForShortcut("ctrl+shift+k")).toEqual([]);
  });

  it("takes a bare Backspace as 使わない, but records it with a modifier", async () => {
    await click(key("tab.sweep"));
    await press({ key: "Backspace" });
    expect(bound("tab.sweep")).toBe("");
    await click(key("tab.sweep"));
    await press({ key: "Backspace", ctrlKey: true, altKey: true });
    expect(bound("tab.sweep")).toBe("ctrl+alt+backspace");
  });

  it("shows 戻す only on a row that differs from the initial value", async () => {
    expect([...host.querySelectorAll("[data-action] button")].map((b) => b.textContent)).not.toContain("戻す");
    await click(key("sidebar.toggle"));
    await press({ key: "F8" });
    expect([...host.querySelectorAll("[data-action] button")].filter((b) => b.textContent === "戻す")).toHaveLength(1);
    await clickIn("sidebar.toggle", "戻す");
    expect(bound("sidebar.toggle")).toBe("ctrl+b");
    expect(labels("sidebar.toggle")).toEqual(["Ctrl+B"]);
  });

  it("names the other action on both rows when two shortcuts collide", async () => {
    await click(key("tab.sweep"));
    await press({ key: "b", ctrlKey: true });
    expect(row("tab.sweep").textContent).toContain("「左の一覧を出す・しまう」と重なっている");
    expect(row("sidebar.toggle").textContent).toContain("「タブ掃除を開く」と重なっている");
  });

  it("says on the folded row which shortcut one of the numbers collides with", async () => {
    await click(key("tab.sweep"));
    await press({ key: "3", ctrlKey: true });
    expect(row("tab.sweep").textContent).toContain("「ワークスペース 3 へ」と重なっている");
    expect(host.textContent).toContain("「タブ掃除を開く」と重なっている");
    await click(jumpOpener());
    expect(row("workspace.jump.3").textContent).toContain("「タブ掃除を開く」と重なっている");
  });

  it("puts everything back with one button", async () => {
    await act(async () => useKeybindingStore.getState().setOverride("pane.close", ""));
    await click([...host.querySelectorAll("button")].find((b) => b.textContent === "すべて初期設定に戻す")!);
    expect(useKeybindingStore.getState().overrides).toEqual({});
  });

  it("has the same rows in the standalone window, which keeps 閉じる", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<KeybindingsModal onClose={onClose} />));
    const panel = document.querySelector<HTMLElement>("[role=dialog]")!;
    expect(panel.querySelectorAll("[data-action]")).toHaveLength(expectedActions.length - 9);
    await click([...panel.querySelectorAll("button")].find((b) => b.textContent === "閉じる")!);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
