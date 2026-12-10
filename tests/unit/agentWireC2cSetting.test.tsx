// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TabsAndInputTab } from "../../src/components/settings/tabs/TabsAndInputTab";

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn<(_event: string, callback: (event: { payload: unknown }) => void) => Promise<() => void>>(async () => () => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it("shows the next-run setting separately and writes it only on explicit input", async () => {
  const off = { runningEnabled: false, nextEnabled: false, readReason: "missing", generation: null };
  native.invoke.mockImplementation(async (name: string) => name === "agent_wire_status"
    ? off
    : { ...off, nextEnabled: true });
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () => root.render(<TabsAndInputTab />));
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith("agent_wire_status");
    const box = element.querySelector<HTMLInputElement>("[data-trial-conversation-setting]");
    expect(box?.checked).toBe(false);
    expect(element.textContent).toContain("変更は次の起動時に反映します");
    await act(async () => box?.click());
    expect(native.invoke.mock.calls).toEqual([
      ["agent_wire_status"], ["agent_wire_set_enabled", { enabled: true }],
    ]);
    expect(box?.checked).toBe(true);
    expect(window.__MYCMUX_AGENT_WIRE_BOOT__).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("C2CR-020 ignores an older save response after receiving a newer next-run setting", async () => {
  const initial = { runningEnabled: false, nextEnabled: false, readReason: "missing", generation: null, nextRevision: "0" };
  let sendUpdate!: (event: { payload: unknown }) => void;
  native.listen.mockImplementation(async (_event, callback) => { sendUpdate = callback; return () => {}; });
  let finishSave!: (state: unknown) => void;
  native.invoke.mockImplementation(async name => name === "agent_wire_status" ? initial
    : new Promise(resolve => { finishSave = resolve; }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<TabsAndInputTab />));
    const box = host.querySelector<HTMLInputElement>("[data-trial-conversation-setting]")!;
    await act(async () => box.click());
    await act(async () => sendUpdate({ payload: { ...initial, nextRevision: "2" } }));
    await act(async () => finishSave({ ...initial, nextRevision: "1", nextEnabled: true }));
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
