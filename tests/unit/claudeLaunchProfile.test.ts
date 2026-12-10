import { describe, expect, it } from "vitest";
import wireShapes from "../fixtures/claude-launch-wire-shapes.json";
import { claudeProfileSummary, normalizeSavedClaudeLaunches, socketClaudeLaunchEnv } from "../../src/lib/claudeLaunchProfile";

describe("Claude launch profile socket input", () => {
  it("normalizes the order and keeps a model and effort for each selected tool", () => {
    expect(socketClaudeLaunchEnv({
      collab: "grok,agy,codex", subagentModel: "haiku,fable", collabGrokModel: "grok-4.6,grok-4.7", collabGrokEffort: "high", collabCodexModel: "gpt-6.2-astra,gpt-6.2-sol", collabCodexEffort: "max",
      collabAgyModel: "gemini-4-carbon-high,gemini-4-neon-xhigh", collabAgyEffort: "high",
    }, "claude", false)).toEqual({
      MYCMUX_LAUNCH_COLLAB: "codex,agy,grok",
      MYCMUX_LAUNCH_SUBAGENT_MODELS: "fable,haiku",
      MYCMUX_LAUNCH_COLLAB_CODEX_MODELS: "gpt-6.2-sol,gpt-6.2-astra",
      MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT: "max",
      MYCMUX_LAUNCH_COLLAB_GROK_MODELS: "grok-4.7,grok-4.6",
      MYCMUX_LAUNCH_COLLAB_GROK_EFFORT: "high",
      MYCMUX_LAUNCH_COLLAB_AGY_MODELS: "gemini-4-neon-xhigh,gemini-4-carbon-high",
      MYCMUX_LAUNCH_COLLAB_AGY_EFFORT: "high",
    });
  });

  it("carries an explicit empty choice and refuses options when resuming or launching another CLI", () => {
    expect(socketClaudeLaunchEnv({ collab: "none" }, "claude", false)).toEqual({ MYCMUX_LAUNCH_COLLAB: "none" });
    expect(() => socketClaudeLaunchEnv({ collab: "none" }, "claude", true)).toThrow();
    expect(() => socketClaudeLaunchEnv({ collab: "agy" }, "codex", false)).toThrow();
  });

  it.each([
    { collab: "grok", collabGrokModel: "grok-4.7,grok-4.5", collabGrokEffort: "xhigh" },
    { subagentModel: "haiku," }, { collab: "codex,codex" }, { collab: "unknown" }, { subagentModel: "unknown" },
    { collab: "agy", collabAgyModel: "gemini-4-argon-medium" },
    { collab: "agy", collabCodexEffort: "max" }, { collab: "codex", collabCodexModel: "unknown" },
    { collab: "codex", collabCodexModel: "gpt-6-luna", collabCodexEffort: "ultra" },
  ])("rejects a choice outside the available options: %j", (args) => {
    expect(() => socketClaudeLaunchEnv(args, "claude", false)).toThrow();
  });
});

it("reads earlier saved choices and flags malformed records for the editor", () => {
  const entries = normalizeSavedClaudeLaunches([
    { name: "old", profile: { subagent_model: "haiku", collab: { grok: { model: "grok-4.5" } } } },
    { name: "mixed", profile: { subagent_models: ["haiku", "fable"], collab: { grok: { models: ["grok-4.6", "grok-4.7"] } } } },
    { name: "broken", profile: { subagent_models: [false] } },
    { name: "empty", profile: { subagent_model: "", collab: { codex: { model: null } } } },
  ]);
  expect(entries[0].profile).toEqual({ subagent_models: ["haiku"], collab: { grok: { models: ["grok-4.5"] } } });
  expect(claudeProfileSummary(entries[1].profile)).toBe("サブ fable,haiku · grok(Grok 4.7+Grok 4.6)");
  expect(normalizeSavedClaudeLaunches(entries)[2].unavailable).toBe(true);
  expect(entries[3]).toMatchObject({ profile: { collab: { codex: {} } } });
  expect(entries[3].unavailable).toBeUndefined();
});

it.each(wireShapes)("aligns saved legacy and plural wire shapes across readers: %j", ({ profile, accepted, models }) => {
  const [saved] = normalizeSavedClaudeLaunches([{ name: "fixture", profile }]);
  expect(!saved.unavailable).toBe(accepted);
  if (accepted) expect(saved.profile.subagent_models ?? []).toEqual(models);
});
