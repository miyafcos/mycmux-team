// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGroupingDrag } from "../../src/hooks/useGroupingDrag";
import { cancelAppConfirmations, confirm } from "../../src/lib/appConfirmation";
import { observeRendererInput } from "../../src/lib/rendererInputDiagnostics";

const onMove = vi.fn();
const onToggleTab = vi.fn();

function EditPanel() {
  const { onTabPointerDown, ghost } = useGroupingDrag({
    enabled: true, mode: "edit", revisionToken: 1, layoutRevision: "a",
    plan: {
      planId: "plan", title: "Test", rationale: "", strategy: "project", warnings: [], unassignedTabIds: [],
      groups: [{ groupId: "g", title: "Group", tabIds: ["a"], layout: null, adopted: true,
        disposition: "reorganize", destination: { kind: "new_workspace", proposedName: "Group" } }],
    },
    selectedTabIds: new Set(["a"]), validDropIds: new Set(["keep-current"]), targetsByDropId: new Map(),
    dropNames: new Map(), tabLabels: new Map(), onToggleTab, onMove,
  });
  return <div className="cmux-tab-grouping">
    <button onPointerDown={event => onTabPointerDown(event, "a")}>Drag</button>
    <input aria-label="Rename" />
    <div data-drop-id="keep-current" />
    {ghost}
  </div>;
}

let host: HTMLDivElement;
let root: Root;
let input: HTMLInputElement;
let observer: NonNullable<ReturnType<typeof observeRendererInput>>;
const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observer = observeRendererInput()!;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<EditPanel />));
  input = host.querySelector("input")!;
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true, value: () => [host.querySelector("[data-drop-id]")!],
  });
});

afterEach(async () => {
  cancelAppConfirmations();
  observer.stop();
  await act(async () => root.unmount());
  host.remove();
  if (originalHitTest) Object.defineProperty(document, "elementsFromPoint", originalHitTest);
  else Reflect.deleteProperty(document, "elementsFromPoint");
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function pointer(type: string, buttons: number, pointerType = "mouse", pointerId = 1) {
  return new PointerEvent(type, {
    pointerType, pointerId, isPrimary: true, bubbles: true, cancelable: true, buttons,
    clientX: type === "pointerdown" ? 0 : 30,
  });
}

const press = (key: string) => new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });

async function start(pointerType = "mouse") {
  await act(async () => host.querySelector("button")!.dispatchEvent(pointer("pointerdown", 1, pointerType)));
}

async function move(buttons: number, pointerType = "mouse", pointerId = 1) {
  await act(async () => {
    window.dispatchEvent(pointer("pointermove", buttons, pointerType, pointerId));
    await vi.advanceTimersByTimeAsync(100);
  });
}

it("blocks ordinary keys during an actual grouping drag until Escape", async () => {
  await start();
  await move(1);
  input.focus();
  expect(input.dispatchEvent(press("a"))).toBe(false);
  expect(observer.take()).toMatchObject({ grouping: true, keydown: 1, docKeydown: 0 });
  await act(async () => input.dispatchEvent(press("Escape")));
  observer.take();
  expect(input.dispatchEvent(press("b"))).toBe(true);
  expect(observer.take()).toMatchObject({ grouping: false, keydown: 1, docKeydown: 1 });
});

it.each(["throws", "is not acquired"])(
  "recovers a release outside the webview before the first drag frame when capture %s", async failure => {
    let released = false;
    const source = host.querySelector("button")!;
    const capture = vi.fn(() => {
      if (released && failure === "throws") throw new DOMException("Pointer released", "NotFoundError");
    });
    source.setPointerCapture = capture;
    if (failure === "is not acquired") source.hasPointerCapture = () => !released;
    await start();
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", {
        pointerType: "mouse", pointerId: 1, isPrimary: true, buttons: 1, clientX: 7, bubbles: true,
      }));
      expect(capture).not.toHaveBeenCalled();
      released = true; // No pointerup or pointercancel reaches this window.
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    await move(0);
    input.focus();
    expect(input.dispatchEvent(press("a"))).toBe(true);
    expect(observer.take()).toMatchObject({ grouping: false, keydown: 1, docKeydown: 1 });
    expect(document.querySelector("[data-grouping-ghost]")).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
    expect(onToggleTab).not.toHaveBeenCalled();
  },
);

it("keeps a real drop when capture fails during the pointerup flush", async () => {
  host.querySelector("button")!.setPointerCapture = () => { throw new DOMException("Pointer released", "NotFoundError"); };
  await start();
  await act(async () => {
    window.dispatchEvent(pointer("pointermove", 1));
    window.dispatchEvent(pointer("pointerup", 0));
  });
  expect(onMove).toHaveBeenCalledExactlyOnceWith(["a"], { kind: "unassigned" }, expect.any(String));
});

it("lets pointerup win a zero-button move and lost capture in the same task", async () => {
  const source = host.querySelector("button")!;
  source.setPointerCapture = () => {};
  source.hasPointerCapture = () => false;
  await start();
  await move(1);
  await move(0, "mouse", 2);
  expect(observer.take()?.grouping).toBe(true);
  await act(async () => {
    window.dispatchEvent(pointer("pointermove", 0));
    window.dispatchEvent(pointer("pointerup", 0));
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(onMove).toHaveBeenCalledExactlyOnceWith(["a"], { kind: "unassigned" }, expect.any(String));
});

it("keeps a captured mouse drag despite a zero-button move until pointerup", async () => {
  const source = host.querySelector("button")!;
  source.setPointerCapture = () => {};
  source.hasPointerCapture = id => id === 1;
  await start();
  await move(1);
  await move(0);
  expect(observer.take()?.grouping).toBe(true);
  await act(async () => window.dispatchEvent(pointer("pointerup", 0)));
  expect(onMove).toHaveBeenCalledExactlyOnceWith(["a"], { kind: "unassigned" }, expect.any(String));
});

it.each([["Enter", "Enter"], ["Space", " "]])(
  "leaves %s on the foreground confirmation button during a grouping drag", async (_code, key) => {
    await start();
    await move(1);
    expect(observer.take()?.grouping).toBe(true);
    const answer = confirm("Test confirmation");
    const cancel = document.querySelector<HTMLButtonElement>("[data-cmux-app-confirmation] button")!;
    expect(document.activeElement).toBe(cancel);
    const received = vi.fn();
    cancel.addEventListener("keydown", received);
    expect(cancel.dispatchEvent(press(key))).toBe(true);
    expect(received).toHaveBeenCalledOnce();
    // jsdom does not perform native button activation after a keyboard event.
    cancel.click();
    await expect(answer).resolves.toBe(false);
    await act(async () => window.dispatchEvent(press("Escape")));
    expect(input.dispatchEvent(press("a"))).toBe(true);
    expect(onMove).not.toHaveBeenCalled();
  },
);

it("keeps keys available when the mouse returns with no button held", async () => {
  await start();
  // The button was released outside the webview before capture. Neither
  // pointerup nor pointercancel reached the window.
  await move(0);
  input.focus();
  expect(input.dispatchEvent(press("a"))).toBe(true);
  expect(observer.take()).toMatchObject({ grouping: false, keydown: 1, docKeydown: 1 });
  expect(input.dispatchEvent(press("Escape"))).toBe(true);
  await act(async () => window.dispatchEvent(pointer("pointerup", 0)));
  expect(onMove).not.toHaveBeenCalled();
  expect(onToggleTab).not.toHaveBeenCalled();
});

it("clears a queued first frame without intercepting rename composition or the next click", async () => {
  await start();
  await act(async () => {
    window.dispatchEvent(pointer("pointermove", 1));
    window.dispatchEvent(pointer("pointermove", 0));
    await vi.advanceTimersByTimeAsync(100);
  });
  input.focus();
  input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  expect(input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Process", isComposing: true, bubbles: true, cancelable: true,
  }))).toBe(true);
  expect(input.dispatchEvent(new InputEvent("beforeinput", {
    data: "あ", inputType: "insertCompositionText", isComposing: true, bubbles: true, cancelable: true,
  }))).toBe(true);
  expect(observer.take()).toMatchObject({ grouping: false, composing: true, docKeydown: 1, beforeinput: 1 });
  input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "あ" }));
  expect(observer.take()?.composing).toBe(false);
  await start();
  await act(async () => window.dispatchEvent(pointer("pointerup", 0)));
  expect(onToggleTab).toHaveBeenCalledExactlyOnceWith("a");
  expect(onMove).not.toHaveBeenCalled();
});

it.each(["pen", "touch"])("keeps a %s drag with zero reported buttons", async pointerType => {
  host.querySelector("button")!.hasPointerCapture = () => false;
  await start(pointerType);
  await move(0, pointerType);
  await move(0, pointerType);
  expect(observer.take()?.grouping).toBe(true);
  await act(async () => window.dispatchEvent(pointer("pointerup", 0, pointerType)));
  expect(onMove).toHaveBeenCalledExactlyOnceWith(["a"], { kind: "unassigned" }, expect.any(String));
});

it("ignores another pointer and allows a zero-button move after dragging starts", async () => {
  await start();
  await move(0, "mouse", 2);
  await move(1);
  expect(observer.take()?.grouping).toBe(true);
  await move(0);
  await act(async () => window.dispatchEvent(pointer("pointerup", 0)));
  expect(onMove).toHaveBeenCalledExactlyOnceWith(["a"], { kind: "unassigned" }, expect.any(String));
});

it("allows a real drop before the first animation frame", async () => {
  await start();
  await act(async () => {
    window.dispatchEvent(pointer("pointermove", 1));
    window.dispatchEvent(pointer("pointerup", 0));
  });
  expect(onMove).toHaveBeenCalledExactlyOnceWith(["a"], { kind: "unassigned" }, expect.any(String));
});
