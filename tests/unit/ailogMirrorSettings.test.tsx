// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const { invoke, listen, chooseDirectory } = vi.hoisted(() => ({
  invoke: vi.fn(),
  chooseDirectory: vi.fn<() => Promise<string | null>>(),
  listen: vi.fn(async (_event: string, _callback: (event: { payload: number }) => void) => () => {}),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: chooseDirectory }));

import { AutomationTab } from "../../src/components/settings/tabs/AutomationTab";

/** The row and its buttons: choose or change a folder, and stop copying. */
function saveFolder(host: HTMLElement) {
  const section = host.querySelector<HTMLElement>('[data-setting="save-folder"]')!;
  expect(section).not.toBeNull();
  const button = (...names: string[]) => [...section.querySelectorAll("button")]
    .find((item) => names.includes(item.textContent ?? ""));
  return {
    section,
    status: () => section.querySelector('[role="status"]')?.textContent ?? "",
    pick: () => button("フォルダを選ぶ", "変える")!,
    stop: () => button("やめる"),
    retry: () => button("読み直す"),
  };
}

it("copies to the folder that was picked and stops on request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const savedPath = "/tmp/fixture-ailog";
  let revision = 0;
  invoke.mockImplementation(async (command: string, args?: { root: string | null }) => {
    if (command === "get_app_settings") return { ailog_mirror_full_text_root: null };
    if (command === "set_ailog_mirror_full_text_root") return { root: args!.root, revision: ++revision };
  });
  try {
    await act(async () => root.render(<AutomationTab />));
    const folder = saveFolder(host);
    expect(folder.stop()).toBeUndefined();
    chooseDirectory.mockResolvedValueOnce(null);
    await act(async () => folder.pick().click());
    expect(invoke).not.toHaveBeenCalledWith("set_ailog_mirror_full_text_root", expect.anything());
    chooseDirectory.mockResolvedValueOnce(savedPath);
    await act(async () => folder.pick().click());
    expect(invoke).toHaveBeenCalledWith("set_ailog_mirror_full_text_root", { root: savedPath });
    expect(folder.status()).toBe(savedPath);
    expect(folder.pick().textContent).toBe("変える");
    await act(async () => folder.stop()!.click());
    expect(invoke).toHaveBeenLastCalledWith("set_ailog_mirror_full_text_root", { root: null });
    expect(folder.section.textContent).not.toContain(savedPath);
    expect(folder.stop()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("can retry the first read and stop an existing copy without choosing another folder", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const path = "/tmp/記録　";
  let reads = 0;
  invoke.mockImplementation(async (command: string) => {
    if (command === "get_app_settings") {
      if (++reads === 1) throw new Error("unavailable");
      return { ailog_mirror_full_text_root: path };
    }
    if (command === "set_ailog_mirror_full_text_root") return { root: null, revision: 1 };
  });
  try {
    await act(async () => root.render(<AutomationTab />));
    const folder = saveFolder(host);
    expect(folder.pick().disabled).toBe(true);
    expect(folder.section.querySelector('[role="alert"]')?.textContent).toMatch(/読み込めません.*読み直す/);
    await act(async () => folder.retry()!.click());
    expect(folder.status()).toBe(path);
    expect(folder.retry()).toBeUndefined();
    await act(async () => folder.stop()!.click());
    expect(invoke).toHaveBeenLastCalledWith("set_ailog_mirror_full_text_root", { root: null });
    expect(folder.stop()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("asks for another folder in the picker when the selected location is invalid", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  invoke.mockImplementation(async (command: string) => {
    if (command === "get_app_settings") return { ailog_mirror_full_text_root: null };
    if (command === "set_ailog_mirror_full_text_root") throw "ailog.mirror.root_not_absolute";
  });
  try {
    await act(async () => root.render(<AutomationTab />));
    chooseDirectory.mockResolvedValueOnce("relative");
    const folder = saveFolder(host);
    await act(async () => folder.pick().click());
    const error = folder.section.querySelector('[role="alert"]')!.textContent;
    expect(error).toContain("別のフォルダを選んで");
    expect(error).not.toMatch(/絶対パス|入力/);
    expect(folder.pick().disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("reloads the saved destination across windows and keeps the other input", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const listeners = new Set<(event: { payload: number }) => void>();
  listen.mockImplementation(async (event, callback) => {
    if (event === "ailog-mirror-full-text-root-changed") listeners.add(callback);
    return () => { listeners.delete(callback); };
  });
  let saved: string | null = null;
  let revision = 0;
  invoke.mockImplementation(async (command: string, args?: { root: string | null }) => {
    if (command === "get_app_settings") return { ailog_mirror_full_text_root: saved };
    if (command === "set_ailog_mirror_full_text_root") {
      saved = args!.root;
      const savedRevision = ++revision;
      for (const notify of listeners) notify({ payload: savedRevision });
      return { root: saved, revision: savedRevision };
    }
  });
  const windows = Array.from({ length: 2 }, () => {
    const host = document.createElement("div");
    document.body.append(host);
    return { host, root: createRoot(host) };
  });
  try {
    await act(async () => windows.forEach(({ root }) => root.render(<AutomationTab />)));
    const [source, peer] = windows.map(({ host }) => saveFolder(host));
    expect(peer.stop()).toBeUndefined();
    for (const path of ["/tmp/記録", "/tmp/記録　"]) {
      chooseDirectory.mockResolvedValueOnce(path);
      await act(async () => source.pick().click());
      expect(saved).toBe(path);
      expect(source.status()).toBe(path);
      expect(peer.status()).toBe(path);
    }
    expect(peer.stop()?.disabled).toBe(false);
    await act(async () => source.stop()!.click());
    expect(peer.status()).toBe("");
    expect(peer.stop()).toBeUndefined();
  } finally {
    await act(async () => windows.forEach(({ root }) => root.unmount()));
    windows.forEach(({ host }) => host.remove());
    listen.mockReset();
    vi.unstubAllGlobals();
  }
  expect(listeners.size).toBe(0);
});

it.each(["peer refresh", "own response", "newer peer save"] as const)(
  "keeps the full-text state truthful after %s when the settings read fails",
  async (scenario) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let notify!: (event: { payload: number }) => void;
    listen.mockImplementation(async (event, callback) => {
      if (event === "ailog-mirror-full-text-root-changed") notify = callback;
      return () => {};
    });
    const savedPath = "/tmp/confirmed-mirror";
    let storedPath: string | null = null;
    let failRead = false;
    let readFailures = 0;
    let replyToSave!: (saved: { root: string; revision: number }) => void;
    invoke.mockImplementation(async (command: string) => {
      if (command === "get_app_settings") {
        if (failRead) {
          readFailures++;
          throw new Error("synthetic settings read failure");
        }
        return { ailog_mirror_full_text_root: storedPath };
      }
      if (command === "set_ailog_mirror_full_text_root") {
        return new Promise<{ root: string; revision: number }>(resolve => { replyToSave = resolve; });
      }
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<AutomationTab />));
      const folder = saveFolder(host);
      const alert = () => folder.section.querySelector('[role="alert"]');
      expect(folder.status()).toBe("");
      expect(folder.stop()).toBeUndefined();

      chooseDirectory.mockResolvedValueOnce(savedPath);
      if (scenario !== "peer refresh") await act(async () => folder.pick().click());
      storedPath = savedPath;
      failRead = true;
      const noticedRevision = scenario === "newer peer save" ? 2 : 1;
      await act(async () => notify({ payload: noticedRevision }));
      expect(readFailures).toBe(1);
      if (scenario === "own response") {
        await act(async () => replyToSave({ root: savedPath, revision: 1 }));
        expect(folder.status()).toBe(savedPath);
        expect(alert()).toBeNull();
        expect(folder.stop()?.disabled).toBe(false);
      } else {
        if (scenario === "newer peer save") {
          await act(async () => replyToSave({ root: savedPath, revision: 1 }));
          // The old reply and its delayed notice do not verify the new save.
          await act(async () => notify({ payload: 1 }));
          expect(readFailures).toBe(1);
        }
        expect(folder.status()).toContain("確認できません");
        expect(alert()?.textContent).toContain("読み直せません");
        expect(folder.stop()?.disabled).toBe(false);
        storedPath = "/tmp/later-mirror";
        failRead = false;
        await act(async () => notify({ payload: noticedRevision + 1 }));
        expect(folder.status()).toBe(storedPath);
        expect(alert()).toBeNull();
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      listen.mockReset();
      vi.unstubAllGlobals();
    }
  },
);
