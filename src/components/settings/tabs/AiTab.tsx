// The "AI 連携" card of 作業の補助と自動化: the shared service, model and effort,
// and one row per feature that can take its own.
import { useEffect, useState, type ReactNode } from "react";
import { AI_EFFORTS, aiFeatureSetFrom, aiModelChoices, refreshCodexModels, type AiSet } from "../../../lib/aiFeature";
import { AI_PROVIDERS, INITIAL_AI_SETS, modelForProviderSwitch, type AiProviderId } from "../../../lib/aiModels";
import type { ModelChoice } from "../../../lib/agentCatalog";
import { useAiSettingsStore, type AiFeature } from "../../../stores/aiSettingsStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { ClaudeAgentIcon, CodexAgentIcon } from "../../icons/AgentIcons";
import {
  SettingCard, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingSegmented, SettingSwitch,
} from "../SettingControls";
import { featuresStrings as text, notificationSettingsStrings } from "../settingsStrings";
import { dialogButtonStyle } from "../tabStyles";
import { JevSettingsSection } from "./JevSettingsSection";

const FEATURES: readonly AiFeature[] = [
  "reply_draft", "presend", "session_summary", "tab_naming", "tab_sweep", "tab_rearrange",
];
/** The button for a saved model name that none of the families stands for. */
const STORED_MODEL = "stored";

const serviceIcon = (provider: AiProviderId) =>
  provider === "codex" ? <CodexAgentIcon size={13} /> : <ClaudeAgentIcon size={13} />;

/** The families of the set's service, and the one that stands for the set. */
function modelsOf(set: AiSet, codexModels: readonly ModelChoice[]) {
  const choices = aiModelChoices(set.provider, codexModels);
  const choice = choices.find(({ family, model }) => (set.family ? family === set.family : model === set.model));
  const stored = !choice && set.provider === "codex"
    ? codexModels.find(({ value }) => value === set.model)?.efforts : undefined;
  // A listed family can have no overlap with the five buttons.
  const efforts = choice?.efforts ?? (stored?.length ? stored : AI_EFFORTS);
  return { choices, choice, efforts };
}

function SetPicker({ set, inherited, onChoice, onEffort }: {
  set: AiSet;
  /** The row follows the shared set, so nothing here is pressed. */
  inherited?: boolean;
  onChoice: (next: AiSet) => void;
  onEffort: (effort: string) => void;
}) {
  const codexModels = useAiSettingsStore((state) => state.codexModels);
  const { choices, choice, efforts: listed } = modelsOf(set, codexModels);
  const models: { value: string; label: ReactNode }[] = choices.map(({ family, label, version }) => ({
    value: family,
    label: version ? <>{label} <small>{version}</small></> : label,
  }));
  if (!choice) models.push({ value: STORED_MODEL, label: set.model });

  const select = (next: AiSet) => {
    const { choice: picked, efforts } = modelsOf(next, codexModels);
    onChoice({
      ...next,
      model: picked?.model ?? next.model,
      effort: efforts.length && !efforts.includes(next.effort) ? efforts[0] : next.effort,
    });
  };
  const selectService = (provider: AiProviderId) => {
    if (provider === set.provider) return select(set);
    const model = modelForProviderSwitch(provider, set.model);
    if (inherited === undefined && !set.family && model === set.model) {
      // Preserve a custom shared model that can be used with either service.
      select({ ...set, provider });
    } else {
      select({ provider, ...INITIAL_AI_SETS[provider], effort: set.effort });
    }
  };

  return (
    <>
      <SettingSegmented label={text.service} value={inherited ? null : set.provider}
        options={AI_PROVIDERS.map(({ id, label }) => ({ value: id, label: <>{serviceIcon(id)}{label}</> }))}
        onChange={selectService} />
      <SettingSegmented label={text.model} value={inherited ? null : choice?.family ?? STORED_MODEL} options={models}
        onChange={(value) => {
          const picked = choices.find(({ family }) => family === value);
          if (picked) select({ ...set, family: picked.family, model: picked.model });
        }} />
      <SettingSegmented label={text.effort} value={inherited ? null : set.effort}
        options={AI_EFFORTS.map((effort) => ({
          value: effort, label: effort, disabled: !listed.includes(effort),
        }))}
        onChange={onEffort} />
    </>
  );
}

export function AiTab() {
  const ai = useAiSettingsStore();
  const settings = useSettingsStore();
  const [open, setOpen] = useState<AiFeature | null>(null);
  // Codex gains models without an app update.
  useEffect(() => { void refreshCodexModels().catch(() => undefined); }, []);

  // The sets as they would run, so the card stays readable while AI is off.
  const running = { ...ai, aiEnabled: true };
  const shared = aiFeatureSetFrom({ ...running, aiFeatureSets: {} }, "reply_draft")!;

  // `null`: nothing saves a switch for the feature.
  const switches: Record<AiFeature, [boolean, (next: boolean) => void] | null> = {
    reply_draft: [settings.replyDraftSuggestionsEnabled, settings.setReplyDraftSuggestionsEnabled],
    presend: [settings.presendReadingEnabled, settings.setPresendReadingEnabled],
    session_summary: [ai.ailogAutoSummaryEnabled === true, ai.setAilogAutoSummaryEnabled],
    tab_naming: [ai.tabNamingAiEnabled !== false, ai.setTabNamingAiEnabled],
    tab_sweep: null,
    tab_rearrange: null,
  };

  return (
    <SettingCard>
      <SettingRow name={text.ai}>
        <SettingSwitch id="cmux-ai-enabled-checkbox" label={text.ai} checked={ai.aiEnabled} onChange={ai.setAiEnabled} />
      </SettingRow>
      <div className={ai.aiEnabled ? "cmux-set-body" : "cmux-set-body is-off"} inert={!ai.aiEnabled}>
        <div className="cmux-set-spec">
          <SetPicker set={shared} onEffort={ai.setAiEffort}
            onChoice={({ provider, model, family, effort }) => useAiSettingsStore.setState({
              aiProvider: provider, aiModel: model, aiModelFamily: family, aiEffort: effort,
            })} />
        </div>
        <SettingHeading>{text.extra}</SettingHeading>
        {FEATURES.map((feature) => {
          const { name, note, sent } = text.functions[feature];
          const own = ai.aiFeatureSets[feature] !== undefined;
          const set = aiFeatureSetFrom(running, feature)!;
          const toggle = switches[feature];
          const isOpen = open === feature;
          const detailId = `cmux-ai-feature-${feature}`;
          const change = (patch: Partial<AiSet>) => ai.setAiFeatureSet(feature, { ...set, ...patch });
          return (
            <div key={feature} data-ai-feature={feature}>
              <SettingRow name={name} note={note}>
                {feature === "presend" && settings.presendReadingEnabled && !settings.paneComposerEnabled ? (
                  <button type="button" style={dialogButtonStyle} onClick={() => settings.setPaneComposerEnabled(true)}>
                    {text.composerOn}
                  </button>
                ) : null}
                <span className={toggle && !toggle[0] ? "cmux-set-idle" : undefined}>
                  <SettingOpener label={text.pick(name)} open={isOpen} controls={detailId}
                    onToggle={() => setOpen(isOpen ? null : feature)}>
                    {own
                      ? <>{serviceIcon(set.provider)}{modelsOf(set, ai.codexModels).choice?.label ?? set.model} <small>{set.effort}</small></>
                      : text.same}
                  </SettingOpener>
                </span>
                {toggle ? <SettingSwitch label={name} checked={toggle[0]} onChange={toggle[1]} /> : null}
              </SettingRow>
              {isOpen ? (
                <SettingDetail id={detailId}>
                  <div className="cmux-set-spec">
                    <SettingSegmented label={text.same} value={own ? null : "same"}
                      options={[{ value: "same", label: text.same }]}
                      onChange={() => ai.setAiFeatureSet(feature, null)} />
                    <SetPicker set={set} inherited={!own}
                      onChoice={change}
                      onEffort={(effort) => change({ effort })} />
                  </div>
                  <div className="cmux-set-info">{text.sent(sent)}</div>
                  {feature === "presend" && set.provider === "codex"
                    ? <div className="cmux-set-info">{notificationSettingsStrings.presendReadingCodexHint}</div>
                    : null}
                  {feature === "tab_rearrange" ? <JevSettingsSection aiEnabled={ai.aiEnabled} /> : null}
                </SettingDetail>
              ) : null}
            </div>
          );
        })}
      </div>
    </SettingCard>
  );
}
