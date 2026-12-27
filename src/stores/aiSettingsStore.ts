import { create } from "zustand";
import {
  DEFAULT_AI_MODEL,
  DEFAULT_AI_PROVIDER,
  INITIAL_AI_SETS,
  modelForProviderSwitch,
  normalizeAiModel,
  normalizeAiProvider,
  type AiProviderId,
} from "../lib/aiModels";
import type { ModelChoice } from "../lib/agentCatalog";
import type { AiFeatureSet } from "../lib/ipc";

export type AiFeature =
  | "reply_draft"
  | "presend"
  | "session_summary"
  | "tab_naming"
  | "tab_sweep"
  | "tab_rearrange";

// Which CLI the background AI features run on. Persisted in data.json because
// the Rust consumers resolve this setting before launching a provider CLI.

export const DEFAULT_AUTO_PANE_NAMING_ENABLED = true;
export const DEFAULT_AUTO_WORKSPACE_NAMING_ENABLED = true;
export const DEFAULT_REPLY_DRAFT_SUGGESTIONS_ENABLED = false;

export interface DataJsonAiFeatureSettings {
  autoPaneNamingEnabled: boolean | null | undefined;
  autoWorkspaceNamingEnabled?: boolean | null;
  replyDraftSuggestionsEnabled: boolean | null | undefined;
}

export interface EffectiveDataJsonAiFeatureSettings {
  autoPaneNamingEnabled: boolean;
  autoWorkspaceNamingEnabled: boolean;
  replyDraftSuggestionsEnabled: boolean;
  persistedAutoPaneNamingEnabled: boolean | null;
  persistedAutoWorkspaceNamingEnabled: boolean | null;
  persistedReplyDraftSuggestionsEnabled: boolean | null;
  migrationNeeded: boolean;
}

export function resolveDataJsonAiFeatureSettings(
  dataJson: DataJsonAiFeatureSettings,
  legacy: Partial<Pick<
    EffectiveDataJsonAiFeatureSettings,
    "autoPaneNamingEnabled" | "replyDraftSuggestionsEnabled"
  >>,
): EffectiveDataJsonAiFeatureSettings {
  const dataAutoPaneNaming = dataJson.autoPaneNamingEnabled ?? null;
  const dataReplyDraft = dataJson.replyDraftSuggestionsEnabled ?? null;
  const legacyAutoPaneNaming = typeof legacy.autoPaneNamingEnabled === "boolean"
    ? legacy.autoPaneNamingEnabled
    : null;
  const legacyReplyDraft = typeof legacy.replyDraftSuggestionsEnabled === "boolean"
    ? legacy.replyDraftSuggestionsEnabled
    : null;
  const persistedAutoPaneNamingEnabled = dataAutoPaneNaming ?? legacyAutoPaneNaming;
  const persistedReplyDraftSuggestionsEnabled = dataReplyDraft ?? legacyReplyDraft;
  return {
    autoPaneNamingEnabled: persistedAutoPaneNamingEnabled ?? DEFAULT_AUTO_PANE_NAMING_ENABLED,
    autoWorkspaceNamingEnabled: dataJson.autoWorkspaceNamingEnabled ?? DEFAULT_AUTO_WORKSPACE_NAMING_ENABLED,
    persistedAutoWorkspaceNamingEnabled: dataJson.autoWorkspaceNamingEnabled ?? null,
    replyDraftSuggestionsEnabled:
      persistedReplyDraftSuggestionsEnabled ?? DEFAULT_REPLY_DRAFT_SUGGESTIONS_ENABLED,
    persistedAutoPaneNamingEnabled,
    persistedReplyDraftSuggestionsEnabled,
    migrationNeeded:
      (dataAutoPaneNaming === null && legacyAutoPaneNaming !== null)
      || (dataReplyDraft === null && legacyReplyDraft !== null),
  };
}

export interface PersistedAiSettings {
  aiProvider: AiProviderId;
  aiModel: string;
  aiEnabled: boolean;
  /** `null` until this build has saved the AI switch. */
  aiLinkEnabled: boolean | null;
  aiModelFamily: string | null;
  aiEffort: string | null;
  aiFeatureSets: Partial<Record<AiFeature, AiFeatureSet>>;
  ailogAutoSummaryEnabled: boolean | null;
  tabNamingAiEnabled: boolean | null;
  persistedAutoPaneNamingEnabled: boolean | null;
  persistedAutoWorkspaceNamingEnabled: boolean | null;
  persistedReplyDraftSuggestionsEnabled: boolean | null;
}

interface AiSettingsState extends PersistedAiSettings {
  /** Models Codex lists on this computer; read at start, never saved. */
  codexModels: readonly ModelChoice[];
  setCodexModels: (models: readonly ModelChoice[]) => void;
  legacyAiFeatureSettingsMigrationPending: boolean;
  hydrateAiSettings: (
    settings: Partial<PersistedAiSettings> & {
      legacyAiFeatureSettingsMigrationPending?: boolean;
    },
  ) => void;
  setAiProvider: (provider: AiProviderId) => void;
  setAiModel: (model: string) => void;
  setAiEnabled: (enabled: boolean) => void;
  setAiModelFamily: (family: string | null) => void;
  setAiEffort: (effort: string | null) => void;
  /** `null` puts the feature back on the shared set. */
  setAiFeatureSet: (feature: AiFeature, set: AiFeatureSet | null) => void;
  setAilogAutoSummaryEnabled: (enabled: boolean) => void;
  setTabNamingAiEnabled: (enabled: boolean) => void;
  setPersistedAutoPaneNamingEnabled: (enabled: boolean) => void;
  setPersistedAutoWorkspaceNamingEnabled: (enabled: boolean) => void;
  setPersistedReplyDraftSuggestionsEnabled: (enabled: boolean) => void;
  completeLegacyAiFeatureSettingsMigration: () => void;
  resetAiSettings: () => void;
}

const UNSAVED_AI_ITEMS = {
  aiLinkEnabled: null,
  aiModelFamily: null,
  aiEffort: null,
  aiFeatureSets: {},
  ailogAutoSummaryEnabled: null,
  tabNamingAiEnabled: null,
};

export const useAiSettingsStore = create<AiSettingsState>((set) => ({
  aiProvider: DEFAULT_AI_PROVIDER,
  aiModel: DEFAULT_AI_MODEL,
  aiEnabled: true,
  ...UNSAVED_AI_ITEMS,
  persistedAutoPaneNamingEnabled: null,
  persistedAutoWorkspaceNamingEnabled: null,
  persistedReplyDraftSuggestionsEnabled: null,
  legacyAiFeatureSettingsMigrationPending: false,
  codexModels: [],
  setCodexModels: (codexModels) => set({ codexModels }),
  hydrateAiSettings: (settings) => {
    const provider = normalizeAiProvider(settings.aiProvider);
    set({
      aiProvider: provider,
      aiModel: normalizeAiModel(settings.aiModel, provider),
      aiEnabled: settings.aiLinkEnabled ?? settings.aiEnabled ?? true,
      aiLinkEnabled: settings.aiLinkEnabled ?? null,
      aiModelFamily: settings.aiModelFamily ?? null,
      aiEffort: settings.aiEffort ?? null,
      aiFeatureSets: settings.aiFeatureSets ?? {},
      ailogAutoSummaryEnabled: settings.ailogAutoSummaryEnabled ?? null,
      tabNamingAiEnabled: settings.tabNamingAiEnabled ?? null,
      persistedAutoPaneNamingEnabled: settings.persistedAutoPaneNamingEnabled ?? null,
      persistedAutoWorkspaceNamingEnabled: settings.persistedAutoWorkspaceNamingEnabled ?? null,
      persistedReplyDraftSuggestionsEnabled: settings.persistedReplyDraftSuggestionsEnabled ?? null,
      legacyAiFeatureSettingsMigrationPending:
        settings.legacyAiFeatureSettingsMigrationPending ?? false,
    });
  },
  setAiProvider: (provider) => set((state) => {
    const next = normalizeAiProvider(provider);
    const model = modelForProviderSwitch(next, state.aiModel);
    // A family, or a model of the old service, moves to the new service's initial set.
    if (next !== state.aiProvider && (state.aiModelFamily !== null || model !== state.aiModel)) {
      return { aiProvider: next, aiModel: INITIAL_AI_SETS[next].model, aiModelFamily: INITIAL_AI_SETS[next].family };
    }
    return { aiProvider: next, aiModel: model };
  }),
  // A typed name replaces the family; otherwise the family would win over it.
  setAiModel: (model) => set((state) => ({
    aiModel: normalizeAiModel(model, state.aiProvider),
    aiModelFamily: null,
  })),
  setAiEnabled: (aiEnabled) => set({ aiEnabled, aiLinkEnabled: aiEnabled }),
  // Claude Code takes the family as the model name; a Codex name is filled in on save.
  setAiModelFamily: (aiModelFamily) => set((state) => aiModelFamily && state.aiProvider === "claude-code"
    ? { aiModelFamily, aiModel: aiModelFamily }
    : { aiModelFamily }),
  setAiEffort: (aiEffort) => set({ aiEffort }),
  setAiFeatureSet: (feature, featureSet) => set((state) => {
    const aiFeatureSets = { ...state.aiFeatureSets };
    if (featureSet) aiFeatureSets[feature] = featureSet;
    else delete aiFeatureSets[feature];
    return { aiFeatureSets };
  }),
  setAilogAutoSummaryEnabled: (ailogAutoSummaryEnabled) => set({ ailogAutoSummaryEnabled }),
  setTabNamingAiEnabled: (tabNamingAiEnabled) => set({ tabNamingAiEnabled }),
  setPersistedAutoPaneNamingEnabled: (enabled) => set({ persistedAutoPaneNamingEnabled: enabled }),
  setPersistedAutoWorkspaceNamingEnabled: (enabled) => set({ persistedAutoWorkspaceNamingEnabled: enabled }),
  setPersistedReplyDraftSuggestionsEnabled: (enabled) => set({
    persistedReplyDraftSuggestionsEnabled: enabled,
  }),
  completeLegacyAiFeatureSettingsMigration: () => set({
    legacyAiFeatureSettingsMigrationPending: false,
  }),
  resetAiSettings: () => set({
    aiProvider: DEFAULT_AI_PROVIDER,
    aiModel: DEFAULT_AI_MODEL,
    aiEnabled: true,
    ...UNSAVED_AI_ITEMS,
    persistedAutoPaneNamingEnabled: null,
    persistedAutoWorkspaceNamingEnabled: null,
    persistedReplyDraftSuggestionsEnabled: null,
    legacyAiFeatureSettingsMigrationPending: false,
    codexModels: [],
  }),
}));
