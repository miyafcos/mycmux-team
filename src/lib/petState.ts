import type { PetSpriteState } from "../components/workspace/PetSprite";
import type { Seat } from "./seat";

export type PetTier = "calling" | "stuck" | "working" | "ready" | "resting";

export interface PetTierInput {
  tabType?: "terminal" | "web" | "browser" | "online";
  /** What the backend says about the tab's conversation. */
  seat?: Seat | null;
}

export const PET_DEMOTE_HOLD_MS = 3_000;

export function classifyPetTier({ tabType, seat }: PetTierInput): PetTier {
  if (tabType === "web" || tabType === "browser" || tabType === "online") return "resting";
  if (!seat || seat.dormant || seat.done_marked) return "resting";
  switch (seat.kind) {
    case "needs_answer": return "calling";
    case "error":
    case "cut":
    case "limit": return "stuck";
    case "working":
    case "background": return "working";
    case "ended": return seat.review ? "ready" : "resting";
    case "unknown": return seat.needs_you ? "calling" : "resting";
    default: return "resting";
  }
}

const PET_PRIORITY: readonly PetTier[] = ["calling", "stuck", "working", "ready", "resting"];

export function aggregatePetTier(tiers: readonly PetTier[]): PetTier {
  return PET_PRIORITY.find((tier) => tiers.includes(tier)) ?? "resting";
}

export function petSpriteStateFor(tier: PetTier): PetSpriteState {
  return tier;
}
