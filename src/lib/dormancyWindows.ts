import { delegationReadWithTimeout } from "../components/dashboard/delegationModel";
import { webPaneCommandContext } from "../components/workspace/webPaneCommandQueue";
import type { AgentDormancyApproval, AgentDormancyProposal } from "../stores/agentDormancyStore";
import type { DormancyPressureMode, DormancyPressureSample } from "./agentDormancy";
import { listenForPeerSocketCommandEvent, PEER_COMMAND_TIMEOUT_MS, requestPeerSocketCommand } from "./socketCommandWindows";

const events = { request: "mycmux://dormancy-check", response: "mycmux://dormancy-result" };

const PEER_TIMEOUT_MS = 3_000;
const STOP_LOCK = "mycmux:dormancy-stop";

interface Check {
  mode: DormancyPressureMode;
  sample: DormancyPressureSample;
  approval?: AgentDormancyApproval;
}

type Result = { proposal: AgentDormancyProposal } | { stopped: string; automatic: boolean }
  | { unavailable: true } | { missedReply: true; responsive: boolean } | undefined;

interface IdleTab {
  sessionId: string;
  lastActivityAt: number;
}

export interface DormancyJob extends IdleTab {
  owner?: string;
  run: (check: Check, expiresAt?: number) => Promise<Result>;
}

// A stop already handed to the backend can outlive the owner's reply deadline.
// Never queue another stop behind it using a measurement taken before it finished.
export async function withDormancyStop<T>(run: () => Promise<T>, onRelease?: () => void): Promise<T | undefined> {
  if (!navigator.locks) return run();
  return await navigator.locks.request<Promise<T> | undefined>(STOP_LOCK, { ifAvailable: true }, lock => {
    if (lock) return run();
    // Only a fresh measurement can be deferred. A stale check must expire.
    if (onRelease) void navigator.locks.request(STOP_LOCK, {}, onRelease).catch(() => {});
  });
}

// Only the owner keeps screen observations and can recheck drafts or save an unread reply.
export function listenForDormancyChecks(collect: () => Promise<DormancyJob[]>) {
  let round = "";
  let coordinator = "";
  const jobs = new Map<string, DormancyJob>();
  return listenForPeerSocketCommandEvent(
    ({ cmd }) => cmd === "dormancy.observe" || cmd === "dormancy.check" || cmd === "dormancy.ping",
    async ({ cmd, requestId, replyWindow, expiresAt, args }) => {
      if (cmd === "dormancy.observe") {
        round = requestId;
        coordinator = replyWindow;
        jobs.clear();
        const observed = await collect();
        if (round !== requestId || Date.now() >= expiresAt) return [];
        for (const job of observed) jobs.set(job.sessionId, job);
        return observed.map(({ sessionId, lastActivityAt }) => ({ sessionId, lastActivityAt, round }));
      }
      if (!args || replyWindow !== coordinator || args.round !== round) return { unavailable: true };
      if (cmd === "dormancy.ping") return true;
      if (typeof args.sessionId !== "string") return;
      const job = jobs.get(args.sessionId);
      if (!job || !args.check) return { unavailable: true };
      jobs.delete(args.sessionId);
      return job.run(args.check as Check, expiresAt);
    }, undefined, events,
  );
}

export async function peerDormancyJobs(owner: string): Promise<DormancyJob[]> {
  const request = (cmd: string, args: Record<string, unknown>, timeoutMs = PEER_TIMEOUT_MS) => {
    const context = webPaneCommandContext(cmd);
    // Bound listener setup too, and give the owner the same cutoff for starting a stop.
    context.deadline = context.receivedAt + timeoutMs;
    return delegationReadWithTimeout(requestPeerSocketCommand(owner, cmd, args, context, { events }), timeoutMs);
  };
  const tabs = await request("dormancy.observe", {}) as (IdleTab & { round: string })[];
  return tabs.map(({ round, sessionId, lastActivityAt }) => ({
    owner, sessionId, lastActivityAt,
    run: async (check) => {
      const timeoutMs = check.approval ? PEER_COMMAND_TIMEOUT_MS : PEER_TIMEOUT_MS;
      // Probe during a slow check so a silent window costs only one timeout per sweep.
      let responsive = false;
      let probing = false;
      const probe = async () => {
        probing = true;
        responsive = await request("dormancy.ping", { round }).then(ok => ok === true, () => false);
      };
      const timer = tabs.length > 1 ? setTimeout(probe, timeoutMs / 2) : undefined;
      try {
        return await request("dormancy.check", { round, sessionId, check }, timeoutMs) as Result;
      } catch {
        if (timer !== undefined && !probing) {
          clearTimeout(timer);
          await probe();
        }
        return { missedReply: true, responsive } as const;
      } finally {
        clearTimeout(timer);
      }
    },
  }));
}
