import type { Workspace } from "../../types";
import { buildDashboardCards, type DashboardCardModel, type DashboardModelInput } from "../dashboard/dashboardModel";
import { liveTerms, termCache } from "./terminalCache";

type CardInput = Omit<DashboardModelInput, "now" | "hasTerminalBuffer">;
let cached: { tick: number; workspaces: readonly Workspace[]; input: CardInput; cards: DashboardCardModel[] } | undefined;
const hasTerminalBuffer = (id: string) => liveTerms.has(id) || termCache.has(id);

/** One bounded memo shared by every tab. Invalidate on a shared tick, never on each reader's render. */
export function getAgentTabCards(workspaces: readonly Workspace[], input: CardInput, tick: number): DashboardCardModel[] {
  const keys = Object.keys(input) as (keyof CardInput)[];
  if (cached && cached.tick === tick && cached.workspaces === workspaces && keys.length === Object.keys(cached.input).length
    && keys.every(key => input[key] === cached!.input[key])) return cached.cards;
  const cards = buildDashboardCards(workspaces, { ...input, now: Date.now(), hasTerminalBuffer });
  cached = { tick, workspaces, input, cards };
  return cards;
}
