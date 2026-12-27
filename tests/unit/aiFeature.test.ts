import { afterEach, describe, expect, it } from "vitest";
import { formatJudgeError } from "../../src/components/layout/tabSweep";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { aiFeatureSet, aiModelChoices, presendDestination } from "../../src/lib/aiFeature";
import { useAiSettingsStore, type AiFeature } from "../../src/stores/aiSettingsStore";
import fixture from "../fixtures/ai_feature_sets.json";

const FEATURES: AiFeature[] = ["reply_draft", "presend", "session_summary", "tab_naming", "tab_sweep", "tab_rearrange"];
const listed = fixture.codexListed.map((value) => ({ value, label: value }));

/** data.json names to store names, as SocketListener reads them. */
function load(settings: Record<string, unknown>) {
  useAiSettingsStore.getState().hydrateAiSettings({
    aiProvider: settings.ai_provider as never,
    aiModel: settings.ai_model as string,
    aiEnabled: settings.ai_enabled as boolean,
    aiLinkEnabled: settings.ai_link_enabled as boolean | undefined,
    aiModelFamily: settings.ai_model_family as string | undefined,
    aiEffort: settings.ai_effort as string | undefined,
    aiFeatureSets: settings.ai_feature_sets as never,
  });
  useAiSettingsStore.getState().setCodexModels(listed);
}

afterEach(() => useAiSettingsStore.getState().resetAiSettings());

// src-tauri/src/ai/tests.rs resolves the same file for what reaches the command line.
describe("the set shown for a feature", () => {
  for (const { name, settings, expected } of fixture.cases) {
    it(`matches the one the call gets: ${name}`, () => {
      load(settings);
      for (const feature of FEATURES) {
        const set = aiFeatureSet(feature);
        expect(set && { provider: set.provider, model: set.model, effort: set.effort }, feature)
          .toEqual(expected[feature]);
      }
    });
  }
});

describe("model choices", () => {
  it("takes the newest listed Codex model of each family and only its efforts", () => {
    const choices = aiModelChoices("codex", [
      { value: "gpt-6.3-astra", label: "old", efforts: ["low", "high"] },
      { value: "gpt-7-astra", label: "new", efforts: ["low", "medium", "ultra"] },
      { value: "gpt-6.10-sol", label: "sol", efforts: [] },
      { value: "gpt-6.9-sol", label: "older sol" },
    ]);
    expect(choices.map((choice) => [choice.label, choice.version, choice.model])).toEqual([
      ["Luna", "6", "gpt-6-luna"],
      ["Terra", "6.1", "gpt-6.1-terra"],
      ["Sol", "6.10", "gpt-6.10-sol"],
      ["Astra", "7", "gpt-7-astra"],
    ]);
    expect(choices[3].efforts).toEqual(["low", "medium"]);
    expect(choices[2].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("lists the Claude Code families without a version", () => {
    expect(aiModelChoices("claude-code", []).map((choice) => [choice.label, choice.version, choice.model])).toEqual([
      ["Haiku", null, "haiku"], ["Sonnet", null, "sonnet"], ["Opus", null, "opus"], ["Fable", null, "fable"],
    ]);
  });
});

describe("where the check before sending goes", () => {
  it("keeps the saved destination until the settings are migrated", () => {
    load({ ai_provider: "codex", ai_model: "gpt-6.3-astra", ai_enabled: true });
    expect(presendDestination(useAiSettingsStore.getState(), "claude")).toBe("claude");
    load({ ai_provider: "codex", ai_model: "gpt-6.3-astra", ai_enabled: true, ai_link_enabled: true });
    expect(presendDestination(useAiSettingsStore.getState(), "claude")).toBe("codex");
    useAiSettingsStore.getState().setAiFeatureSet("presend", { provider: "claude-code", model: "haiku", effort: "low" });
    expect(presendDestination(useAiSettingsStore.getState(), "codex")).toBe("claude");
  });
});

it("says to pick the model again when a call was refused for it", () => {
  expect(formatJudgeError({ code: "model_unavailable", detail: "x" }, "codex").summary).toBe("モデルを選び直してください");
  expect(dashboardStrings.aiSuggestionFailureReason("model_unavailable")).toBe("モデルを選び直してください");
});
