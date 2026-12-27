/** @vitest-environment jsdom */

/**
 * The New Workspace dialog, walked the way a person walks it: pick an agent,
 * type a model, press Launch — then feed what came out into buildInitialPanes,
 * which is what actually starts the pane. Checking the dialog alone would not
 * prove the choice survives the trip to launchEnv.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WorkspaceSetup, { type WorkspaceSetupResult } from "../../src/components/setup/WorkspaceSetup";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { setupStrings } from "../../src/components/setup/setupStrings";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderDialog(props: {
  defaultCwd?: string;
  onLaunch?: (result: WorkspaceSetupResult) => void;
}) {
  const onLaunch = props.onLaunch ?? (() => {});
  act(() => {
    root.render(
      <WorkspaceSetup
        defaultCwd={props.defaultCwd}
        onLaunch={onLaunch}
        onCancel={() => {}}
      />,
    );
  });
}

/** React tracks its own value, so a plain assignment is ignored. */
function setControlValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function agentSelect(index = 0): HTMLSelectElement {
  const selects = Array.from(container.querySelectorAll("select")).filter((select) =>
    Array.from(select.options).some((option) => option.value === "shell"),
  );
  const select = selects[index];
  if (!select) throw new Error(`no agent select at slot ${index}`);
  return select;
}

function modelInput(index = 0): HTMLInputElement {
  const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[list]'));
  const input = inputs[index];
  if (!input) throw new Error(`no model input at slot ${index}`);
  return input;
}

function effortSelect(index = 0): HTMLSelectElement {
  const selects = Array.from(container.querySelectorAll("select")).filter((select) =>
    Array.from(select.options).some((option) => option.value === "" && option.textContent === "思考量（既定）"),
  );
  const select = selects[index];
  if (!select) throw new Error(`no effort select at slot ${index}`);
  return select;
}

function clickLaunch() {
  const launch = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === setupStrings.launch,
  );
  if (!launch) throw new Error("Launch button is missing");
  act(() => {
    launch.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("WorkspaceSetup", () => {
  it("shows the grid dimensions in Japanese", () => {
    renderDialog({});
    const buttons = Array.from(container.querySelectorAll("button"), button => button.textContent);
    expect(buttons).toEqual(expect.arrayContaining(["1画面", "2列", "2行", "3列×2行"]));
  });

  it("offers the launcher menu, a shell, and every launchable agent", () => {
    renderDialog({});
    const labels = Array.from(agentSelect().options).map((option) => option.textContent);
    expect(labels).toEqual([
      "> 起動メニュー",
      "$ シェル",
      "Claude Code",
      "Codex",
      "claude-codex",
      "Grok",
      "agy",
      "Hermes",
      "Oh My Pi",
      "Cursor",
    ]);
    // Web rows need a webview, not a PTY, so the dialog must not offer them.
    expect(labels.some((label) => label?.includes("(Web)"))).toBe(false);
  });

  it("focuses the name on open and returns to the previous input on Escape after composition", async () => {
    const onLaunch = vi.fn();
    const show = (open: boolean): void => root.render(<>
      <textarea />
      {open && <WorkspaceSetup onLaunch={onLaunch} onCancel={() => show(false)} />}
    </>);
    act(() => show(false));
    const editor = container.querySelector("textarea")!;
    editor.focus();
    act(() => show(true));
    const name = container.querySelector("input")!;
    expect(document.activeElement).toBe(name);
    const escape = (isComposing: boolean) => new KeyboardEvent("keydown", {
      key: "Escape", isComposing, bubbles: true, cancelable: true,
    });
    act(() => { name.dispatchEvent(escape(true)); });
    expect(document.activeElement).toBe(name);
    act(() => { name.dispatchEvent(escape(false)); });
    await Promise.resolve();
    expect(name.isConnected).toBe(false);
    expect(document.activeElement).toBe(editor);
    expect(onLaunch).not.toHaveBeenCalled();
  });

  it("opens the named workspace from the keyboard", () => {
    const onLaunch = vi.fn();
    renderDialog({ onLaunch });
    const name = container.querySelector("input")!;
    expect(document.activeElement).toBe(name);
    setControlValue(name, "資料");
    act(() => { name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ name: "資料" }));
  });

  it.each(["name", "folder"])("does not open the workspace for the Enter that accepts a conversion on a Mac in the %s", field => {
    const onLaunch = vi.fn();
    renderDialog({ onLaunch });
    const input = container.querySelectorAll("input")[field === "name" ? 0 : 1];
    setControlValue(input, "ひかりスタ");
    const press = (keyCode: number) => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode, bubbles: true })); });
    press(229);
    expect(onLaunch).not.toHaveBeenCalled();
    press(13);
    expect(onLaunch).toHaveBeenCalledOnce();
  });

  it("seeds the folder and names the workspace after it", () => {
    renderDialog({ defaultCwd: "C:/Users/example/cmux-for-linux-dev-master" });
    const folder = Array.from(container.querySelectorAll<HTMLInputElement>("input")).find(
      (input) => input.value.includes("cmux-for-linux-dev-master"),
    );
    expect(folder).toBeDefined();
    const nameField = container.querySelector<HTMLInputElement>("input");
    expect(nameField?.placeholder).toBe("cmux-for-linux-dev-master");
  });

  it("hides model and effort until an agent is picked", () => {
    renderDialog({});
    expect(container.querySelectorAll("input[list]")).toHaveLength(0);

    setControlValue(agentSelect(), "codex");
    expect(container.querySelectorAll("input[list]")).toHaveLength(1);

    // A plain shell takes no flags either.
    setControlValue(agentSelect(), "shell");
    expect(container.querySelectorAll("input[list]")).toHaveLength(0);
  });

  it("offers the tiers each CLI actually accepts", () => {
    renderDialog({});
    setControlValue(agentSelect(), "codex");
    const datalist = container.querySelector("datalist");
    expect(Array.from(datalist?.querySelectorAll("option") ?? []).map((o) => o.value)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
    // With no model chosen Codex offers low through max plus "ultra" above it;
    // the current models no longer take "none" (Luna, when chosen, stops at max).
    expect(Array.from(effortSelect().options).map((o) => o.value)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);

    setControlValue(agentSelect(), "claude");
    expect(Array.from(effortSelect().options).map((o) => o.value)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("drops a model that would be read as a flag, but keeps the agent", () => {
    let result: WorkspaceSetupResult | undefined;
    renderDialog({ onLaunch: (value) => { result = value; } });
    setControlValue(agentSelect(), "claude");
    setControlValue(modelInput(), "--dangerous");
    clickLaunch();

    // The dialog carries the raw text; the launch path is what refuses it.
    expect(result?.paneSpecs[0]?.target).toBe("claude");
    const { panes } = useWorkspaceLayoutStore
      .getState()
      .buildInitialPanes("ws-test", "1x1", result!.paneSpecs);
    expect(panes[0].tabs[0].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "claude" });
  });

  it("carries the picked agent, model and effort into the pane's launch env", () => {
    let result: WorkspaceSetupResult | undefined;
    renderDialog({
      defaultCwd: "C:/work/repo",
      onLaunch: (value) => { result = value; },
    });
    setControlValue(agentSelect(), "codex");
    setControlValue(modelInput(), "gpt-5.6-terra");
    setControlValue(effortSelect(), "high");
    clickLaunch();

    expect(result).toMatchObject({
      name: "repo",
      gridTemplateId: "1x1",
      cwd: "C:/work/repo",
      paneSpecs: { 0: { target: "codex", model: "gpt-5.6-terra", effort: "high" } },
    });

    const { panes } = useWorkspaceLayoutStore
      .getState()
      .buildInitialPanes("ws-test", "1x1", result!.paneSpecs);
    expect(panes[0].tabs[0].launchEnv).toEqual({
      MYCMUX_LAUNCH_TARGET: "codex",
      MYCMUX_LAUNCH_MODEL: "gpt-5.6-terra",
      MYCMUX_LAUNCH_EFFORT: "high",
    });
    // The tab identifies as codex before it starts, so the tab bar colours it.
    expect(panes[0].tabs[0].agentKind).toBe("codex");
  });

  it("leaves a pane on the launcher menu when nothing is picked", () => {
    let result: WorkspaceSetupResult | undefined;
    renderDialog({ onLaunch: (value) => { result = value; } });
    clickLaunch();

    const { panes } = useWorkspaceLayoutStore
      .getState()
      .buildInitialPanes("ws-test", "1x1", result!.paneSpecs);
    expect(panes[0].tabs[0].launchEnv).toBeUndefined();
    expect(panes[0].agentId).toBe("shell-starter");
  });
});
