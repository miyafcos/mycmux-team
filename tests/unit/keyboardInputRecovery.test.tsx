// @vitest-environment jsdom
import type { Terminal } from "@xterm/xterm";
import { ipc } from "./fixtures/accountManagementAppShell";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import AppShell from "../../src/components/layout/AppShell";
import KeybindingsModal from "../../src/components/layout/KeybindingsModal";
import { keybindingStrings } from "../../src/components/layout/keybindingStrings";
import { registerTerminalFocusSync } from "../../src/components/terminal/terminalFocusHelpers";
import { focusController } from "../../src/lib/focusController";
import { useUiStore } from "../../src/stores/uiStore";
import { OVERLAY_EXIT_MS } from "../../src/hooks/useDeferredUnmount";
import { cancelAppConfirmations, confirm } from "../../src/lib/appConfirmation";
import { observeRendererInput } from "../../src/lib/rendererInputDiagnostics";

vi.mock("../../src/components/workspace/WorkspaceView", () => ({ default: () =>
  <div data-test-workspace><textarea className="xterm-helper-textarea" /><input type="search" /><input aria-label="Rename" /></div> }));

async function closeDialogs(overlap: boolean) {
  ipc.current = ipc.child = "main";
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const observer = observeRendererInput()!;
  const press = (key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key, ctrlKey: key === ",", bubbles: true, cancelable: true,
    }));
  });
  try {
    await act(async () => root.render(<AppShell />));
    const workspace = host.querySelector("[data-test-workspace]")!;
    expect(workspace.closest("[inert]")).toBeNull();
    const answer = confirm("Test confirmation");
    if (overlap) {
      const cancel = document.activeElement;
      expect(host.querySelectorAll("[aria-modal=true]")).toHaveLength(1);
      await press(",");
      expect(host.querySelectorAll("[aria-modal=true]")).toHaveLength(1);
      // A WebView can also forward a key straight to the window.
      await act(async () => {
        for (const target of [window, document]) {
          target.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true, cancelable: true }));
        }
      });
      expect(host.querySelectorAll("[aria-modal=true]")).toHaveLength(1);
      expect(document.activeElement).toBe(cancel);
    }
    await press("Escape");
    await expect(answer).resolves.toBe(false);
    if (!overlap) {
      await press(",");
      expect(host.querySelector("[aria-modal=true]")).not.toBeNull();
    }
    await press("Escape");
    await act(async () => vi.advanceTimersByTimeAsync(OVERLAY_EXIT_MS + 1));
    expect(observer.take()).toMatchObject({ bodyInert: false, modal: false });
    const fields = workspace.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea");
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      // jsdom does not enforce inert. Check both the ancestors and delivery.
      expect(field.closest("[inert], [aria-hidden=true]")).toBeNull();
      field.focus();
      expect(document.activeElement).toBe(field);
      const received: string[] = [];
      for (const type of ["keydown", "compositionstart", "beforeinput", "compositionend"]) {
        field.addEventListener(type, event => received.push(event.type));
      }
      const send = (event: Event) => expect(field.dispatchEvent(event)).toBe(true);
      const init = { bubbles: true, cancelable: true };
      send(new KeyboardEvent("keydown", { ...init, key: "a" }));
      send(new CompositionEvent("compositionstart", init));
      send(new KeyboardEvent("keydown", { ...init, key: "Process", isComposing: true }));
      send(new InputEvent("beforeinput", { ...init, inputType: "insertCompositionText", data: "あ", isComposing: true }));
      send(new CompositionEvent("compositionend", { ...init, data: "あ" }));
      expect(received).toEqual(["keydown", "compositionstart", "keydown", "beforeinput", "compositionend"]);
    }
  } finally {
    observer.stop();
    cancelAppConfirmations();
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

it("restores workspace input after closing confirmation and shortcuts in sequence", async () => {
  await closeDialogs(false);
});

it("restores workspace input after Ctrl+, during confirmation and two Escapes", async () => {
  await closeDialogs(true);
});

it("keeps confirmation keys out of a pending shortcut rebind", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClose = vi.fn();
  try {
    await act(async () => root.render(<KeybindingsModal onClose={onClose} />));
    const panel = document.querySelector<HTMLElement>("[role=dialog]")!;
    const rebind = [...panel.querySelectorAll("button")].find(button => button.textContent === keybindingStrings.rebind)!;
    await act(async () => rebind.click());
    expect(panel.textContent).toContain(keybindingStrings.pressKeys);
    const answer = confirm("Continue?");
    const escape = (isComposing: boolean) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", isComposing, bubbles: true, cancelable: true,
      }));
    });
    await escape(true);
    expect(document.querySelector("[data-cmux-app-confirmation]")).not.toBeNull();
    await escape(false);
    await expect(answer).resolves.toBe(false);
    expect(panel.textContent).toContain(keybindingStrings.pressKeys);
    await escape(false);
    expect(panel.textContent).not.toContain(keybindingStrings.pressKeys);
    expect(onClose).not.toHaveBeenCalled();
    await escape(false);
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    cancelAppConfirmations();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("distinguishes DOM terminal activation from document focus at each click", async () => {
  vi.useFakeTimers();
  const docFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const observer = observeRendererInput()!;
  const element = document.body.appendChild(document.createElement("div"));
  element.className = "xterm";
  const field = element.appendChild(document.createElement("textarea"));
  field.className = "xterm-helper-textarea";
  const term = { element, focus: () => field.focus() } as Terminal;
  const sessionId = "test-terminal";
  const previous = useUiStore.getState();
  const unregister = registerTerminalFocusSync(term, sessionId, () => true);
  try {
    // A child view or another app could own native input. jsdom only
    // models the primary document here, not the WebView2 handoff itself.
    focusController.commit("pointer", sessionId);
    await vi.advanceTimersByTimeAsync(600);
    expect(document.activeElement).toBe(field);
    element.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    docFocus.mockReturnValue(true);
    element.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    expect(observer.take()).toMatchObject({ active: "xterm", fieldClicks: 2, unfocusedFieldClicks: 1 });
  } finally {
    unregister();
    focusController.clearSession(sessionId);
    useUiStore.setState(previous);
    observer.stop();
    element.remove();
    docFocus.mockRestore();
    vi.useRealTimers();
  }
});
