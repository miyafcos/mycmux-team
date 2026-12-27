import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { windowLabel } from "./windowContext";
import { liveWindowLabels } from "./liveWindows";
import type { WebPaneCommandContext } from "../components/workspace/webPaneCommandQueue";

export type SocketArgs = Record<string, unknown> | null | undefined;
export const PEER_COMMAND_EVENTS = {
  request: "mycmux://socket-command",
  response: "mycmux://socket-command-result",
};
export const PEER_COMMAND_TIMEOUT_MS = 20_000;
const RESUME_REPLY_GRACE_MS = 5_000;

export class SocketCommandDeadlineError extends Error {
  constructor(command: string, readonly phase: "before_dispatch" | "after_dispatch") {
    super(phase === "before_dispatch" ? command + " owner request expired" : command + " owner window did not respond");
  }
}

export interface PeerSocketCommandRequest {
  requestId: string;
  targetWindow: string;
  replyWindow: string;
  cmd: string;
  args: SocketArgs;
  expiresAt: number;
  context: WebPaneCommandContext;
  preflightOnly?: boolean;
  resumeUntil?: number;
  cancel?: boolean;
}
export interface ResumeWait {
  signal?: AbortSignal;
  extend?: () => Promise<number>;
}
interface PeerSocketCommandResponse {
  requestId: string;
  ownerWindow: string;
  result?: unknown;
  error?: string;
  expiredBeforeExecution?: boolean;
  loading?: boolean;
}
type PeerEvents = typeof PEER_COMMAND_EVENTS;

// All peers in one seat sync share a context. Never reuse its snapshot on a later resume.
const seatPeers = new WeakMap<WebPaneCommandContext, Promise<Set<string>>>();

/** A reply belongs to both one request and one addressed owner. */
export async function requestPeerSocketCommand(
  targetWindow: string, cmd: string, args: SocketArgs,
  context: WebPaneCommandContext,
  options: { events?: PeerEvents; preflightOnly?: boolean; signal?: AbortSignal; resumeUntil?: number } = {},
): Promise<unknown> {
  if (cmd === "seat.tabs") {
    let peers = seatPeers.get(context);
    if (!peers) {
      peers = liveWindowLabels().then(labels => new Set(labels));
      seatPeers.set(context, peers);
    }
    if (!(await peers).has(targetWindow)) return true;
  }
  const events = options.events ?? PEER_COMMAND_EVENTS;
  const replyWindow = windowLabel(), requestId = crypto.randomUUID();
  // Only the private resume request waits for CLI startup. Let the owner report a
  // failed launch after its deadline without extending permission to write.
  const resume = cmd === "resume.send";
  const expiresAt = resume ? context.deadline : Math.min(context.deadline, Date.now() + PEER_COMMAND_TIMEOUT_MS);
  let replyBy = resume ? expiresAt + RESUME_REPLY_GRACE_MS : expiresAt;
  const resumeUntil = resume ? options.resumeUntil : undefined;
  const signal = resume ? options.signal : undefined;
  const request: PeerSocketCommandRequest = {
    requestId, targetWindow, replyWindow, cmd, args, expiresAt, context,
    ...(resumeUntil ? { resumeUntil } : {}),
    ...(options.preflightOnly ? { preflightOnly: true } : {}),
  };
  let resolve!: (result: unknown) => void, reject!: (error: unknown) => void;
  const response = new Promise<unknown>((done, fail) => { resolve = done; reject = fail; });
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => reject(new SocketCommandDeadlineError(cmd, "after_dispatch")), replyBy - Date.now());
  };
  const cancel = () => {
    // Only the owner can tell whether it has already submitted the message.
    void emitTo(targetWindow, events.request, { ...request, cancel: true }).catch(reject);
    replyBy = Math.min(replyBy, Date.now() + 1000);
    arm();
  };
  const unlisten = await listen<PeerSocketCommandResponse>(events.response, ({ payload }) => {
    if (finished || payload.requestId !== requestId || payload.ownerWindow !== targetWindow) return;
    if (payload.loading) {
      if (resumeUntil && !signal?.aborted && Date.now() < replyBy) {
        replyBy = resumeUntil + RESUME_REPLY_GRACE_MS;
        arm();
      }
      return;
    }
    finished = true;
    if (payload.expiredBeforeExecution) { reject(new SocketCommandDeadlineError(cmd, "before_dispatch")); return; }
    if (Date.now() >= replyBy) { reject(new SocketCommandDeadlineError(cmd, "after_dispatch")); return; }
    if (payload.error !== undefined) reject(new Error(payload.error));
    else resolve(payload.result);
  }, { target: { kind: "Window", label: replyWindow } });
  try {
    if (signal?.aborted || Date.now() >= expiresAt) throw new SocketCommandDeadlineError(cmd, "before_dispatch");
    signal?.addEventListener("abort", cancel, { once: true });
    arm();
    const [, result] = await Promise.all([emitTo(targetWindow, events.request, request), response]);
    return result;
  } finally {
    finished = true;
    signal?.removeEventListener("abort", cancel);
    clearTimeout(timer);
    unlisten();
  }
}

/** Hydrate, then execute once against the owner's live state. Expired requests
 * cannot begin an operation, even if hydration or event delivery was delayed. */
export async function listenForPeerSocketCommandEvent(
  accepts: (request: PeerSocketCommandRequest) => boolean,
  execute: (request: PeerSocketCommandRequest, wait?: ResumeWait) => Promise<unknown>,
  ready: (request: PeerSocketCommandRequest) => Promise<void> = async () => {},
  events: PeerEvents = PEER_COMMAND_EVENTS,
): Promise<UnlistenFn> {
  const label = windowLabel(), seen = new Map<string, number>();
  const resumes = new Map<string, AbortController>();
  let disposed = false;
  const unlisten = await listen<PeerSocketCommandRequest>(events.request, async ({ payload }) => {
    if (disposed || payload.targetWindow !== label || !payload.requestId || !payload.replyWindow
      || !Number.isFinite(payload.expiresAt) || !payload.context || !accepts(payload)) return;
    for (const [id, expiry] of seen) if (expiry <= Date.now()) seen.delete(id);
    const resume = payload.cmd === "resume.send";
    if (resume && payload.cancel) {
      resumes.get(payload.requestId)?.abort();
      seen.set(payload.requestId, payload.expiresAt);
      return;
    }
    // A slow restore can still be active beyond its original dispatch deadline.
    if (seen.has(payload.requestId) || resumes.has(payload.requestId)) return;
    seen.set(payload.requestId, payload.expiresAt);
    const controller = resume ? new AbortController() : undefined;
    if (controller) resumes.set(payload.requestId, controller);
    let response: PeerSocketCommandResponse;
    try {
      await ready(payload);
      if (disposed || controller?.signal.aborted || Date.now() >= payload.expiresAt) {
        throw new SocketCommandDeadlineError(payload.cmd, "before_dispatch");
      }
      const { requestId, resumeUntil } = payload;
      const extend = resumeUntil && Number.isFinite(resumeUntil) ? async () => {
        await emitTo(payload.replyWindow, events.response, { requestId, ownerWindow: label, loading: true });
        return resumeUntil;
      } : undefined;
      const result = controller ? await execute(payload, { signal: controller.signal, extend }) : await execute(payload);
      response = { requestId, ownerWindow: label, result };
    } catch (error) {
      response = {
        requestId: payload.requestId, ownerWindow: label,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof SocketCommandDeadlineError && error.phase === "before_dispatch"
          ? { expiredBeforeExecution: true } : {}),
      };
    } finally {
      if (controller) resumes.delete(payload.requestId);
    }
    if (!disposed) await emitTo(payload.replyWindow, events.response, response);
  }, { target: { kind: "Window", label } });
  return () => {
    disposed = true;
    for (const controller of resumes.values()) controller.abort();
    seen.clear();
    unlisten();
  };
}
