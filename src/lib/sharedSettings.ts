// The settings every window must agree on. data.json has one writer (the main
// window), so a change is also sent through the app to the other windows and to
// the AI calls, which must follow it even while saving fails.
import { listen } from "@tauri-apps/api/event";
import { shallow } from "zustand/shallow";
import { useAiSettingsStore, type AiFeature } from "../stores/aiSettingsStore";
import { useKeybindingStore, type KeybindingsMap } from "../stores/keybindingStore";
import { usePetSettingsStore } from "../stores/petSettingsStore";
import { useSettingsStore } from "../stores/settingsStore";
import { resolveTheme, useThemeStore } from "../stores/themeStore";
import { refreshCodexModels } from "./aiFeature";
import { INITIAL_AI_SETS, PREVIOUS_DEFAULT_MODELS, type AiProviderId } from "./aiModels";
import { setSharedSettings } from "./ipc";
import { watchPetCatalog } from "./petCatalog";
import type { PresendReadingProvider } from "./presendReading";
import { windowLabel } from "./windowContext";

export const SHARED_SETTINGS_EVENT = "mycmux://shared-settings";

/** data.json name -> name in the AI settings store. */
const AI_ITEMS = {
  ai_provider: "aiProvider",
  ai_model: "aiModel",
  ai_enabled: "aiEnabled",
  ai_link_enabled: "aiLinkEnabled",
  ai_model_family: "aiModelFamily",
  ai_effort: "aiEffort",
  ai_feature_sets: "aiFeatureSets",
  ailog_auto_summary_enabled: "ailogAutoSummaryEnabled",
  tab_naming_ai_enabled: "tabNamingAiEnabled",
  auto_pane_naming_enabled: "persistedAutoPaneNamingEnabled",
  auto_workspace_naming_enabled: "persistedAutoWorkspaceNamingEnabled",
  reply_draft_suggestions_enabled: "persistedReplyDraftSuggestionsEnabled",
} as const;

/** data.json name -> name in the theme store. */
const THEME_ITEMS = {
  theme_id: "themeId",
  font_size: "fontSize",
  line_height: "lineHeight",
  font_family: "fontFamily",
  theme_tweaks: "themeTweaks",
  ui_density: "uiDensity",
  ui_font_scale: "uiFontScale",
  ui_font_source: "uiFontSource",
  chat_font_size: "chatFontSize",
} as const;

/** data.json name -> name in the pet store. The random bag is not a setting. */
const PET_ITEMS = {
  pet_display_mode: "petDisplayMode",
  pet_new_ws_mode: "petNewWorkspaceMode",
  pet_disabled: "petDisabled",
  pet_fixed_id: "petFixedId",
} as const;

type Patch = Record<string, unknown>;
type AiState = ReturnType<typeof useAiSettingsStore.getState>;
type ThemeState = ReturnType<typeof useThemeStore.getState>;
type PetState = ReturnType<typeof usePetSettingsStore.getState>;

/** False until this window has read the saved values: those are not changes. */
let loaded = false;
let applying = false;
let early: Patch = {};
let sending: Promise<void> = Promise.resolve();

const presendService = (state: AiState): string => state.aiFeatureSets.presend?.provider ?? state.aiProvider;
const presendChoice = (provider: string): PresendReadingProvider => provider === "claude-code" ? "claude" : "codex";

function send(patch: Patch): void {
  if (Object.keys(patch).length === 0) return;
  // In order: a later value must not be overtaken by an earlier one.
  sending = sending
    .then(() => setSharedSettings(patch))
    .catch((error) => console.warn("[settings] Failed to share a change:", error));
}

function changed<S>(items: Record<string, keyof S>, state: S, previous: S): Patch {
  const patch: Patch = {};
  for (const [item, key] of Object.entries(items)) {
    // Some setters rebuild an equal list, which is not a change.
    if (state[key] !== previous[key] && JSON.stringify(state[key]) !== JSON.stringify(previous[key])) {
      patch[item] = state[key] ?? null;
    }
  }
  return patch;
}

function received(items: Record<string, string>, patch: Patch): Patch {
  const values: Patch = {};
  for (const [item, key] of Object.entries(items)) if (item in patch) values[key] = patch[item];
  return values;
}

// The values come from another window's stores, so they are already normalized.
function apply(patch: Patch): void {
  const theme = received(THEME_ITEMS, patch) as Partial<ThemeState>;
  const pets = received(PET_ITEMS, patch);
  if (pets.petFixedId === null) pets.petFixedId = undefined;
  applying = true;
  try {
    useAiSettingsStore.setState(received(AI_ITEMS, patch) as Partial<AiState>);
    if (Object.keys(theme).length > 0) {
      // A local trial or drag belongs to the background it started on.
      const current = useThemeStore.getState();
      if (theme.themeTweaks && (current.dragPreview?.background || current.backgroundPreview)
        && !shallow(theme.themeTweaks.background, current.themeTweaks.background)) {
        theme.backgroundPreview = null;
        if (current.dragPreview?.background) theme.dragPreview = null;
      }
      useThemeStore.setState(theme);
      const { themeId, themeTweaks } = useThemeStore.getState();
      useThemeStore.setState({ theme: resolveTheme(themeId, themeTweaks) });
    }
    if ("keybindings" in patch) {
      useKeybindingStore.getState().hydrateOverrides(patch.keybindings as Partial<KeybindingsMap>);
    }
    if (Object.keys(pets).length > 0) usePetSettingsStore.setState(pets as Partial<PetState>);
  } finally {
    applying = false;
  }
}

export function watchSharedSettings(): () => void {
  const stopAi = useAiSettingsStore.subscribe((state, previous) => {
    if (!loaded || applying) return;
    const patch = changed(AI_ITEMS, state, previous);
    if ("ai_feature_sets" in patch) {
      const edits: Patch = {};
      const features = Object.keys({ ...previous.aiFeatureSets, ...state.aiFeatureSets }) as AiFeature[];
      for (const feature of features) {
        const next = state.aiFeatureSets[feature];
        if (JSON.stringify(next) !== JSON.stringify(previous.aiFeatureSets[feature])) {
          // Null removes this override, leaving other windows' edits intact.
          edits[feature] = next ?? null;
        }
      }
      if (Object.keys(edits).length) patch.ai_feature_sets = edits;
      else delete patch.ai_feature_sets;
    }
    send(patch);
    // The check before sending, here and in 0.91.4, reads its own destination.
    if (state.aiLinkEnabled !== null && presendService(state) !== presendService(previous)) {
      useSettingsStore.getState().setPresendReadingProvider(presendChoice(presendService(state)));
    }
  });
  const stopTheme = useThemeStore.subscribe((state, previous) => {
    if (loaded && !applying) send(changed(THEME_ITEMS, state, previous));
  });
  const stopKeys = useKeybindingStore.subscribe((state, previous) => {
    if (!loaded || applying || state.overrides === previous.overrides) return;
    const edits: Record<string, string | null> = {};
    const actions = Object.keys({ ...previous.overrides, ...state.overrides }) as (keyof KeybindingsMap)[];
    for (const action of actions) {
      if (state.overrides[action] !== previous.overrides[action]) {
        // A reset removes the override. The empty string means "do not use".
        edits[action] = state.overrides[action] ?? null;
      }
    }
    if (Object.keys(edits).length) send({ keybindings: edits });
  });
  const stopPets = usePetSettingsStore.subscribe((state, previous) => {
    if (loaded && !applying) send(changed(PET_ITEMS, state, previous));
  });
  const stopCatalog = watchPetCatalog();
  let keyRevision = 0;
  let featureRevision = 0;
  const stopEvent = listen<{ source: string; patch: Patch; keyRevision?: number; featureRevision?: number }>(SHARED_SETTINGS_EVENT, ({ payload }) => {
    const own = payload.source === windowLabel();
    const patch: Patch = own ? {} : { ...payload.patch };
    // Even the sender needs the committed table: it may include an unseen edit.
    if ("keybindings" in payload.patch) {
      if (payload.keyRevision === undefined || payload.keyRevision > keyRevision) {
        keyRevision = payload.keyRevision ?? keyRevision;
        patch.keybindings = payload.patch.keybindings;
      } else {
        delete patch.keybindings;
      }
    }
    if ("ai_feature_sets" in payload.patch) {
      if (payload.featureRevision === undefined || payload.featureRevision > featureRevision) {
        featureRevision = payload.featureRevision ?? featureRevision;
        patch.ai_feature_sets = payload.patch.ai_feature_sets;
      } else {
        delete patch.ai_feature_sets;
      }
    }
    if (!Object.keys(patch).length) return;
    if (loaded) apply(patch);
    else early = { ...early, ...patch };
  });
  return () => {
    stopAi();
    stopTheme();
    stopKeys();
    stopPets();
    stopCatalog();
    void stopEvent.then((stop) => stop());
    loaded = false;
    early = {};
  };
}

export function sharedSettingsLoaded(): void {
  apply(early);
  early = {};
  loaded = true;
  void refreshCodexModels();
}

/** Unreadable settings must not send anything to a guessed service. */
export function blockAiWithoutSettings(): void {
  // A later step of the start failed: the settings are read, and switching AI
  // off here would be shared with every window as the user's own choice.
  if (loaded) return;
  useAiSettingsStore.setState({ aiEnabled: false });
}

/** Runs once, the first time this version reads a data.json. */
export function migrateAiSettings(): void {
  const ai = useAiSettingsStore.getState();
  if (ai.aiLinkEnabled !== null) return;
  // Only a data.json this build just made has a value here.
  const fresh = ai.ailogAutoSummaryEnabled === false;
  const provider: AiProviderId = ai.aiProvider;
  const base = INITIAL_AI_SETS[provider];
  const replace = ai.aiModel === PREVIOUS_DEFAULT_MODELS[provider] || (fresh && ai.aiModel === base.model);

  const screen = useSettingsStore.getState();
  const presend: AiProviderId = screen.presendReadingProvider === "claude" ? "claude-code" : "codex";
  let aiFeatureSets = ai.aiFeatureSets;
  if (presend !== provider) {
    // A new user starts with every feature on the shared set.
    if (fresh && !screen.presendReadingEnabled) screen.setPresendReadingProvider(presendChoice(provider));
    else aiFeatureSets = { ...aiFeatureSets, presend: { provider: presend, ...INITIAL_AI_SETS[presend] } };
  }
  useAiSettingsStore.setState({
    aiLinkEnabled: ai.aiEnabled,
    aiFeatureSets,
    ...(replace ? { aiModel: base.model, aiModelFamily: base.family, aiEffort: base.effort } : {}),
  });
}
