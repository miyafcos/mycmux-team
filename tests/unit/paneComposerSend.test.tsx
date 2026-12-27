// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as humanSent from "../../src/lib/humanSent";
import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { routeReplyImageDrop } from "../../src/components/dashboard/replyImages";
import { observeSessionInput, resetSessionDraft, sessionDraft } from "../../src/lib/inputLineDraft";
import { logicalSessionId } from "../../src/lib/logicalSessionId";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import type { LiveSessionBrief } from "../../src/lib/livebrief";

const mocks = vi.hoisted(() => ({
  handleSocketCommand: vi.fn(),
  enqueueSessionWrite: vi.fn(),
  chunkedWrite: vi.fn(),
  pushToast: vi.fn(),
  focusSessionSoon: vi.fn(),
  invoke: vi.fn(),
  isDirectory: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/lib/ipc", async original => ({
  ...await original<typeof import("../../src/lib/ipc")>(), isDirectory: mocks.isDirectory,
}));

vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: mocks.handleSocketCommand,
}));
// Stubbed so the composer cannot reach a PTY, and kept complete enough that the
// pre-fix composer still loads: proving these tests fail on the old code is the
// point, and a mock that only breaks its imports would prove nothing.
vi.mock("../../src/components/terminal/terminalCache", () => ({
  enqueueSessionWrite: mocks.enqueueSessionWrite,
  chunkedWrite: mocks.chunkedWrite,
  registerTerminalCacheEvictionCleanup: () => () => {},
}));
vi.mock("../../src/lib/focusController", () => ({
  focusController: { focusSessionSoon: mocks.focusSessionSoon, request: vi.fn() },
}));
vi.mock("../../src/stores/toastStore", () => ({
  TOAST_UNDO_DISMISS_MS: 20_000,
  useToastStore: { getState: () => ({ pushToast: mocks.pushToast }), subscribe: () => () => {} },
}));

const SESSION = "session-1";
const CLAUDE_TARGET = { command: "claude", agentKind: "claude" };
const SHELL_TARGET = { command: "bash" };

let container: HTMLDivElement;
let root: Root;

function render(target: { command: string; agentKind?: string; launchEnv?: Record<string, string> } = CLAUDE_TARGET) {
  act(() => {
    root.render(<PaneComposer sessionId={SESSION} target={target} />);
  });
}

function textarea(): HTMLTextAreaElement {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("composer textarea not rendered");
  return element;
}

function type(text: string) {
  act(() => {
    useComposerStore.getState().setDraft(SESSION, text);
  });
}

function pressSendButton(): boolean {
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="送信"]')!;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => {
    button.dispatchEvent(down);
    button.click();
  });
  return down.defaultPrevented;
}

function pressEnter() {
  act(() => {
    textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

beforeEach(() => {
  vi.spyOn(humanSent, "noteHumanSent").mockImplementation(() => {});
  vi.clearAllMocks();
  mocks.handleSocketCommand.mockResolvedValue({ ok: true, confirmed: true });
  useComposerStore.setState({ draftBySession: {}, unpersistedBySession: {} });
  resetSessionDraft(SESSION);
  container = document.createElement("div");
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
  });
  render();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("pane composer send", () => {
  it("marks a single edit without waiting for the send button", () => {
    const field = textarea();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "x");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(humanSent.noteHumanSent).toHaveBeenCalledExactlyOnceWith(SESSION, undefined);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("marks an explicit send of a restored draft even when the writer fails", async () => {
    type("restored");
    expect(humanSent.noteHumanSent).not.toHaveBeenCalled();
    mocks.handleSocketCommand.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { pressSendButton(); });
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
    expect(humanSent.noteHumanSent).toHaveBeenCalledBefore(mocks.handleSocketCommand);
  });

  it("keeps the caret in the editor when the send button is pressed", () => {
    render();
    type("hello");
    textarea().focus();
    // A default mousedown would move the focus to a button that send() disables,
    // and the terminal would report a focus change between the body and Enter.
    expect(pressSendButton()).toBe(true);
    expect(document.activeElement).toBe(textarea());
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({ enter: true }));
  });

  it("cannot adopt, edit or send the terminal draft during tab termination", () => {
    render(SHELL_TARGET);
    type("before close");
    observeSessionInput(SESSION, "pending");
    act(() => useComposerStore.setState({ closingSessions: new Set([SESSION]) }));
    try {
      expect(textarea().readOnly).toBe(true);
      act(() => textarea().focus());
      pressEnter();
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(textarea().value).toBe("before close");
      expect(container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.disabled).toBe(true);
    } finally {
      act(() => useComposerStore.setState({ closingSessions: new Set() }));
    }
    expect(textarea().readOnly).toBe(false);
  });

  describe("empty answer protection", () => {
    const question = { ptySessionId: SESSION, agentKind: "claude", agentSessionId: "A",
      operationalState: "needsHuman", promptEventId: "q", ptyInputRevision: 1 } as LiveSessionBrief;
    const switchConversation = () => act(() => {
      useLiveBriefStore.setState({ briefsBySession: { [SESSION]: { ...question, agentSessionId: "B",
        operationalState: "ready", promptEventId: null } } });
    });
    beforeEach(() => {
      useLiveBriefStore.setState({ briefsBySession: { [SESSION]: question } });
      useComposerStore.getState().beginAnswer(SESSION, question);
    });
    afterEach(() => {
      useComposerStore.getState().setCommandKind(SESSION, "plain");
      useComposerStore.getState().setQuestionGuard(SESSION, null);
      useLiveBriefStore.getState().reset();
    });

    it("pins a forwarded answer through the queue and never merges it into a new draft", async () => {
      let finish!: () => void;
      mocks.handleSocketCommand.mockReturnValueOnce(new Promise(resolve => {
        finish = () => resolve({ sent: false, reason: "target_changed", textWritten: false, enterWritten: false,
          message: "対象の状態が変わったため送信を止めました。" });
      }));
      type("answer A");
      const guard = useComposerStore.getState().questionGuardBySession[SESSION];
      pressEnter();
      expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({
        sessionId: SESSION, expectedAgentKind: "claude", expectedAgentSessionId: "A", enter: true,
      }));
      switchConversation();
      type("new draft");
      await act(async () => finish());
      expect(textarea().value).toBe("new draft");
      const action = mocks.pushToast.mock.calls.at(-1)?.[2];
      expect(action?.label).toBe("入力欄に戻す");
      act(() => {
        useComposerStore.getState().clearDraft(SESSION);
        action.run();
      });
      expect(textarea().value).toBe("answer A");
      expect(useComposerStore.getState().questionGuardBySession[SESSION]).toEqual(guard);
      pressEnter();
      expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
    });

    it("sends the first pane draft once after switching conversations without typing an answer", async () => {
      switchConversation();
      type("new task");
      await act(async () => pressEnter());
      expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
      expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", expect.objectContaining({
        sessionId: SESSION, text: expect.stringContaining("new task"), enter: true,
      }));
      expect(mocks.pushToast).not.toHaveBeenCalled();
      expect(textarea().value).toBe("");
    });

    it("retires the pane answer on send and sends the next conversation's draft once", async () => {
      type("answer A");
      await act(async () => pressEnter());
      expect(textarea().value).toBe("");
      expect(useComposerStore.getState().commandKindBySession[SESSION]).toBe("plain");
      expect(useComposerStore.getState().questionGuardBySession[SESSION]).toBeUndefined();
      switchConversation();
      type("task B");
      await act(async () => pressEnter());
      expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.text))
        .toEqual([expect.stringContaining("answer A"), expect.stringContaining("task B")]);
    });

    it.each(["refused", "rejected"])("restores the answer guard with a %s pane write after a switch", async failure => {
      let finish!: () => void;
      mocks.handleSocketCommand.mockReturnValueOnce(new Promise((resolve, reject) => {
        finish = () => failure === "refused" ? resolve({ sent: false, textWritten: false }) : reject(new Error("offline"));
      }));
      type("answer A");
      const guard = useComposerStore.getState().questionGuardBySession[SESSION];
      pressEnter();
      switchConversation();
      await act(async () => finish());
      expect(textarea().value).toBe("answer A");
      expect(useComposerStore.getState().commandKindBySession[SESSION]).toBe("answer-forward");
      expect(useComposerStore.getState().questionGuardBySession[SESSION]).toEqual(guard);
      pressEnter();
      expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
      expect(textarea().value).toBe("answer A");
    });
  });

  it("does not pin an ordinary pane send queued immediately after /clear to the old conversation", async () => {
    useLiveBriefStore.setState({ briefsBySession: { [SESSION]: {
      ptySessionId: SESSION, agentKind: "claude", agentSessionId: "old", telemetryHealth: "live",
    } as LiveSessionBrief } });
    try {
      type("/clear");
      pressEnter();
      type("next task");
      await act(async () => pressEnter());
      expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args)).toEqual([
        { sessionId: SESSION, text: expect.stringContaining("/clear"), enter: true },
        { sessionId: SESSION, text: expect.stringContaining("next task"), enter: true },
      ]);
    } finally {
      useLiveBriefStore.getState().reset();
    }
  });

  it("holds an answer across a conversation switch in the pane", () => {
    const store = useComposerStore.getState();
    type("前の質問への回答");
    store.setCommandKind(SESSION, "answer-forward");
    store.setQuestionGuard(SESSION, { agentKind: "claude", agentSessionId: "previous", questionId: "q", revision: 1 });
    useLiveBriefStore.setState({ briefsBySession: { [SESSION]: {
      ptySessionId: SESSION, agentKind: "claude", agentSessionId: "next",
    } as LiveSessionBrief } });
    try {
      pressEnter();
      act(() => container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.click());
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(textarea().value).toBe("前の質問への回答");
      expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("回答先"), "warning");
    } finally {
      store.setCommandKind(SESSION, "plain");
      store.setQuestionGuard(SESSION, null);
      useLiveBriefStore.getState().reset();
    }
  });

  it.each([
    { action: "Enter", token: { kind: "session", sessionId: "other", logicalSessionId: logicalSessionId("tab-c"), labelSnapshot: "C" } },
    { action: "button", token: { kind: "working-all", labelSnapshot: "作業中の全員" } },
  ] as const)("keeps an addressed shared draft out of the local terminal on $action", async ({ action, token }) => {
    const store = useComposerStore.getState();
    act(() => store.addMentionToken(SESSION, token));
    type("宛先の確認をお願いします");
    try {
      if (action === "Enter") pressEnter();
      else act(() => container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.click());
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(mocks.enqueueSessionWrite).not.toHaveBeenCalled();
      expect(mocks.chunkedWrite).not.toHaveBeenCalled();
      expect(textarea().value).toBe("宛先の確認をお願いします");
      expect(useComposerStore.getState().mentionTokensBySession[SESSION]).toEqual([token]);
      expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringMatching(/列.*タブの会話.*宛先.*送信/), "warning");
    } finally {
      act(() => store.removeMentionToken(SESSION, token));
    }
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({
      sessionId: SESSION, text: expect.stringContaining("宛先の確認をお願いします"), enter: true,
    }));
  });

  it("leaves IME confirmation and Shift+Enter alone and sends a literal @ as text", async () => {
    type("連絡は @C まで");
    for (const key of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...key });
      act(() => { textarea().dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(mocks.pushToast).not.toHaveBeenCalled();
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({
      sessionId: SESSION, text: expect.stringContaining("連絡は @C まで"), enter: true,
    }));
  });

  it("keeps the shared draft in the pane when a column has an unsent image", async () => {
    const image = new File(["image"], "sample.png");
    type("見本の文");
    act(() => useComposerStore.getState().setDashboardImages(SESSION, [image]));
    try {
      pressEnter();
      act(() => container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.click());
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(textarea().value).toBe("見本の文");
      expect(useComposerStore.getState().dashboardImagesBySession[SESSION]).toEqual([image]);
      expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("未送信の画像"), "warning");
    } finally {
      act(() => useComposerStore.getState().setDashboardImages(SESSION, []));
    }
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
  });

  it("hands the body to pane.send_text and lets it own the submit key", async () => {
    // The raw route wrote the body and the CR into the shared input queue, which
    // batches whatever is pending into one PTY write. With another write already
    // in flight the agent read the paste and the Enter together, submitted before
    // its input line had caught up, and the message vanished (2026-09-02).
    type("こんにちは");
    pressEnter();

    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
    expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", {
      sessionId: SESSION,
      text: "\x1b[200~こんにちは\x1b[201~",
      enter: true,
    });
    // Nothing may reach the PTY queue directly: that is the path that merges.
    expect(mocks.chunkedWrite).not.toHaveBeenCalled();
    expect(mocks.enqueueSessionWrite).not.toHaveBeenCalled();
  });

  it("labels omp and leaves its TUI input line alone on focus", () => {
    act(() => observeSessionInput(SESSION, "pending"));
    render({ command: "powershell.exe", launchEnv: { MYCMUX_LAUNCH_TARGET: "omp" } });
    act(() => textarea().focus());
    expect(textarea().getAttribute("aria-label")).toContain("Oh My Pi");
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    type("one\ntwo");
    pressEnter();
    expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", expect.objectContaining({
      text: "\x1b[200~one\ntwo\x1b[201~", enter: true,
    }));
  });

  it("leaves agy's input line alone and does not warn that its sends cannot be checked", async () => {
    act(() => observeSessionInput(SESSION, "pending"));
    mocks.handleSocketCommand.mockResolvedValue({ confirmed: false, reason: "delivery_unverifiable", message: "確かめられません" });
    render({ command: "powershell.exe", launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } });
    act(() => textarea().focus());
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    type("one\ntwo");
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({
      text: "\x1b[200~one\ntwo\x1b[201~", enter: true,
    }));
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });

  it("hands off the Codex line again when Enter follows a refused send", async () => {
    render({ command: "codex", agentKind: "codex" });
    observeSessionInput(SESSION, "端末の前半と後半");
    type("別の文");
    const refused = { sent: false, reason: "terminal_draft", restoreDraft: true };
    let finish!: () => void;
    mocks.handleSocketCommand.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(refused); }))
      .mockResolvedValueOnce(refused);
    pressEnter();
    expect(sessionDraft(SESSION).text).toBe("");
    observeSessionInput(SESSION, "続き");
    await act(async () => finish());
    expect(textarea().value).toBe("別の文");
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand.mock.calls).toEqual(["端末の前半と後半", "端末の前半と後半続き"].map(line => [
      "pane.send_text", { sessionId: SESSION, text: "別の文", enter: true }, undefined, undefined,
      expect.objectContaining({ clean: true, text: line }),
    ]));
  });

  it.each([
    ["was stopped", () => ({ sent: false, reason: "prompt_unavailable", restoreDraft: true }), "端末の前半続き"],
    ["failed", () => { throw new Error("PTY_INPUT_BACKPRESSURE"); }, "端末の前半続き"],
    ["went through", () => ({ confirmed: true }), "続き"],
  ] as const)("knows the line left in the terminal by a send that %s", async (_name, outcome, left) => {
    render({ command: "codex", agentKind: "codex" });
    observeSessionInput(SESSION, "端末の前半");
    type("別の文");
    mocks.handleSocketCommand.mockImplementationOnce(async () => {
      observeSessionInput(SESSION, "続き");
      return outcome();
    });
    await act(async () => pressEnter());
    expect(sessionDraft(SESSION).text).toBe(left);
  });

  it("moves a shell's pending input line through the same route as the send", async () => {
    // The erase and the message that follows it must not race. pane.send_text
    // serialises per session; the terminal input queue is a separate lane, so
    // adopting through one and sending through the other could let the message
    // land first and then be eaten by its own backspaces.
    act(() => observeSessionInput(SESSION, "ls -la"));
    render(SHELL_TARGET);
    act(() => textarea().focus());

    expect(mocks.enqueueSessionWrite).not.toHaveBeenCalled();
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
    const [command, args] = mocks.handleSocketCommand.mock.calls[0];
    expect(command).toBe("pane.send_text");
    expect(args).not.toHaveProperty("enter");
    expect(args.sessionId).toBe(SESSION);
    expect(args.text).toBe("\x7f".repeat("ls -la".length));
    await act(async () => { await Promise.resolve(); });
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("ls -la");
  });

  it("leaves the pending line where it is when the erase fails", async () => {
    // Moving the text first and erasing in the background puts the same line in
    // the pane and in the editor, and the next send submits it twice.
    mocks.handleSocketCommand.mockRejectedValue(new Error("PTY_INPUT_BACKPRESSURE"));
    act(() => observeSessionInput(SESSION, "git status"));
    render(SHELL_TARGET);
    act(() => textarea().focus());
    await act(async () => { await Promise.resolve(); });

    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("PTY_INPUT_BACKPRESSURE"),
      "error",
    );
  });

  it("holds focus until the message is committed", async () => {
    // Focus handed back early reopens the bug in a narrower window: keystrokes
    // ride the terminal's own queue and land between the body and the submit key.
    let resolve: ((outcome: unknown) => void) | undefined;
    mocks.handleSocketCommand.mockReturnValue(new Promise((resolveFn) => { resolve = resolveFn; }));
    type("焦って戻さない");
    act(() => textarea().focus());
    pressEnter();

    expect(mocks.focusSessionSoon).not.toHaveBeenCalled();
    await act(async () => {
      resolve?.({ ok: true, confirmed: true });
      await Promise.resolve();
    });
    expect(mocks.focusSessionSoon).toHaveBeenCalledWith(SESSION);
  });

  it.each(["stay", "other field", "background"])("keeps a keyboard send focused until it commits (%s)", async next => {
    let finish!: (outcome: unknown) => void;
    mocks.handleSocketCommand.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    type("一通目");
    const send = container.querySelector<HTMLButtonElement>(".cmux-composer-send")!;
    // Tab to Send, then activate it without a mousedown (Enter or Space).
    act(() => { textarea().focus(); send.focus(); });
    expect(document.activeElement).toBe(send);
    act(() => send.click());
    expect(send.disabled).toBe(true);
    expect(document.activeElement).toBe(textarea());
    expect(mocks.focusSessionSoon).not.toHaveBeenCalled();

    if (next === "other field") act(() => container.appendChild(document.createElement("input")).focus());
    if (next === "background") act(() => textarea().blur());
    await act(async () => finish({ ok: true, confirmed: true }));
    expect(mocks.focusSessionSoon).toHaveBeenCalledTimes(next === "stay" ? 1 : 0);
    if (next === "stay") expect(mocks.focusSessionSoon).toHaveBeenCalledWith(SESSION);
  });

  it.each(["input", "button", "body"] as const)("leaves focus on a new %s when the pane send finishes", async destination => {
    let finish!: (outcome: unknown) => void;
    mocks.handleSocketCommand.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    type("一通目");
    act(() => textarea().focus());
    pressEnter();
    const next = destination === "body" ? document.body : container.appendChild(document.createElement(destination));
    await act(async () => {
      if (next === document.body) textarea().blur();
      else next.focus();
      finish({ ok: true, confirmed: true });
    });
    expect(document.activeElement).toBe(next);
    expect(mocks.focusSessionSoon).not.toHaveBeenCalled();
  });

  it("does not take focus back from someone already typing the next message", async () => {
    // Waiting for the send and then grabbing focus is worse than never grabbing
    // it: the message being typed is cut in half, the first part left in the
    // editor and the rest delivered straight to the PTY.
    let resolve: ((outcome: unknown) => void) | undefined;
    mocks.handleSocketCommand.mockReturnValue(new Promise((resolveFn) => { resolve = resolveFn; }));
    type("一通目");
    act(() => textarea().focus());
    pressEnter();
    type("二通目を書き始めた");
    await act(async () => {
      resolve?.({ ok: true, confirmed: true });
      await Promise.resolve();
    });

    expect(mocks.focusSessionSoon).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("二通目を書き始めた");
  });

  it("does not fire a second erase while the first is still in flight", async () => {
    // The mirror is cleared only when the erase lands, so a blur/focus inside
    // that window would read the same pending line again and send another run
    // of backspaces -- deleting the characters the first run uncovered.
    let resolve: ((outcome: unknown) => void) | undefined;
    mocks.handleSocketCommand.mockReturnValue(new Promise((resolveFn) => { resolve = resolveFn; }));
    act(() => observeSessionInput(SESSION, "ls -la"));
    render(SHELL_TARGET);
    act(() => textarea().focus());
    act(() => textarea().blur());
    act(() => textarea().focus());

    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve?.({ unverified: true });
      await Promise.resolve();
    });
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("ls -la");
  });

  it("keeps the pane's line ahead of whatever was typed while the erase flew", async () => {
    let resolve: ((outcome: unknown) => void) | undefined;
    mocks.handleSocketCommand.mockReturnValue(new Promise((resolveFn) => { resolve = resolveFn; }));
    act(() => observeSessionInput(SESSION, "ls -la"));
    render(SHELL_TARGET);
    act(() => textarea().focus());
    type("x");
    await act(async () => {
      resolve?.({ unverified: true });
      await Promise.resolve();
    });

    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("ls -lax");
  });

  it.each(["retained", "confirmed later", "superseded", "unknown"])("reports an agent send once (%s)", async mode => {
    const retained = "文が Codex の入力欄に残っていて、まだ送られていません。端末を開き、文を確かめてから Enter を押してください。";
    const unknown = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";
    let finish!: (message: string | null | undefined) => void;
    const delayed = new Promise<string | null | undefined>(resolve => { finish = resolve; });
    mocks.handleSocketCommand.mockResolvedValue({ ok: false, confirmed: false, reason: "submit_unconfirmed",
      checkDelivery: () => delayed });
    type("前の文");
    pressEnter();
    await act(async () => { await Promise.resolve(); });
    expect(mocks.pushToast).not.toHaveBeenCalled();
    type("次の文");
    const warning = mode === "retained" ? retained : mode === "unknown" ? unknown : null;
    await act(async () => finish(mode === "superseded" ? undefined : warning));
    expect(mocks.pushToast.mock.calls).toEqual(warning ? [[warning, "warning"]] : []);
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("次の文");
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it("says so when the pane could not confirm the submit", async () => {
    // pane.send_text resolves ok:false for an unmounted or unreadable pane.
    // Treating that as success is the silence this change exists to remove.
    mocks.handleSocketCommand.mockResolvedValue({ ok: false, confirmed: false, reason: "target_unmounted" });
    type("確認できない送信");
    pressEnter();
    await act(async () => { await Promise.resolve(); });

    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("target_unmounted"),
      "warning",
    );
    // Unconfirmed is not failed: the bytes went out, so the editor stays empty.
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
  });

  it("clears the editor immediately rather than waiting for the pane", () => {
    type("すぐ消える");
    pressEnter();

    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    expect(textarea().value).toBe("");
  });

  it.each([
    ["terminal_draft", "端末に書きかけの文があります。タブを開いて入力欄を確認してください。"],
    ["prompt_unavailable", "入力欄が見つかりません。タブを開いて端末を確認してください。"],
  ])("restores the untouched Claude message after %s", async (reason, message) => {
    const text = "別の文\n続きの行";
    type(text);
    mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, reason, message, restoreDraft: true,
      confirmed: false, textWritten: false, enterWritten: false });
    await act(async () => pressEnter());
    expect(textarea().value).toBe(text);
    expect(mocks.pushToast.mock.calls).toEqual([[message, "warning"]]);
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
    expect(mocks.focusSessionSoon).not.toHaveBeenCalled();
  });

  it("restores the unwritten pane draft and warns once on Codex startup timeout", async () => {
    render({ command: "codex", agentKind: "codex" });
    const message = "Codex の起動を確認できなかったため、文は書き込んでいません。";
    mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, reason: "codex_startup_timeout",
      textWritten: false, enterWritten: false, confirmed: false, message });
    const text = "最初の文\n続きの行";
    type(text);
    act(() => container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.click());
    expect(textarea().value).toBe("");
    await act(async () => { await Promise.resolve(); });
    expect(textarea().value).toBe(text);
    expect(mocks.pushToast.mock.calls).toEqual([[message, "warning"]]);
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it.each([
    ["codex_image_failed", "画像を付けられませんでした。端末の入力欄を確認してください。", true],
    ["input_revision", "端末で入力があったため送信を止めました。", true],
    ["codex_draft_remaining", "端末の入力欄に文が残っています。", false],
    ["send_in_progress", "ほかの文を送っている途中です。送信が終わってから、もう一度送ってください。", false],
  ] as const)("restores the pane text and attachment paths without another submit after %s", async (reason, message, textWritten) => {
    render({ command: "codex", agentKind: "codex" });
    const text = "見比べてください\nD:/test/a.png\nD:/test/b.png\n";
    type(text);
    mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, confirmed: false, restoreDraft: true,
      textWritten, enterWritten: false, reason, message });
    await act(async () => pressEnter());
    expect(textarea().value).toBe(text);
    expect(mocks.pushToast.mock.calls).toEqual([[message, "warning"]]);
    expect(mocks.focusSessionSoon).not.toHaveBeenCalled();
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it.each(["codex_image_failed", "codex_startup_timeout"])("keeps a later pane edit separate and offers recovery after %s", async reason => {
    render({ command: "codex", agentKind: "codex" });
    const first = "先に出した文\nD:/test/image.png";
    const message = reason === "codex_image_failed" ? "画像を付けられませんでした。" : "起動を確認できませんでした。";
    let finish!: () => void;
    mocks.handleSocketCommand.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ sent: false, confirmed: false, reason, message, restoreDraft: true,
        textWritten: reason === "codex_image_failed", enterWritten: false });
    }));
    type(first);
    pressEnter();
    type("次の文");
    await act(async () => finish());
    expect(textarea().value).toBe("次の文");
    const action = mocks.pushToast.mock.calls[0][2];
    expect(action.label).toBe("入力欄に戻す");
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toContainEqual(
      expect.objectContaining({ text: first, savable: true }));
    act(() => {
      const transfer = useComposerStore.getState().startPaneSendTransfer([SESSION]);
      expect(transfer.drafts()).toContainEqual(expect.objectContaining({ text: first, sessionId: SESSION }));
      transfer.finish(false);
    });
    act(() => action.run());
    expect(textarea().value).toBe("次の文");
    type("");
    act(() => action.run());
    expect(textarea().value).toBe(first);
    expect(useComposerStore.getState().paneSendsBySession[SESSION]?.some(entry => entry.text === first)).not.toBe(true);
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it("puts the text back when the send never reached the pane", async () => {
    mocks.handleSocketCommand.mockRejectedValue(new Error("session is not a known pane"));
    type("届かなかった文");
    pressEnter();
    await act(async () => { await Promise.resolve(); });

    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("届かなかった文");
    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("session is not a known pane"),
      "error",
    );
  });

  it("keeps text typed while the failed send was in flight", async () => {
    let reject: ((error: Error) => void) | undefined;
    mocks.handleSocketCommand.mockReturnValue(new Promise((_, rejectFn) => { reject = rejectFn; }));
    type("先に出した文");
    pressEnter();
    type("あとから打った文");
    await act(async () => {
      reject?.(new Error("write failed"));
      await Promise.resolve();
    });

    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("先に出した文\nあとから打った文");
  });

  it("does not send an Enter of its own when the draft is empty", () => {
    pressEnter();
    // Both lanes, so this still means something if the composer ever goes back
    // to writing into the terminal queue directly.
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(mocks.chunkedWrite).not.toHaveBeenCalled();
    expect(mocks.enqueueSessionWrite).not.toHaveBeenCalled();
  });
});

describe("pane composer image attachments", () => {
  const SAVED = "C:/Users/sample/.mycmux/attachments/20261223/a.png";
  const png = () => new File(["image"], "shot.png", { type: "image/png" });

  beforeEach(() => {
    mocks.invoke.mockImplementation(async (command: string) => command === "save_dashboard_attachment" ? SAVED : null);
    mocks.isDirectory.mockResolvedValue(false);
    vi.stubGlobal("FileReader", class {
      result = "data:image/png;base64,aW1hZ2U=";
      onload?: () => void;
      readAsDataURL() { queueMicrotask(() => this.onload?.()); }
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useComposerStore.setState({ pendingBySession: {} });
  });

  async function paste(files: File[], text = "") {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files, getData: () => text } });
    await act(async () => { textarea().dispatchEvent(event); });
    return event.defaultPrevented;
  }
  async function drop(paths: string[]) {
    let routed = false;
    await act(async () => { routed = routeReplyImageDrop(paths, textarea()); });
    return routed;
  }
  const draft = () => useComposerStore.getState().draftBySession[SESSION];

  it("saves a pasted image and sends its path on a line of its own", async () => {
    type("これを見て");
    expect(await paste([png()])).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("save_dashboard_attachment", { mime: "image/png", data: "aW1hZ2U=" });
    expect(draft()).toBe(`これを見て\n${SAVED}\n`);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({
      text: `\x1b[200~これを見て\n${SAVED}\x1b[201~`, enter: true,
    }));
  });

  it("leaves a paste that carries text to the textarea", async () => {
    expect(await paste([png()], "cell text")).toBe(false);
    expect(await paste([], "plain")).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith("save_dashboard_attachment", expect.anything());
  });

  it("says why a file that is not an image was not attached", async () => {
    await paste([new File(["a"], "a.txt", { type: "text/plain" })]);
    expect(draft()).toBeUndefined();
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("PNG"), "warning");
  });

  it("holds the send until the image is saved", async () => {
    let finish!: (path: string) => void;
    mocks.invoke.mockImplementation((command: string) => command === "save_dashboard_attachment"
      ? new Promise<string>(resolve => { finish = resolve; }) : Promise.resolve(null));
    type("先に文");
    await paste([png()]);
    expect(container.querySelector('[role="status"]')?.textContent).toContain("読み込んでいます");
    expect(container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.disabled).toBe(true);
    await act(async () => pressEnter());
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    await act(async () => finish(SAVED));
    expect(draft()).toBe(`先に文\n${SAVED}\n`);
    expect(container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.disabled).toBe(false);
  });

  it("keeps a late image in the draft of the tab it was pasted into", async () => {
    let finish!: (path: string) => void;
    mocks.invoke.mockImplementation((command: string) => command === "save_dashboard_attachment"
      ? new Promise<string>(resolve => { finish = resolve; }) : Promise.resolve(null));
    await paste([png()]);
    act(() => root.render(<PaneComposer sessionId="session-2" target={CLAUDE_TARGET} />));
    expect(textarea().disabled).toBe(false);
    await act(async () => finish(SAVED));
    expect(draft()).toBe(`${SAVED}\n`);
    expect(useComposerStore.getState().draftBySession["session-2"]).toBeUndefined();
  });

  // What the keyboard does: insert at the caret of the focused editor.
  function insertAtCaret(text: string) {
    const field = textarea();
    const { value, selectionStart, selectionEnd } = field;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
        .call(field, value.slice(0, selectionStart) + text + value.slice(selectionEnd));
      field.setSelectionRange(selectionStart + text.length, selectionStart + text.length);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  function holdSave() {
    const held = { finish: (_path: string): void => {} };
    mocks.invoke.mockImplementation((command: string) => command === "save_dashboard_attachment"
      ? new Promise<string>(resolve => { held.finish = resolve; }) : Promise.resolve(null));
    return held;
  }
  const composition = (type: string) => act(async () => {
    textarea().dispatchEvent(new CompositionEvent(type, { bubbles: true }));
  });
  const sentBody = () => mocks.handleSocketCommand.mock.calls[0][1].text;

  it("sends an image pasted before the text after that text", async () => {
    textarea().focus();
    await paste([png()]);
    insertAtCaret("これを見て");
    expect(draft()).toBe(`${SAVED}\nこれを見て`);
    await act(async () => pressEnter());
    expect(sentBody()).toBe(`\x1b[200~これを見て\n${SAVED}\x1b[201~`);
  });

  it("moves dropped image paths behind later text and leaves typed paths in place", async () => {
    await drop(["D:\\shots\\a.png", "D:\\shots\\b.png"]);
    insertAtCaret("C:/typed/c.png\nと比べて");
    await act(async () => pressEnter());
    expect(sentBody()).toBe("\x1b[200~C:/typed/c.png\nと比べて\nD:/shots/a.png\nD:/shots/b.png\x1b[201~");
  });

  it("keeps the caret where the user moved it while an image was saving", async () => {
    const held = holdSave();
    type("前後");
    textarea().focus();
    await paste([png()]);
    act(() => textarea().setSelectionRange(1, 1));
    await act(async () => held.finish(SAVED));
    expect(draft()).toBe(`前後\n${SAVED}\n`);
    expect([textarea().selectionStart, textarea().selectionEnd]).toEqual([1, 1]);
  });

  it("does not leave the caret in front of a path added to an empty last line", async () => {
    const held = holdSave();
    textarea().focus();
    await paste([png()]);
    insertAtCaret("見て\n");
    await act(async () => held.finish(SAVED));
    expect(textarea().selectionStart).toBe(draft()!.length);
  });

  it("writes a saved image only after the IME conversion ends", async () => {
    const held = holdSave();
    textarea().focus();
    await paste([png()]);
    await composition("compositionstart");
    insertAtCaret("にほん");
    await act(async () => held.finish(SAVED));
    expect(draft()).toBe("にほん");
    expect(textarea().value).toBe("にほん");
    expect(container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.disabled).toBe(true);
    await composition("compositionend");
    expect(draft()).toBe(`にほん\n${SAVED}\n`);
    expect(textarea().selectionStart).toBe("にほん".length);
    expect(container.querySelector<HTMLButtonElement>(".cmux-composer-send")!.disabled).toBe(false);
  });

  it("quotes files and images for the shell running at each drop, even on a cmd tab", async () => {
    render({ command: "cmd.exe" });
    let cmd = true;
    mocks.invoke.mockImplementation(async (command: string) => command === "is_session_cmd" && cmd);
    await drop(["D:/c$x.txt"]);
    cmd = false;
    await drop(["D:/$(echo ran).txt"]);
    await drop(["D:/\x60echo ran\x60.png"]);
    const line = "\"D:/c$x.txt\" 'D:/$(echo ran).txt' 'D:/\x60echo ran\x60.png'";
    expect(draft()).toBe(line + " ");
    await act(async () => pressEnter());
    expect(sentBody()).toBe(line);
  });

  it("puts quoted image paths on one line for a shell", async () => {
    render(SHELL_TARGET);
    await drop(["D:\\shots\\b c.jpg", "D:\\shots\\a.png"]);
    mocks.invoke.mockImplementation(async (command: string) => command === "save_dashboard_attachment"
      ? "C:\\Users\\sample user\\.mycmux\\attachments\\20261223\\a.png" : null);
    await paste([png()]);
    const line = '"D:/shots/b c.jpg" "D:/shots/a.png" "C:/Users/sample user/.mycmux/attachments/20261223/a.png" ';
    expect(draft()).toBe(line);
    await act(async () => pressEnter());
    expect(sentBody()).toBe(line.trimEnd());
  });

  it("attaches the paths of dropped image files", async () => {
    expect(await drop(["D:\\shots\\a.png", "D:\\shots\\b c.jpg"])).toBe(true);
    expect(draft()).toBe("D:/shots/a.png\nD:/shots/b c.jpg\n");
    expect(mocks.enqueueSessionWrite).not.toHaveBeenCalled();
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("puts a dropped file or folder path in the draft instead of the terminal line", async () => {
    type("見て");
    await drop(["D:\\memo.txt", "D:\\a.png"]);
    mocks.isDirectory.mockResolvedValue(true);
    expect(humanSent.noteHumanSent).toHaveBeenCalledWith(SESSION, undefined);
    await drop(["D:\\folder.png"]);
    expect(draft()).toBe('見て "D:/memo.txt" "D:/a.png" "D:/folder.png" ');
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("does not change a draft that is waiting for a batch confirmation", async () => {
    type("keep");
    act(() => { useComposerStore.getState().setPendingSend(SESSION, Symbol(), true); });
    await drop(["D:/memo.txt"]);
    expect(humanSent.noteHumanSent).not.toHaveBeenCalled();
    expect(draft()).toBe("keep");
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining("送信の確認中"), "warning");
  });

  it("reads the clipboard image on Alt+V", async () => {
    const read = vi.fn().mockResolvedValue([{ types: ["image/png"], getType: async () => new Blob(["image"], { type: "image/png" }) }]);
    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows", clipboard: { read } });
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(read).toHaveBeenCalledOnce();
    expect(draft()).toBe(`${SAVED}\n`);
  });
});
