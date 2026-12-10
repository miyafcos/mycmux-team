import { afterEach, describe, expect, it } from "vitest";
import { buildCrsmHandoffLaunchEnv } from "../../src/components/CommandPalette/CrsmPalette";
import { buildDuplicateSessionPaneOptions, resolveDuplicateSessionSource } from "../../src/lib/duplicateSession";
import { handoffLaunchSpecEnv } from "../../src/lib/handoffLaunchSpec";
import { buildSavepointHandoffLaunchEnv } from "../../src/lib/savepointHandoff";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";

// B3 D4: the three handoff paths used to start a Codex seat without model and effort, so the seat
// started on the user's config default. They now pass the live source seat's model and effort.

function liveBrief(agentKind: string, agentSessionId: string, model?: { name: string; effort?: string }): LiveSessionBrief {
  return {
    ptySessionId: `pty-${agentSessionId}`, agentSessionId, agentKind,
    telemetry: model ? { model } : null,
  } as unknown as LiveSessionBrief;
}
function live(...briefs: LiveSessionBrief[]) {
  useLiveBriefStore.setState({ briefsBySession: Object.fromEntries(briefs.map((brief) => [brief.ptySessionId, brief])) });
}
afterEach(() => useLiveBriefStore.setState({ briefsBySession: {} }));

const spec = { MYCMUX_LAUNCH_MODEL: "gpt-6.2-sol", MYCMUX_LAUNCH_EFFORT: "max" };

describe("handoffLaunchSpecEnv", () => {
  it("passes model and effort for a Codex source and target", () => {
    expect(handoffLaunchSpecEnv("codex", "codex", { model: "gpt-6.2-sol", effort: "max" })).toEqual(spec);
  });
  it("passes only the model when the effort is unknown", () => {
    expect(handoffLaunchSpecEnv("codex", "codex", { model: "gpt-6.2-sol", effort: null }))
      .toEqual({ MYCMUX_LAUNCH_MODEL: "gpt-6.2-sol" });
  });
  it.each([
    ["no spec", "codex", "codex", undefined],
    ["no model", "codex", "codex", { model: null, effort: "max" }],
    ["claude source", "claude", "codex", { model: "claude-opus-4", effort: "max" }],
    ["codex source to claude", "codex", "claude", { model: "gpt-6.2-sol", effort: "max" }],
    ["unsafe model", "codex", "codex", { model: "--dangerous flag", effort: "max" }],
  ] as const)("returns nothing for %s so the seat keeps today's behavior", (_name, source, target, value) => {
    expect(handoffLaunchSpecEnv(source, target, value)).toEqual({});
  });
});

describe("B3 D4: handoff paths start a Codex seat on the source seat's model and effort", () => {
  it("duplicate handoff", () => {
    live(liveBrief("codex", "source-session", { name: "gpt-6.2-sol", effort: "max" }));
    const source = resolveDuplicateSessionSource({
      metadata: { agentKind: "codex", agentSessionId: "source-session" }, paneCwd: "C:\pane", label: "Source task",
    })!;
    expect(buildDuplicateSessionPaneOptions(source, "C:\handoffs\duplicate.md").launchEnv).toEqual({
      MYCMUX_AGENT_KIND: "codex", MYCMUX_HANDOFF: "codex", MYCMUX_HANDOFF_FROM: "codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:\handoffs\duplicate.md", MYCMUX_HANDOFF_FROM_SESSION: "source-session", MYCMUX_HANDOFF_LAUNCH_KIND: "handoff", ...spec,
    });
  });

  it("savepoint handoff", () => {
    live(liveBrief("codex", "source-session", { name: "gpt-6.2-sol", effort: "max" }));
    expect(buildSavepointHandoffLaunchEnv("codex", "source-session", "C:/shared/handoff.md", "codex")).toEqual({
      MYCMUX_AGENT_KIND: "codex", MYCMUX_HANDOFF: "codex", MYCMUX_HANDOFF_FROM: "codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:/shared/handoff.md", MYCMUX_HANDOFF_FROM_SESSION: "source-session", MYCMUX_HANDOFF_LAUNCH_KIND: "handoff", ...spec,
    });
  });

  it("CRSM handoff", () => {
    live(liveBrief("codex", "source-session", { name: "gpt-6.2-sol", effort: "max" }));
    expect(buildCrsmHandoffLaunchEnv({ kind: "codex", id: "source-session" }, "codex", "C:/handoffs/crsm.md")).toEqual({
      MYCMUX_AGENT_KIND: "codex", MYCMUX_HANDOFF: "codex", MYCMUX_HANDOFF_FROM: "codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:/handoffs/crsm.md", MYCMUX_HANDOFF_FROM_SESSION: "source-session", MYCMUX_HANDOFF_LAUNCH_KIND: "handoff", ...spec,
    });
  });

  it("keeps today's env when the source is not live, has no telemetry, or is another kind", () => {
    const plain = {
      MYCMUX_AGENT_KIND: "codex", MYCMUX_HANDOFF: "codex", MYCMUX_HANDOFF_FROM: "codex",
      MYCMUX_HANDOFF_PROMPT_FILE: "C:/handoffs/crsm.md", MYCMUX_HANDOFF_FROM_SESSION: "source-session", MYCMUX_HANDOFF_LAUNCH_KIND: "handoff",
    };
    const crsm = () => buildCrsmHandoffLaunchEnv({ kind: "codex", id: "source-session" }, "codex", "C:/handoffs/crsm.md");
    expect(crsm()).toEqual(plain);
    live(liveBrief("codex", "source-session"));
    expect(crsm()).toEqual(plain);
    live(liveBrief("claude", "source-session", { name: "claude-opus-4", effort: "max" }));
    expect(crsm()).toEqual(plain);
    live(liveBrief("codex", "another-session", { name: "gpt-6.2-sol", effort: "max" }));
    expect(crsm()).toEqual(plain);
  });

  it("a Claude source handed to Codex does not carry the Claude model", () => {
    live(liveBrief("claude", "source-session", { name: "claude-opus-4", effort: "max" }));
    expect(buildCrsmHandoffLaunchEnv({ kind: "claude", id: "source-session" }, "codex", "C:/handoffs/crsm.md"))
      .not.toHaveProperty("MYCMUX_LAUNCH_MODEL");
    expect(buildSavepointHandoffLaunchEnv("codex", "source-session", "C:/shared/handoff.md", "claude"))
      .not.toHaveProperty("MYCMUX_LAUNCH_MODEL");
  });
});
