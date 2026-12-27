// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ isDirectory: vi.fn(), write: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/lib/ipc", () => ({ isDirectory: mocks.isDirectory, writeToSession: mocks.write }));
import { holdDockedScreen } from "../../src/lib/settingsDock";
import * as humanSent from "../../src/lib/humanSent";
import { handleTerminalPathDrop } from "../../src/components/terminal/terminalPathDrop";
import { useComposerStore } from "../../src/stores/composerStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

let pane: HTMLDivElement, target: HTMLSpanElement;
beforeEach(() => {
  vi.spyOn(humanSent, "noteHumanSent").mockImplementation(() => {}).mockClear();
  mocks.isDirectory.mockReset(); mocks.isDirectory.mockResolvedValue(false);
  mocks.invoke.mockReset().mockResolvedValue(false);
  mocks.write.mockReset(); mocks.write.mockResolvedValue(undefined);
  useComposerStore.setState({ draftBySession: {} });
  pane = document.createElement("div"); pane.dataset.sessionId = "drop-session";
  target = document.createElement("span"); pane.append(target); document.body.append(pane);
});
afterEach(() => pane.remove());
function conversation() {
  const panel = document.createElement("div");
  panel.className = "terminal-transcript-panel--tab";
  panel.dataset.terminalTranscriptSession = "drop-session";
  pane.append(panel); panel.append(target);
}
describe("C1a-B08 native file drops", () => {
  it("marks a drop before a failing terminal write", async () => {
    mocks.write.mockRejectedValueOnce(new Error("offline"));
    await expect(handleTerminalPathDrop(["D:/memo.txt"], target)).rejects.toThrow("offline");
    expect(humanSent.noteHumanSent).toHaveBeenCalledBefore(mocks.write);
    expect(humanSent.noteHumanSent).toHaveBeenCalledWith("drop-session", undefined);
  });
  it.each(["", "draft", "draft ", "draft\n"])("appends quoted paths to the visible conversation draft after %j", async draft => {
    conversation();
    useComposerStore.getState().setDraft("drop-session", draft);
    const paths = ["C:\\folder name\\資料.txt", "D:\\second.txt"];
    await handleTerminalPathDrop(paths, target);
    expect(humanSent.noteHumanSent).toHaveBeenCalledExactlyOnceWith("drop-session", undefined);
    const separator = draft && !/\s$/.test(draft) ? " " : "";
    expect.soft(useComposerStore.getState().draftBySession["drop-session"])
      .toBe(draft + separator + '"C:/folder name/資料.txt" "D:/second.txt" ');
    expect.soft(mocks.write).not.toHaveBeenCalled();
    expect(mocks.isDirectory).not.toHaveBeenCalled();
  });
  it("keeps the next draft editable while a normal send awaits confirmation", async () => {
    conversation();
    const owner = Symbol();
    const store = useComposerStore.getState();
    store.setPendingSend("drop-session", owner, "drafting");
    try {
      await handleTerminalPathDrop(["D:/memo.txt"], target);
      expect(useComposerStore.getState().draftBySession["drop-session"]).toBe('"D:/memo.txt" ');
      expect(mocks.write).not.toHaveBeenCalled();
    } finally {
      store.setPendingSend("drop-session", owner, false);
    }
  });
  it("ignores a file dropped into a conversation during tab termination", async () => {
    conversation();
    useComposerStore.setState({ closingSessions: new Set(["drop-session"]) });
    try {
      await handleTerminalPathDrop(["D:/file.txt"], target);
      expect(humanSent.noteHumanSent).not.toHaveBeenCalled();
      expect(useComposerStore.getState().draftBySession).toEqual({});
      expect(mocks.write).not.toHaveBeenCalled();
    } finally {
      useComposerStore.setState({ closingSessions: new Set() });
    }
  });
  it("adds a directory as a draft path without cd, Enter, or a directory probe", async () => {
    conversation(); mocks.isDirectory.mockResolvedValue(true);
    await handleTerminalPathDrop(["C:\\folder name"], target);
    expect.soft(useComposerStore.getState().draftBySession["drop-session"]).toBe('"C:/folder name" ');
    expect.soft(mocks.write).not.toHaveBeenCalled();
    expect(mocks.isDirectory).not.toHaveBeenCalled();
  });
  it("also routes a drop on the conversation pane's surrounding space into its draft", async () => {
    conversation();
    await handleTerminalPathDrop(["C:\\file.txt"], pane);
    expect.soft(useComposerStore.getState().draftBySession["drop-session"]).toBe('"C:/file.txt" ');
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it.each([
    ["file", "/Users/sample/資料\\メモ.txt"],
    ["directory", "/home/sample/作業\\記録"],
  ])("preserves a literal backslash in a POSIX %s dropped on a terminal", async (kind, path) => {
    mocks.isDirectory.mockResolvedValue(kind === "directory");
    await handleTerminalPathDrop([path], target);
    expect(mocks.isDirectory).toHaveBeenCalledExactlyOnceWith(path);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
      "drop-session", kind === "directory" ? `cd "${path}"\r` : `"${path}" `,
    );
  });
  it.each(["terminal", "conversation"])("preserves POSIX names in a multiple-file drop on a %s", async mode => {
    if (mode === "conversation") conversation();
    const paths = ["/Users/sample/資料\\メモ.txt", "/Users/sample/続き 2.txt"];
    await handleTerminalPathDrop(paths, target);
    const expected = `"${paths[0]}" "${paths[1]}" `;
    if (mode === "conversation") {
      expect(useComposerStore.getState().draftBySession["drop-session"]).toBe(expected);
      expect(mocks.write).not.toHaveBeenCalled();
    } else {
      expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", expected);
    }
    expect(mocks.isDirectory).not.toHaveBeenCalled();
  });
  it("normalizes Windows drive and UNC paths on a terminal", async () => {
    await handleTerminalPathDrop(["c:\\folder\\file.txt", "\\\\server\\share\\file two.txt"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", '"c:/folder/file.txt" "//server/share/file two.txt" ');
  });
  it("preserves terminal file path quoting and spacing under a fallback or terminal view", async () => {
    await handleTerminalPathDrop(["C:\\file one.txt", "D:\\file two.txt"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", '"C:/file one.txt" "D:/file two.txt" ');
    expect(useComposerStore.getState().draftBySession).toEqual({});
  });
  it("preserves terminal directory navigation and its Enter", async () => {
    mocks.isDirectory.mockResolvedValue(true);
    await handleTerminalPathDrop(["C:\\folder name"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", 'cd "C:/folder name"\r');
  });
  it("keeps the terminal file fallback if the directory check fails", async () => {
    mocks.isDirectory.mockRejectedValue(new Error("fixture unreadable"));
    await handleTerminalPathDrop(["C:\\file.txt"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", '"C:/file.txt" ');
  });
  it("ignores drops without a pane and empty drops", async () => {
    await handleTerminalPathDrop(["C:\\file.txt"], document.body);
    await handleTerminalPathDrop([], target);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.isDirectory).not.toHaveBeenCalled();
  });
});

describe("a folder dropped on a terminal that runs an agent", () => {
  const initialWorkspaces = useWorkspaceListStore.getState().workspaces;
  beforeEach(() => mocks.isDirectory.mockResolvedValue(true));
  afterEach(() => {
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
    useWorkspaceListStore.setState({ workspaces: initialWorkspaces });
  });
  const declare = (tab: Record<string, unknown>) => useWorkspaceListStore.setState({
    workspaces: [{ id: "w", panes: [{ id: "p", tabs: [{ id: "t", sessionId: "drop-session", ...tab }] }] }] as never,
  });
  const observe = (liveAgentKind: string | null, liveAgentObservationKnown = true) => usePaneMetadataStore.setState({
    volatileMetadata: { "drop-session": { liveAgentKind, ptyAlive: true, liveAgentObservationKnown } },
  });
  const drop = async () => {
    await handleTerminalPathDrop(["C:\\folder name"], target);
    return mocks.write.mock.calls[0]?.[1];
  };

  it.each(["claude", "codex", "claude-codex", "antigravity", "grok"])("inserts only the path while %s is observed", async kind => {
    observe(kind);
    expect(await drop()).toBe('"C:/folder name" ');
  });

  it.each([
    ["a declared agent kind", { agentKind: "codex" }],
    ["an agent command", { commandArgv: ["C:\\tools\\grok.exe"] }],
    ["a launcher target", { launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } }],
  ])("inserts only the path for %s that has not been observed yet", async (_name, tab) => {
    declare(tab);
    expect(await drop()).toBe('"C:/folder name" ');
  });

  it("keeps the saved agent kind when the observation is unknown", async () => {
    declare({ agentKind: "claude" });
    observe(null, false);
    expect(await drop()).toBe('"C:/folder name" ');
  });

  it("changes directory again after the agent has returned to the shell", async () => {
    declare({ agentKind: "claude" });
    observe(null);
    expect(await drop()).toBe('cd "C:/folder name"\r');
  });

  it("keeps the saved kind of an agent that process detection cannot see", async () => {
    declare({ agentKind: "cursor" });
    observe(null);
    expect(await drop()).toBe('"C:/folder name" ');
  });
});

describe("a path dropped on a cmd tab", () => {
  const initialWorkspaces = useWorkspaceListStore.getState().workspaces;
  afterEach(() => useWorkspaceListStore.setState({ workspaces: initialWorkspaces }));
  const declare = (tab: Record<string, unknown>) => useWorkspaceListStore.setState({
    workspaces: [{ id: "w", panes: [{ id: "p", tabs: [{ id: "t", sessionId: "drop-session", agentId: "shell", ...tab }] }] }] as never,
  });

  it("protects command substitutions after a cmd tab switches to bash", async () => {
    declare({ commandArgv: ["cmd.exe"] });
    mocks.isDirectory.mockResolvedValue(true);
    await handleTerminalPathDrop(["D:/$(echo ran) \x60echo ran\x60"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", "cd 'D:/$(echo ran) \x60echo ran\x60'\r");
    expect(mocks.invoke).toHaveBeenCalledWith("is_session_cmd", { sessionId: "drop-session" });
  });

  it("does not paste into the terminal when the draft goes away during the shell check", async () => {
    conversation();
    let resolve!: (cmd: boolean) => void;
    mocks.invoke.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done; }));
    const pending = handleTerminalPathDrop(["D:/c$x"], target);
    pane.replaceChildren(target);
    resolve(true);
    await pending;
    expect(mocks.write).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession).toEqual({});
  });

  it("changes into a folder with a $ in double quotes", async () => {
    mocks.invoke.mockResolvedValue(true);
    declare({ commandArgv: ["C:\\Windows\\System32\\cmd.exe"] });
    mocks.isDirectory.mockResolvedValue(true);
    await handleTerminalPathDrop(["D:\\work\\c$x"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", 'cd "D:/work/c$x"\r');
  });

  it("writes a file the same way into the conversation draft", async () => {
    mocks.invoke.mockResolvedValue(true);
    declare({ commandArgv: ["cmd"] });
    conversation();
    await handleTerminalPathDrop(["D:\\~$資料.docx"], target);
    expect(useComposerStore.getState().draftBySession["drop-session"]).toBe('"D:/~$資料.docx" ');
  });

  it("keeps single quotes for the same folder on another shell", async () => {
    declare({ commandArgv: ["bash"] });
    mocks.isDirectory.mockResolvedValue(true);
    await handleTerminalPathDrop(["D:\\work\\c$x"], target);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith("drop-session", "cd 'D:/work/c$x'\r");
  });
});

describe("RB-01 rechecks native drops after the directory probe", () => {
  function deferredDirectory() {
    let resolve!: (directory: boolean) => void;
    mocks.isDirectory.mockReturnValue(new Promise<boolean>(done => { resolve = done; }));
    return (directory: boolean) => resolve(directory);
  }

  it("ignores native drops over the terminal and its conversation while appearance is open", async () => {
    useComposerStore.getState().setDraft("drop-session", "keep");
    const release = holdDockedScreen(document.createElement("div"));
    try {
      await handleTerminalPathDrop(["D:/folder"], target);
      conversation();
      await handleTerminalPathDrop(["D:/memo.txt", "D:/image.png"], target);
      expect(mocks.isDirectory).not.toHaveBeenCalled();
      expect(mocks.write).not.toHaveBeenCalled();
      expect(humanSent.noteHumanSent).not.toHaveBeenCalled();
      expect(useComposerStore.getState().draftBySession).toEqual({ "drop-session": "keep" });
    } finally {
      release();
    }
  });

  for (const destination of ["terminal", "conversation", "already closed settings"]) {
    it.each([true, false])("discards a pending drop after docking over " + destination + " (directory=%s)", async directory => {
      const resolve = deferredDirectory();
      useComposerStore.getState().setDraft("drop-session", "keep");
      const pending = handleTerminalPathDrop(["D:/folder"], target);
      expect(mocks.isDirectory).toHaveBeenCalledExactlyOnceWith("D:/folder");
      const release = holdDockedScreen(document.createElement("div"));
      if (destination === "already closed settings") release();
      try {
        if (destination === "conversation") conversation();
        resolve(directory);
        await pending;
        expect(mocks.write).not.toHaveBeenCalled();
        expect(humanSent.noteHumanSent).not.toHaveBeenCalled();
        expect(useComposerStore.getState().draftBySession).toEqual({ "drop-session": "keep" });
      } finally {
        if (destination !== "already closed settings") release();
      }
    });
  }

  it.each([true, false])("routes a pending drop to the conversation draft when the probe returns %s", async directory => {
    const resolve = deferredDirectory();
    useComposerStore.getState().setDraft("drop-session", "draft");
    const pending = handleTerminalPathDrop(["C:\\folder name"], target);
    conversation();
    resolve(directory);
    await pending;
    expect.soft(mocks.write).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession["drop-session"]).toBe('draft "C:/folder name" ');
  });

  it.each([true, false])("cancels a pending drop when the pane is removed and the probe returns %s", async directory => {
    const resolve = deferredDirectory();
    useComposerStore.getState().setDraft("drop-session", "keep");
    const pending = handleTerminalPathDrop(["C:\\folder name"], target);
    pane.remove();
    resolve(directory);
    await pending;
    expect.soft(mocks.write).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession).toEqual({ "drop-session": "keep" });
  });

  it.each([true, false])("cancels a pending drop when the pane changes session and the probe returns %s", async directory => {
    const resolve = deferredDirectory();
    useComposerStore.getState().setDraft("drop-session", "keep");
    const pending = handleTerminalPathDrop(["C:\\folder name"], target);
    pane.dataset.sessionId = "replacement-session";
    conversation();
    resolve(directory);
    await pending;
    expect.soft(mocks.write).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession).toEqual({ "drop-session": "keep" });
  });

  it.each([true, false])("preserves a pending terminal drop when the pane is unchanged and the probe returns %s", async directory => {
    const resolve = deferredDirectory();
    const pending = handleTerminalPathDrop(["C:\\folder name"], target);
    resolve(directory);
    await pending;
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
      "drop-session",
      directory ? 'cd "C:/folder name"\r' : '"C:/folder name" ',
    );
    expect(useComposerStore.getState().draftBySession).toEqual({});
  });
});


describe("P1-0912-003 cancels drops after their retained pane becomes hidden", () => {
  let host: HTMLDivElement;
  afterEach(() => host?.remove());

  function retainedPair() {
    host = document.createElement("div");
    const other = document.createElement("div");
    pane.dataset.retainedTerminal = "drop-session";
    pane.setAttribute("aria-hidden", "false");
    pane.style.visibility = "inherit";
    other.dataset.sessionId = "other-session";
    other.dataset.retainedTerminal = "other-session";
    other.setAttribute("aria-hidden", "true");
    other.style.visibility = "hidden";
    host.append(pane, other);
    document.body.append(host);
    useComposerStore.getState().setDraft("drop-session", "keep-A");
    useComposerStore.getState().setDraft("other-session", "keep-B");
    return other;
  }

  function pendingDrop() {
    let resolve!: (directory: boolean) => void;
    mocks.isDirectory.mockReturnValue(new Promise<boolean>(done => { resolve = done; }));
    const pending = handleTerminalPathDrop(["C:\\folder name"], target);
    return { pending, resolve };
  }

  function expectNoChange() {
    expect.soft(mocks.write).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession).toEqual({
      "drop-session": "keep-A", "other-session": "keep-B",
    });
  }

  it.each([true, false])("cancels A after switching the retained tab to B (directory=%s)", async directory => {
    const other = retainedPair();
    const { pending, resolve } = pendingDrop();
    pane.setAttribute("aria-hidden", "true");
    pane.style.visibility = "hidden";
    other.setAttribute("aria-hidden", "false");
    other.style.visibility = "inherit";
    resolve(directory);
    await pending;
    expectNoChange();
  });

  for (const scope of ["pane", "ancestor"] as const) {
    for (const attribute of ["hidden", "aria-hidden", "inert"] as const) {
      const hide = () => (scope === "pane" ? pane : host)
        .setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");

      it.each([true, false])("cancels when the " + scope + " gains " + attribute + " (directory=%s)", async directory => {
        retainedPair();
        const { pending, resolve } = pendingDrop();
        hide();
        resolve(directory);
        await pending;
        expectNoChange();
      });

      it("ignores an already hidden conversation when the " + scope + " has " + attribute, async () => {
        retainedPair();
        conversation();
        hide();
        await handleTerminalPathDrop(["C:\\folder name"], target);
        expectNoChange();
        expect(mocks.isDirectory).not.toHaveBeenCalled();
      });
    }
  }

  for (const state of ["workspace switch", "another pane zoom", "main dashboard"]) {
    it.each([true, false])("cancels CSS-hidden ancestors after " + state + " (directory=%s)", async directory => {
      retainedPair();
      const checkVisibility = vi.fn(() => host.style.visibility !== "hidden");
      Object.defineProperty(pane, "checkVisibility", { configurable: true, value: checkVisibility });
      const { pending, resolve } = pendingDrop();
      host.style.visibility = "hidden";
      resolve(directory);
      await pending;
      expectNoChange();
      expect(checkVisibility).toHaveBeenCalledWith({ visibilityProperty: true });
      expect(checkVisibility).toHaveBeenCalledTimes(2);
    });
  }

  it.each([true, false])("cancels when native checkVisibility turns false (directory=%s)", async directory => {
    retainedPair();
    const checkVisibility = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    Object.defineProperty(pane, "checkVisibility", { configurable: true, value: checkVisibility });
    const { pending, resolve } = pendingDrop();
    resolve(directory);
    await pending;
    expectNoChange();
    expect(checkVisibility).toHaveBeenLastCalledWith({ visibilityProperty: true });
  });

  it("does not probe or change a draft when native checkVisibility is initially false", async () => {
    retainedPair();
    conversation();
    Object.defineProperty(pane, "checkVisibility", { configurable: true, value: vi.fn(() => false) });
    await handleTerminalPathDrop(["C:\\folder name"], target);
    expectNoChange();
    expect(mocks.isDirectory).not.toHaveBeenCalled();
  });

  it.each([true, false])("cancels when tear-out recreates the same session in another container (directory=%s)", async directory => {
    retainedPair();
    const { pending, resolve } = pendingDrop();
    const replacement = document.createElement("div");
    replacement.dataset.sessionId = "drop-session";
    replacement.dataset.retainedTerminal = "drop-session";
    replacement.setAttribute("aria-hidden", "false");
    host.append(replacement);
    pane.remove();
    resolve(directory);
    await pending;
    expectNoChange();
  });

  it.each(["directory", "shell"])("cancels a special path hidden during the %s lookup", async lookup => {
    retainedPair();
    const probe = lookup === "directory" ? mocks.isDirectory : mocks.invoke;
    probe.mockImplementationOnce(async () => {
      pane.setAttribute("aria-hidden", "true");
      return true;
    });
    await handleTerminalPathDrop(["C:/work/c$x"], target);
    if (lookup === "directory") expect(mocks.invoke).not.toHaveBeenCalled();
    else expect(mocks.invoke).toHaveBeenCalledWith("is_session_cmd", { sessionId: "drop-session" });
    expect(humanSent.noteHumanSent).not.toHaveBeenCalled();
    expectNoChange();
  });

  it.each([true, false])("preserves visible native panes (directory=%s)", async directory => {
    retainedPair();
    const checkVisibility = vi.fn(() => true);
    Object.defineProperty(pane, "checkVisibility", { configurable: true, value: checkVisibility });
    const { pending, resolve } = pendingDrop();
    resolve(directory);
    await pending;
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
      "drop-session", directory ? 'cd "C:/folder name"\r' : '"C:/folder name" ',
    );
    expect(useComposerStore.getState().draftBySession).toEqual({
      "drop-session": "keep-A", "other-session": "keep-B",
    });
    expect(checkVisibility).toHaveBeenCalledTimes(2);
  });
});
