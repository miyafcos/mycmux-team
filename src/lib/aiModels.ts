// Catalog of CLI providers and model IDs for the background AI features.
//
// This file is the single source of truth for the *presets*. The Rust side
// deliberately keeps no catalog: it receives an opaque model string and puts
// it on the argv. The only value duplicated across the boundary is the
// initial pair (INITIAL_AI_SETS), which
// tests/test_ai_settings_contract.py pins to db/storage.rs.
//
// Note that ailog/price.rs holds *family stems* ("opus-5", "gpt-5.6-luna")
// used for cost aggregation. Those are not CLI model IDs — "opus-5" is not
// something `claude --model` accepts — so it cannot be reused here.

export type AiProviderId = "claude-code" | "codex";

export interface AiModelPreset {
  /** Exact string handed to `--model`. */
  id: string;
  /** Short hint shown next to the entry in the datalist. */
  note: string;
}

export interface AiProviderDef {
  id: AiProviderId;
  /** Product name shown in the UI. */
  label: string;
  /** Executable name, used in "is it installed?" messages. */
  cli: string;
  defaultModel: string;
  presets: AiModelPreset[];
}

/** What a new user starts on, mirrored by the constants in src-tauri/src/ai/mod.rs. */
export const INITIAL_AI_SETS: Record<AiProviderId, { model: string; family: string; effort: string }> = {
  codex: { model: "gpt-6.3-astra", family: "astra", effort: "low" },
  "claude-code": { model: "haiku", family: "haiku", effort: "low" },
};

/** The initial models up to 0.91.4; a saved one of these moves to the new set. */
export const PREVIOUS_DEFAULT_MODELS: Record<AiProviderId, string> = {
  codex: "gpt-5.6-luna",
  "claude-code": "claude-haiku-4-5-20251001",
};

export const AI_PROVIDERS: readonly AiProviderDef[] = [
  {
    id: "codex",
    label: "Codex",
    cli: "codex",
    defaultModel: INITIAL_AI_SETS.codex.model,
    presets: [
      { id: "gpt-6.2-sol", note: "最新・標準" },
      { id: "gpt-6.3-astra", note: "最新・最上位" },
      { id: "gpt-6.2-astra", note: "前の世代・最上位" },
      { id: "gpt-6.1-sol", note: "前の世代・標準" },
      { id: "gpt-6-sol", note: "旧世代・標準" },
      { id: "gpt-6-luna", note: "前の世代・高速" },
      { id: "gpt-6-astra", note: "旧世代・最上位" },
      { id: "gpt-5.6-luna", note: "旧世代・高速" },
      { id: "gpt-5.6-terra", note: "標準" },
      { id: "gpt-5.6-sol", note: "高精度・高コスト" },
    ],
  },
  {
    id: "claude-code",
    label: "Claude Code",
    cli: "claude",
    defaultModel: INITIAL_AI_SETS["claude-code"].model,
    presets: [
      { id: "claude-haiku-5-5", note: "最新・高速" },
      { id: "claude-haiku-4-5-20251001", note: "高速" },
      { id: "claude-sonnet-5-5", note: "最新・標準" },
      { id: "claude-opus-5-5", note: "最新・高精度" },
      { id: "claude-fable-5-2", note: "最新・最上位" },
      { id: "claude-fable-5-1", note: "前の世代・最上位" },
      { id: "claude-sonnet-5", note: "標準" },
      { id: "claude-opus-5", note: "高精度・高コスト" },
      { id: "claude-fable-5", note: "高精度・高コスト" },
    ],
  },
] as const;

export const DEFAULT_AI_PROVIDER: AiProviderId = "codex";
export const DEFAULT_AI_MODEL = INITIAL_AI_SETS.codex.model;

export function aiProviderDef(id: AiProviderId): AiProviderDef {
  return AI_PROVIDERS.find((p) => p.id === id) ?? AI_PROVIDERS[0];
}

/** Unknown/absent values fall back to the default provider, never throw. */
export function normalizeAiProvider(value: unknown): AiProviderId {
  return AI_PROVIDERS.some((p) => p.id === value) ? (value as AiProviderId) : DEFAULT_AI_PROVIDER;
}

/**
 * Trims and falls back to the provider default when empty. Anything else is
 * passed through verbatim: typing a model the catalog has never heard of is a
 * supported workflow, so this must not "correct" it.
 */
export function normalizeAiModel(value: unknown, provider: AiProviderId): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : aiProviderDef(provider).defaultModel;
}

export type AiModelClassification = "preset" | "custom" | "likely-mismatch";

/**
 * Prefix heuristic only — it flags a model that plainly belongs to the other
 * provider (an easy slip when switching providers) without ever blocking the
 * value. New model families are expected to land as "custom", not as errors.
 */
export function classifyModelForProvider(provider: AiProviderId, model: string): AiModelClassification {
  const trimmed = model.trim();
  if (trimmed.length === 0) return "custom";
  if (aiProviderDef(provider).presets.some((p) => p.id === trimmed)) return "preset";

  const lower = trimmed.toLowerCase();
  const looksAnthropic = lower.startsWith("claude-") || ["haiku", "sonnet", "opus", "fable"].includes(lower);
  const looksOpenAi = lower.startsWith("gpt-") || /^o[134](-|$)/.test(lower);
  if (provider === "codex" && looksAnthropic) return "likely-mismatch";
  if (provider === "claude-code" && looksOpenAi) return "likely-mismatch";
  return "custom";
}

/**
 * Model to select after a provider switch. Only a model that plainly belongs
 * to the old provider is replaced — a hand-typed one is kept, so switching
 * providers never silently discards something the catalog does not know.
 */
export function modelForProviderSwitch(nextProvider: AiProviderId, currentModel: string): string {
  if (classifyModelForProvider(nextProvider, currentModel) === "likely-mismatch") {
    return aiProviderDef(nextProvider).defaultModel;
  }
  return normalizeAiModel(currentModel, nextProvider);
}
