/**
 * The service, model and effort each AI feature runs on. Mirrors
 * `ai::feature_config` in src-tauri/src/ai/mod.rs; the two are held together by
 * tests/fixtures/ai_feature_sets.json.
 */
import { useAiSettingsStore, type AiFeature } from "../stores/aiSettingsStore";
import type { ModelChoice } from "./agentCatalog";
import { INITIAL_AI_SETS, normalizeAiProvider, type AiProviderId } from "./aiModels";
import { loadCodexModels } from "./claudeCodexModels";
import type { PresendReadingProvider } from "./presendReading";

export interface AiSet {
  provider: AiProviderId;
  /** The name handed to the CLI. */
  model: string;
  family: string | null;
  effort: string;
}

export interface AiModelChoice {
  family: string;
  label: string;
  /** Codex only; Claude Code picks the version of a family itself. */
  version: string | null;
  model: string;
  /** The efforts this model takes, out of `AI_EFFORTS`. */
  efforts: readonly string[];
}

type AiState = ReturnType<typeof useAiSettingsStore.getState>;

export const AI_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

const FAMILIES: Record<AiProviderId, readonly string[]> = {
  "claude-code": ["haiku", "sonnet", "opus", "fable"],
  codex: ["luna", "terra", "sol", "astra"],
};

/** Used until this computer has a Codex model list. */
const CODEX_FALLBACK: Record<string, string> = {
  luna: "gpt-6-luna",
  terra: "gpt-6.1-terra",
  sol: "gpt-6.2-sol",
  astra: INITIAL_AI_SETS.codex.model,
};

/** `[6, 3]` for `gpt-6.3-astra`, when the ID belongs to `family`. */
function codexVersion(model: string, family: string): number[] | null {
  if (!model.startsWith("gpt-") || !model.endsWith(`-${family}`)) return null;
  const parts = model.slice(4, -(family.length + 1)).split(".");
  return parts.every((part) => /^\d+$/.test(part)) ? parts.map(Number) : null;
}

function isNewer(version: number[], than: number[]): boolean {
  const at = version.findIndex((part, index) => part !== than[index]);
  if (at < 0) return false;
  return at >= than.length || version[at] > than[at];
}

export function familyModel(
  provider: AiProviderId, family: string, stored: string, codexModels: readonly ModelChoice[],
): string {
  if (provider === "claude-code") return family;
  let newest: { model: string; version: number[] } | null = null;
  for (const { value } of codexModels) {
    const version = codexVersion(value, family);
    if (version && (!newest || isNewer(version, newest.version))) newest = { model: value, version };
  }
  if (newest) return newest.model;
  if (codexVersion(stored, family)) return stored;
  return CODEX_FALLBACK[family] ?? stored;
}

export function aiModelChoices(provider: AiProviderId, codexModels: readonly ModelChoice[]): AiModelChoice[] {
  return FAMILIES[provider].map((family) => {
    const model = familyModel(provider, family, "", codexModels);
    const listed = codexModels.find((choice) => choice.value === model)?.efforts;
    return {
      family,
      label: family[0].toUpperCase() + family.slice(1),
      version: codexVersion(model, family)?.join(".") ?? null,
      model,
      efforts: listed?.length ? AI_EFFORTS.filter((effort) => listed.includes(effort)) : AI_EFFORTS,
    };
  });
}

/** The set `feature` runs on, its own or the shared one. `null` while AI is off. */
export function aiFeatureSetFrom(state: AiState, feature: AiFeature): AiSet | null {
  if (!state.aiEnabled) return null;
  const own = state.aiFeatureSets[feature];
  const provider = own ? normalizeAiProvider(own.provider) : state.aiProvider;
  const stored = own ? own.model : state.aiModel;
  const family = (own ? own.family : state.aiModelFamily) ?? null;
  return {
    provider,
    model: family ? familyModel(provider, family, stored, state.codexModels) : stored.trim(),
    family,
    effort: (own ? own.effort : state.aiEffort) ?? "low",
  };
}

export function aiFeatureSet(feature: AiFeature): AiSet | null {
  return aiFeatureSetFrom(useAiSettingsStore.getState(), feature);
}

/** One string for "did the set change", safe to select from the store. */
export function aiSetKey(set: AiSet | null): string {
  return set ? `${set.provider}:${set.model}:${set.effort}` : "off";
}

/**
 * Where the check before sending goes. Until the settings are migrated, the
 * destination saved by the older build stands, so no draft changes service.
 */
export function presendDestination(state: AiState, saved: PresendReadingProvider): PresendReadingProvider {
  const own = state.aiFeatureSets.presend;
  if (state.aiLinkEnabled === null && !own) return saved;
  return (own?.provider ?? state.aiProvider) === "claude-code" ? "claude" : "codex";
}

export function refreshCodexModels(): Promise<void> {
  return loadCodexModels().then((models) => useAiSettingsStore.getState().setCodexModels(models));
}
