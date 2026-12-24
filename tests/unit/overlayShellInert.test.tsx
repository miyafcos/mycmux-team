// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OverlayShell } from "../../src/components/common/OverlayShell";
import { cancelAppConfirmations, confirm } from "../../src/lib/appConfirmation";

let container: HTMLDivElement;
let root: Root;

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function overlays(states: Array<{ id: string; closing?: boolean }>) {
  return states.map(({ id, closing }) => (
    <OverlayShell
      key={id}
      id={id}
      open
      closing={closing}
      onClose={() => {}}
      ariaLabel={id}
    >
      {id}
    </OverlayShell>
  ));
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  cancelAppConfirmations();
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
});

describe("OverlayShell portal background isolation", () => {
  it("portals to body and makes only non-overlay body children inert", () => {
    const background = document.createElement("main");
    document.body.insertBefore(background, container);

    act(() => root.render(overlays([{ id: "one" }])));

    const portalRoot = document.querySelector<HTMLElement>("[data-cmux-overlay-root]");
    expect(portalRoot?.parentElement).toBe(document.body);
    expect(portalRoot?.hasAttribute("inert")).toBe(false);
    expect(portalRoot?.hasAttribute("aria-hidden")).toBe(false);
    expect(background.hasAttribute("inert")).toBe(true);
    expect(background.getAttribute("aria-hidden")).toBe("true");
  });

  it("keeps the background inert until the final overlay closes", () => {
    const background = document.createElement("main");
    document.body.insertBefore(background, container);

    act(() => root.render(overlays([{ id: "one" }, { id: "two" }])));
    expect(background.hasAttribute("inert")).toBe(true);
    expect(document.querySelectorAll("[data-cmux-overlay-root]")).toHaveLength(2);

    act(() => root.render(overlays([{ id: "two" }])));
    expect(background.hasAttribute("inert")).toBe(true);

    act(() => root.render([]));
    expect(background.hasAttribute("inert")).toBe(false);
    expect(background.hasAttribute("aria-hidden")).toBe(false);
  });

  it("restores the exact prior inert and aria-hidden states", () => {
    const plain = document.createElement("main");
    const explicitFalse = document.createElement("aside");
    explicitFalse.setAttribute("aria-hidden", "false");
    const preInert = document.createElement("footer");
    preInert.setAttribute("inert", "");
    preInert.setAttribute("aria-hidden", "legacy");
    document.body.prepend(plain, explicitFalse, preInert);

    act(() => root.render(overlays([{ id: "one" }])));
    expect([plain, explicitFalse, preInert].every((element) => element.hasAttribute("inert"))).toBe(true);
    expect([plain, explicitFalse, preInert].every((element) => element.getAttribute("aria-hidden") === "true")).toBe(true);

    act(() => root.render([]));
    expect(plain.hasAttribute("inert")).toBe(false);
    expect(plain.hasAttribute("aria-hidden")).toBe(false);
    expect(explicitFalse.hasAttribute("inert")).toBe(false);
    expect(explicitFalse.getAttribute("aria-hidden")).toBe("false");
    expect(preInert.hasAttribute("inert")).toBe(true);
    expect(preInert.getAttribute("aria-hidden")).toBe("legacy");
  });

  it.each(["confirmation", "settings"])("keeps isolation when %s opens first and closes first", async first => {
    const original = document.createElement("button");
    original.setAttribute("aria-hidden", "false");
    const locked = document.createElement("aside");
    locked.setAttribute("inert", "");
    locked.setAttribute("aria-hidden", "legacy");
    document.body.prepend(original, locked);
    const openSettings = () => act(() => root.render(overlays([{ id: "settings" }])));
    const closeSettings = () => act(() => root.render([]));
    if (first === "settings") openSettings();
    const answer = confirm("Continue?");
    const cancel = document.activeElement;
    if (first === "confirmation") openSettings();
    const panel = document.getElementById("settings")!;
    expect(panel.closest("[inert]")).not.toBeNull();
    expect(document.activeElement).toBe(cancel);
    expect(cancel?.closest("[inert]")).toBeNull();
    const decline = () => cancel!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    if (first === "settings") closeSettings();
    else {
      decline();
      expect(panel.closest("[inert]")).toBeNull();
    }
    expect(original.hasAttribute("inert")).toBe(true);
    expect(original.getAttribute("aria-hidden")).toBe("true");
    if (first === "settings") decline();
    else closeSettings();
    await expect(answer).resolves.toBe(false);
    expect(original.hasAttribute("inert")).toBe(false);
    expect(original.getAttribute("aria-hidden")).toBe("false");
    expect(locked.hasAttribute("inert")).toBe(true);
    expect(locked.getAttribute("aria-hidden")).toBe("legacy");
  });

  it.each(["confirmation", "settings"])("returns keys to the terminal when %s opens and closes first", async first => {
    const field = document.body.appendChild(document.createElement("textarea"));
    field.className = "xterm-helper-textarea";
    field.focus();
    const openSettings = () => act(() => root.render(overlays([{ id: "settings" }])));
    const closeSettings = () => act(() => root.render([]));
    if (first === "settings") openSettings();
    const answer = confirm("Continue?");
    const cancel = document.activeElement;
    if (first === "confirmation") openSettings();
    if (first === "settings") closeSettings();
    expect(document.activeElement).toBe(cancel);
    cancel!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect(answer).resolves.toBe(false);
    if (first === "confirmation") {
      const settings = document.getElementById("settings")!;
      expect.soft(document.activeElement).toBe(settings);
      expect(field.closest("[inert]")).not.toBeNull();
      act(() => root.render(overlays([{ id: "settings", closing: true }])));
      expect(field.closest("[inert]")).not.toBeNull();
      closeSettings();
    }
    // No click or explicit focus between dismissal and the next keystroke.
    expect(document.activeElement).toBe(field);
    const keys: string[] = [];
    field.onkeydown = event => { keys.push(event.key); };
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(keys).toEqual(["a"]);
  });

  it("returns to the foremost uncovered dialog, preserving an existing field in it", async () => {
    const field = document.body.appendChild(document.createElement("input"));
    field.focus();
    act(() => root.render(overlays([{ id: "settings" }])));
    const settings = document.getElementById("settings")!;
    const search = settings.appendChild(document.createElement("input"));
    search.focus();
    const first = confirm("Continue?");
    cancelAppConfirmations();
    await expect(first).resolves.toBe(false);
    expect(document.activeElement).toBe(search);

    const next = confirm("Continue?");
    act(() => root.render(overlays([{ id: "settings" }, { id: "help" }])));
    cancelAppConfirmations();
    await expect(next).resolves.toBe(false);
    expect(document.activeElement).toBe(document.getElementById("help"));
    act(() => root.render([]));
    expect(document.activeElement).toBe(field);
  });

  it("does not steal focus from a newer editor when an overlapping dialog finishes closing", async () => {
    const field = document.body.appendChild(document.createElement("textarea"));
    field.focus();
    act(() => root.render(overlays([{ id: "settings" }])));
    const answer = confirm("Continue?");
    cancelAppConfirmations();
    await expect(answer).resolves.toBe(false);
    act(() => root.render(overlays([{ id: "settings", closing: true }])));
    const editor = document.body.appendChild(document.createElement("input"));
    editor.focus();
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    act(() => root.render([]));
    expect(document.activeElement).toBe(editor);
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });

  it("leaves a closing settings dialog inert when a confirmation above it ends", async () => {
    act(() => root.render(overlays([{ id: "settings" }])));
    const answer = confirm("Continue?");
    act(() => root.render(overlays([{ id: "settings", closing: true }])));
    cancelAppConfirmations();
    await expect(answer).resolves.toBe(false);
    const panel = document.getElementById("settings")!;
    expect(panel.closest("[inert]")).not.toBeNull();
    expect(panel.closest("[aria-hidden=true]")).not.toBeNull();
    expect(container.hasAttribute("inert")).toBe(true);
    act(() => root.render([]));
    expect(container.hasAttribute("inert")).toBe(false);
  });

  it("does not acquire background inert while closing", () => {
    const background = document.createElement("main");
    document.body.insertBefore(background, container);

    act(() => root.render(overlays([{ id: "closing", closing: true }])));

    expect(background.hasAttribute("inert")).toBe(false);
    expect(background.hasAttribute("aria-hidden")).toBe(false);
    expect(document.querySelector("[data-cmux-overlay-root]")?.hasAttribute("inert")).toBe(true);
  });
});
