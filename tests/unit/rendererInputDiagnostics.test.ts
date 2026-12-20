// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { initializeRendererHeartbeat } from "../../src/lib/perfDiagnostics";
import { observeRendererInput } from "../../src/lib/rendererInputDiagnostics";

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  invoke.mockClear();
  document.documentElement.removeAttribute("data-cmux-grouping-drag");
  document.body.removeAttribute("inert");
  document.body.replaceChildren();
});

function key() {
  return new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "private-key", code: "private-code" });
}

it("distinguishes prior cancellation, a later window block and ordinary xterm propagation", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const field = document.createElement("textarea");
  field.className = "xterm-helper-textarea private-class";
  field.value = "private-value";
  document.body.append(field);
  field.focus();
  window.addEventListener("keydown", e => e.preventDefault(), { capture: true, once: true });
  const stop = initializeRendererHeartbeat();
  try {
    expect(initializeRendererHeartbeat()).toBe(stop);
    expect(field.dispatchEvent(key())).toBe(false);
    window.addEventListener("keydown", e => {
      e.preventDefault();
      e.stopImmediatePropagation();
    }, { capture: true, once: true });
    expect(field.dispatchEvent(key())).toBe(false);
    field.addEventListener("keydown", e => e.stopPropagation(), { once: true });
    expect(field.dispatchEvent(key())).toBe(true);
    window.dispatchEvent(key()); // Forwarded shortcuts can skip the document.
    field.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    field.dispatchEvent(new InputEvent("beforeinput", { data: "private-text", bubbles: true }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0]).toBe("report_renderer_heartbeat");
    expect(invoke.mock.calls[0][1].heartbeat.focus).toBe(false);
    expect(invoke.mock.calls[0][1].heartbeat.input).toEqual({
      active: "xterm", keydown: 4, prevented: 1, synthetic: 4, docKeydown: 2,
      pointerdown: 1, fieldClicks: 0, unfocusedFieldClicks: 0, beforeinput: 1,
      composing: false, grouping: false, bodyInert: false, modal: false,
    });
    expect(JSON.stringify(invoke.mock.calls)).not.toContain("private");
    field.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(invoke.mock.calls[1][1].heartbeat.input).toMatchObject({
      keydown: 0, prevented: 0, synthetic: 0, docKeydown: 0, pointerdown: 1, beforeinput: 0,
    });
  } finally { stop(); }
});

it("counts clicks on the active field at click time rather than heartbeat time", () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const input = observeRendererInput()!;
  const field = document.createElement("input");
  field.value = "private-value";
  document.body.append(field);
  field.focus();
  const click = () => field.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }));
  try {
    expect(click()).toBe(true);
    focus.mockReturnValue(true);
    expect(click()).toBe(true);
    field.click();
    const sample = input.take();
    expect(sample).toMatchObject({ fieldClicks: 2, unfocusedFieldClicks: 1 });
    expect(JSON.stringify(sample)).not.toContain("private");
    expect(input.take()).toMatchObject({ fieldClicks: 0, unfocusedFieldClicks: 0 });
  } finally { input.stop(); }
  click();
  expect(input.take()).toMatchObject({ fieldClicks: 0, unfocusedFieldClicks: 0 });
});

it("attributes a terminal surface click only to its own active textarea", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const input = observeRendererInput()!;
  const terminal = document.createElement("div");
  terminal.className = "xterm";
  const field = document.createElement("textarea");
  field.className = "xterm-helper-textarea";
  const screen = document.createElement("canvas");
  terminal.append(field, screen);
  const other = terminal.cloneNode(true) as HTMLElement;
  const button = document.createElement("button");
  document.body.append(terminal, other, button);
  const click = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  try {
    field.focus();
    click(other.querySelector("canvas")!);
    click(button);
    expect(input.take()).toMatchObject({ fieldClicks: 0, unfocusedFieldClicks: 0 });
    click(screen);
    expect(input.take()).toMatchObject({ fieldClicks: 1, unfocusedFieldClicks: 1 });
    button.focus();
    click(button);
    expect(input.take()).toMatchObject({ fieldClicks: 0, unfocusedFieldClicks: 0 });
  } finally { input.stop(); }
});

it("samples flags across intervals and detaches capture listeners on disposal", () => {
  const input = observeRendererInput()!;
  const field = document.createElement("input");
  field.setAttribute("aria-modal", "true");
  document.body.append(field);
  field.focus();
  try {
    field.dispatchEvent(new CompositionEvent("compositionstart", { data: "private-composition" }));
    document.documentElement.dataset.cmuxGroupingDrag = "1";
    document.body.setAttribute("inert", "");
    expect(input.take()).toMatchObject({ composing: true, grouping: true, bodyInert: true, modal: true });
    expect(input.take()?.composing).toBe(true);
    field.dispatchEvent(new CompositionEvent("compositionend"));
    document.documentElement.removeAttribute("data-cmux-grouping-drag");
    document.body.removeAttribute("inert");
    field.removeAttribute("aria-modal");
    expect(input.take()).toMatchObject({ composing: false, grouping: false, bodyInert: false, modal: false });
  } finally { input.stop(); }
  field.dispatchEvent(key());
  field.dispatchEvent(new Event("pointerdown"));
  field.dispatchEvent(new CompositionEvent("compositionstart"));
  expect(input.take()).toMatchObject({ keydown: 0, docKeydown: 0, pointerdown: 0, composing: false });
});

it("does not serialize custom tags, arbitrary roles, class names, labels or session IDs", () => {
  const input = observeRendererInput()!;
  try {
    for (const [tag, role, expected] of [
      ["input", "private-role", "input"], ["textarea", "", "textarea"],
      ["private-tag", "private-role", "other"], ["div", "textbox", "textbox"],
      ["input", "searchbox", "searchbox"], ["button", "", "button"],
    ]) {
      const el = document.createElement(tag);
      el.tabIndex = 0;
      el.className = "private-class";
      el.setAttribute("role", role);
      el.setAttribute("aria-label", "private-label");
      el.textContent = "private-content";
      document.body.append(el);
      el.focus();
      const snapshot = input.take();
      expect(snapshot?.active).toBe(expected);
      expect(JSON.stringify(snapshot)).not.toContain("private");
      el.setAttribute("data-composer-session", "private-session");
      const withSession = input.take();
      expect(withSession?.active).toBe(expected);
      expect(JSON.stringify(withSession)).not.toContain("private");
    }
  } finally { input.stop(); }
});

it("keeps sending heartbeats if an optional DOM snapshot fails", async () => {
  vi.useFakeTimers();
  const stop = initializeRendererHeartbeat();
  try {
    vi.spyOn(document, "activeElement", "get").mockImplementationOnce(() => { throw new Error("missing DOM"); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[0][1].heartbeat.input).toBeUndefined();
    expect(invoke.mock.calls[1][1].heartbeat.input.active).toBe("body");
  } finally { stop(); }
});
