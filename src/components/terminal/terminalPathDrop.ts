import { isPtyDetectableAgentKind, resolveDisplayAgentKind } from "../../lib/agentDisplayKind";
import { cmdForDrop } from "../../lib/cmdTab";
import { needsShellQuoting, quoteDroppedPath } from "../../lib/droppedPath";
import { noteHumanSent } from "../../lib/humanSent";
import { isDirectory, writeToSession } from "../../lib/ipc";
import { isScreenDocked, screenDockRevision } from "../../lib/settingsDock";
import { useComposerStore } from "../../stores/composerStore";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useToastStore } from "../../stores/toastStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";

function hasVisibleConversation(pane: Element, sessionId: string): boolean {
  const conversation = pane.querySelector<HTMLElement>(".terminal-transcript-panel--tab");
  return conversation?.dataset.terminalTranscriptSession === sessionId
    && !conversation.closest("[hidden],[aria-hidden=true],[inert]");
}

/** An agent takes a typed `cd` as a message, so it must not get the Enter. */
function agentMayBeRunning(sessionId: string): boolean {
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  const live = volatileMetadata[sessionId];
  if (resolveDisplayAgentKind(live?.liveAgentKind)) return true;
  const tab = useWorkspaceListStore.getState().workspaces
    .flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs))
    .find(candidate => candidate.sessionId === sessionId);
  const declared = resolveDisplayAgentKind(
    tab?.agentKind ?? metadata[sessionId]?.agentKind, tab?.commandArgv, tab?.launchEnv?.MYCMUX_LAUNCH_TARGET);
  if (!declared) return false;
  // The saved kind outlives the agent: an observed empty shell overrides it,
  // except for agents the process monitor cannot see.
  return !(live?.liveAgentKind === null && live.liveAgentObservationKnown !== false
    && isPtyDetectableAgentKind(declared));
}

/** Route a native file drop to the pane under the pointer. */
export async function handleTerminalPathDrop(paths: readonly string[], target: Element | null): Promise<void> {
  if (!paths.length || isScreenDocked()) return;
  const dockRevision = screenDockRevision();
  const pane = target?.closest("[data-session-id]");
  const sessionId = pane?.getAttribute("data-session-id");
  if (!pane || !sessionId) return;

  const cancelled = () => dockRevision !== screenDockRevision()
    || useComposerStore.getState().closingSessions.has(sessionId)
    || !pane.isConnected || pane.getAttribute("data-session-id") !== sessionId
    || !!pane.closest("[hidden],[aria-hidden=true],[inert]")
    || (typeof pane.checkVisibility === "function" && !pane.checkVisibility({ visibilityProperty: true }));
  const toDraft = hasVisibleConversation(pane, sessionId);
  // Check before each lookup and again at the destination. Ordinary paths need no shell lookup.
  let directory = false;
  if (!toDraft && paths.length === 1) {
    if (cancelled()) return;
    try { directory = await isDirectory(paths[0]); } catch { /* fall through to paste */ }
  }
  let cmd = false;
  if (paths.some(needsShellQuoting)) {
    if (cancelled()) return;
    cmd = await cmdForDrop(sessionId, paths);
  }
  const quoted = paths.map(path => quoteDroppedPath(path, undefined, cmd)).join(" ");
  const noteDrop = () => noteHumanSent(sessionId, usePaneMetadataStore.getState().metadata[sessionId]?.agentSessionId);
  const routeToDraftOrCancel = () => {
    if (cancelled()) return true;
    if (!hasVisibleConversation(pane, sessionId)) return toDraft;
    const composer = useComposerStore.getState();
    // A batch can restore just the unwritten recipients when it completes.
    // Respect the editor lock so a drop cannot separate them from the draft.
    if (composer.pendingBySession[sessionId]?.mode === true) {
      useToastStore.getState().pushToast("送信の確認中です。確認が終わってからもう一度ドロップしてください。", "warning");
      return true;
    }
    const draft = composer.draftBySession[sessionId] ?? "";
    const separator = draft && !/\s$/.test(draft) ? " " : "";
    noteDrop();
    composer.setDraft(sessionId, draft + separator + quoted + " ");
    return true;
  };
  if (routeToDraftOrCancel()) return;

  if (directory) {
    try {
      noteDrop();
      await writeToSession(sessionId, agentMayBeRunning(sessionId) ? quoted + " " : `cd ${quoted}\r`);
      return;
    } catch { /* fall through to paste */ }
    if (routeToDraftOrCancel()) return;
  }
  noteDrop();
  await writeToSession(sessionId, quoted + " ");
}
