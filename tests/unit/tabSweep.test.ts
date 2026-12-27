import { describe, expect, it, vi } from "vitest";
import { confirmPtyExit, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import type { PtyMetadataSnapshot } from "../../src/lib/ipc";
import type { Workspace } from "../../src/types";
import {
  applySweep,
  applyVerdictSelection,
  buildJudgePrompt,
  buildSweepRows,
  formatJudgeError,
  formatSweepAiNote,
  formatLastOutputAge,
  formatSweepCompletion,
  hasIdlePrompt,
  hasQueuedInput,
  initialSweepSelection,
  lastMeaningfulTailLine,
  normalizeSuggestedLabel,
  parseJudgeOutput,
  parseJudgeOutputResult,
  retainSweepSelection,
  scanTabs,
  shortenCwdFromStart,
  splitSweepSelection,
  toggleSweepSelection,
  TAB_SWEEP_IDLE_MS,
  type SweepReport,
  type SweepScanSource,
  type SweepTab,
} from "../../src/components/layout/tabSweep";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import * as livebrief from "../../src/lib/livebrief";
import { buildNamePrompt, parseNameAnswer, type NameTask } from "../../src/lib/autoNameAi";
import { namingKey } from "../../src/lib/tabNames";

const NOW = 1_800_000_000_000;
const liveProcess = { process_status: "claude" } as PtyMetadataSnapshot[string];

function workspace(tabs: Workspace["panes"][number]["tabs"], activeTabId = tabs[0]?.id ?? ""): Workspace {
  return {
    id: "workspace-1",
    name: "Workspace",
    gridTemplateId: "1x1",
    status: "running",
    createdAt: NOW,
    panes: [{
      id: "pane-1",
      agentId: "shell-starter",
      sessionId: tabs[0]?.sessionId ?? "",
      tabs,
      activeTabId,
    }],
  };
}

function source(overrides: Partial<SweepScanSource> = {}): SweepScanSource {
  return {
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
    metadata: {},
    processMetadata: {},
    processMetadataAvailable: true,
    lastOutputBySession: {},
    isScreenObserved: () => false,
    readTail: async () => ["❯"],
    now: NOW,
    ...overrides,
  };
}

function tab(id: string, category: SweepTab["category"], unnamed = false): SweepTab {
  return {
    id,
    sessionId: `session-${id}`,
    workspaceId: "workspace-1",
    workspaceName: "Workspace",
    paneId: "pane-1",
    category,
    lockReasons: category === "LOCKED" ? ["active"] : [],
    unnamed,
    tail: ["❯"],
    processStatusReason: category === "DEAD" ? "no_live_pty_session" : null,
    lastOutputAt: NOW - TAB_SWEEP_IDLE_MS - 1,
  };
}

function report(tabs: SweepTab[]): SweepReport {
  return {
    scannedAt: NOW,
    tabs,
    dead: tabs.filter((item) => item.category === "DEAD"),
    locked: tabs.filter((item) => item.category === "LOCKED"),
    candidates: tabs.filter((item) => item.category === "CANDIDATE"),
    unnamed: tabs.filter((item) => item.category !== "DEAD" && item.unnamed),
  };
}

describe("scanTabs", () => {
  it("classifies DEAD, all LOCKED reasons, and a quiet CANDIDATE", async () => {
    publishCodexRestoreNoticeEpoch("s-dead", 601);
    confirmPtyExit("s-dead", 601);
    const tabs = [
      { id: "dead", sessionId: "s-dead", agentId: "shell-starter", type: "terminal" as const },
      { id: "active", sessionId: "s-active", agentId: "shell-starter", type: "terminal" as const },
      { id: "recent", sessionId: "s-recent", agentId: "shell-starter", type: "terminal" as const },
      { id: "queued", sessionId: "s-queued", agentId: "shell-starter", type: "terminal" as const },
      { id: "working", sessionId: "s-working", agentId: "shell-starter", type: "terminal" as const },
      { id: "candidate", sessionId: "s-candidate", agentId: "shell-starter", type: "terminal" as const, label: "候補" },
    ];
    const tails: Record<string, string[]> = {
      "s-active": ["❯"],
      "s-recent": ["❯"],
      "s-queued": ["❯ 次の指示"],
      "s-working": ["作業中"],
      "s-candidate": ["❯"],
    };
    const result = await scanTabs(source({
      workspaces: [workspace(tabs, "active")],
      activeWorkspaceId: "workspace-1",
      metadata: { "s-working": { agentStatus: "working" } },
      processMetadata: {
        "s-active": liveProcess,
        "s-recent": liveProcess,
        "s-queued": liveProcess,
        "s-working": liveProcess,
        "s-candidate": liveProcess,
      },
      lastOutputBySession: {
        "s-recent": NOW - TAB_SWEEP_IDLE_MS,
        "s-candidate": NOW - TAB_SWEEP_IDLE_MS - 1,
      },
      isScreenObserved: (sessionId) => sessionId === "s-working",
      readTail: async (sessionId) => tails[sessionId] ?? [],
    }));

    expect(result.dead.map((item) => item.id)).toEqual(["dead"]);
    expect(result.tabs.find((item) => item.id === "active")?.lockReasons).toContain("active");
    expect(result.tabs.find((item) => item.id === "recent")?.lockReasons).toContain("recent_output");
    expect(result.tabs.find((item) => item.id === "queued")?.lockReasons).toContain("queued_input");
    expect(result.tabs.find((item) => item.id === "working")?.lockReasons).toContain("working");
    expect(result.candidates.map((item) => item.id)).toEqual(["candidate"]);
    expect(result.unnamed.map((item) => item.id)).not.toContain("dead");
  });

  it("keeps a clipped Codex draft out of the sweep even before the PTY sees the edit", async () => {
    const sessionId = "s-narrow";
    const rule = "─".repeat(18);
    const scan = () => scanTabs(source({
      workspaces: [workspace([{ id: "narrow", sessionId, agentId: "codex", type: "terminal" }])],
      processMetadata: { [sessionId]: { ...liveProcess, process_status: "idle", agent_kind: "codex" } },
      readTail: async () => [rule, "› Ask a follow-up", rule],
    }));
    const prepare = vi.spyOn(livebrief, "preparePaneMessage").mockResolvedValue({
      guard: { sessionId, inputRevision: 7, lastEnterRevision: 7 } as livebrief.MessageSendGuard, reason: null,
    });
    try {
      observeSessionInput(sessionId, "Ask a follow-up");
      expect((await scan()).locked[0]?.lockReasons).toContain("queued_input");
      forgetSessionDraft(sessionId);
      expect((await scan()).candidates[0]?.sessionId).toBe(sessionId);
      prepare.mockResolvedValue({ guard: null, reason: "observation_unavailable" });
      expect((await scan()).candidates).toHaveLength(0);
    } finally {
      forgetSessionDraft(sessionId);
      prepare.mockRestore();
    }
  });

  it("locks tabs with an unavailable process snapshot or a stale exit from a previous PTY", async () => {
    publishCodexRestoreNoticeEpoch("s-lost", 602);
    confirmPtyExit("s-lost", 602);
    publishCodexRestoreNoticeEpoch("s-new-owner", 604);
    confirmPtyExit("s-new-owner", 603);
    const tabs = [workspace([
      { id: "lost", sessionId: "s-lost", agentId: "shell-starter", type: "terminal" },
      { id: "new-owner", sessionId: "s-new-owner", agentId: "codex", type: "terminal" },
    ])];
    const unavailable = await scanTabs(source({ workspaces: tabs, processMetadataAvailable: false }));
    expect(unavailable.dead).toEqual([]);
    expect(unavailable.locked.map(tab => tab.processStatusReason)).toEqual(["snapshot_unavailable", "snapshot_unavailable"]);

    const recovered = await scanTabs(source({ workspaces: tabs }));
    expect(recovered.dead.map(tab => tab.id)).toEqual(["lost"]);
    expect(recovered.locked.map(tab => tab.id)).toEqual(["new-owner"]);
  });

  it("keeps no_foreground_process live and requires an idle prompt", async () => {
    const tabs = [
      { id: "live-idle", sessionId: "s-live-idle", agentId: "shell-starter", type: "terminal" as const },
      { id: "server", sessionId: "s-server", agentId: "shell-starter", type: "terminal" as const },
    ];
    const result = await scanTabs(source({
      workspaces: [workspace(tabs)],
      processMetadata: {
        "s-live-idle": {} as PtyMetadataSnapshot[string],
        "s-server": liveProcess,
      },
      readTail: async (sessionId) => sessionId === "s-live-idle" ? ["❯"] : ["server listening"],
    }));
    expect(result.tabs.find((item) => item.id === "live-idle")?.processStatusReason).toBe("no_foreground_process");
    expect(result.candidates.map((item) => item.id)).toContain("live-idle");
    expect(result.tabs.find((item) => item.id === "server")?.lockReasons).toContain("not_at_prompt");
  });

  it("keeps a waiting terminal without calling its cached screen visible", async () => {
    const tabs = [
      { id: "observed", sessionId: "s-observed", agentId: "shell-starter", type: "terminal" as const },
      { id: "stale-working", sessionId: "s-stale", agentId: "shell-starter", type: "terminal" as const },
    ];
    const result = await scanTabs(source({
      workspaces: [workspace(tabs)],
      metadata: {
        "s-observed": { agentStatus: "waiting" },
        "s-stale": { agentStatus: "working" },
      },
      processMetadata: { "s-observed": liveProcess, "s-stale": liveProcess },
      isScreenObserved: (sessionId) => sessionId === "s-observed",
    }));
    expect(result.tabs.find((item) => item.id === "observed")?.lockReasons).toEqual(["attention"]);
    expect(result.candidates.map((item) => item.id)).toContain("stale-working");
  });
});

describe("queued input detection", () => {
  it.each([
    [["❯"], false],
    [["❯ テキスト"], true],
    [["❯", "────────────────────────", "? for shortcuts"], false],
    [["❯", "⏵⏵ bypass permissions on (shift+tab to cycle mode)"], false],
    [["❯", "CC 2.1.220 │ sid abc"], false],
    [["❯", "Opus 4.1 │ CTX 52% │ $1.25 │ cache │ API ok"], false],
    [["古い出力", "❯", "次の指示"], true],
  ] as const)("detects %j as %s", (tail, expected) => {
    expect(hasQueuedInput(tail)).toBe(expected);
  });

  it("requires a real empty prompt before a tab can become a candidate", () => {
    expect(hasIdlePrompt(["server listening"])).toBe(false);
    expect(hasIdlePrompt(["❯"])).toBe(true);
    expect(hasIdlePrompt(["❯ queued"])).toBe(false);
  });

  it.each([
    ["PS C:\\Users\\example>", true],
    ["C:\\work\\project>", true],
    ["$", true],
    ["#", true],
    ["user@host:~/work$", true],
    ["PS C:\\Users\\example> Get-ChildItem", false],
    ["C:\\work> dir", false],
    ["$ npm test", false],
    ["# apt update", false],
    ["price is $", false],
    ["server listening", false],
  ])("recognizes conservative shell prompt %j as idle=%s", (line, expected) => {
    expect(hasIdlePrompt([line])).toBe(expected);
  });

  it("treats text after a shell prompt as queued input", () => {
    expect(hasQueuedInput(["PS C:\\work> npm test"])).toBe(true);
    expect(hasQueuedInput(["C:\\work> dir"])).toBe(true);
    expect(hasQueuedInput(["$ git status"])).toBe(true);
  });
});

describe("judge prompt and output", () => {
  it("builds the requested JSON-only prompt with eight tail lines", () => {
    const candidate = { ...tab("candidate", "CANDIDATE", true), tail: Array.from({ length: 12 }, (_, index) => `line-${index}`) };
    const prompt = buildJudgePrompt([candidate], [candidate]);
    expect(prompt).toContain("JSON 配列のみ");
    expect(prompt).toContain('"id":"candidate"');
    expect(prompt).not.toContain("line-0");
    expect(prompt).toContain("line-11");
    // Names come from the naming AI and its rules, not from the judge.
    expect(prompt).not.toContain('"label":"..."');
  });

  it("ignores a judge label even when the verdict is valid", () => {
    const result = parseJudgeOutput(
      '[{"id":"a","verdict":"done_waiting","label":"123456789012345"}]',
      ["a"],
    );
    expect(result).toEqual([{ id: "a", verdict: "done_waiting" }]);
  });

  it("fails safe for garbage, invalid verdicts, and unknown ids", () => {
    expect(parseJudgeOutput("not-json", ["a"])).toEqual([{ id: "a", verdict: "unknown" }]);
    expect(parseJudgeOutput(
      '[{"id":"a","verdict":"close"},{"id":"alien","verdict":"done_waiting"}]',
      ["a"],
    )).toEqual([{ id: "a", verdict: "unknown" }]);
  });

  it("reports malformed or incomplete judge output as invalid for the UI", () => {
    expect(parseJudgeOutputResult("not-json", ["a"]).valid).toBe(false);
    expect(parseJudgeOutputResult('[{"id":"a","verdict":"done_waiting"}]', ["a"]).valid).toBe(true);
    expect(parseJudgeOutputResult('[{"id":"a","verdict":"done_waiting"}]', ["a", "b"]).valid).toBe(false);
    expect(parseJudgeOutputResult('[{"id":"a","verdict":"close"}]', ["a"]).valid).toBe(false);
  });
});

describe("naming prompt and output", () => {
  const task: NameTask = {
    id: "local-conversation", first: "国語の動画の字幕を直して", recent: [], now: "", spec: "",
    title: "", label: "", folder: "国語", project: "ひかりスタ",
  };

  it("describes the request and its project without terminal screens or conversation ids", () => {
    const prompt = buildNamePrompt([task], ["ひかりスタ"], ["算数の校正"]);
    expect(prompt).toContain('"id":"1"');
    expect(prompt).toContain(task.first);
    expect(prompt).toContain('"project":"ひかりスタ"');
    expect(prompt).toContain("算数の校正");
    expect(prompt).not.toContain(task.id);
    expect(prompt).not.toContain('"tail"');
  });

  it("maps the naming answer to the requested tab and ignores other ids", () => {
    const answers = parseNameAnswer(
      '{"tasks":[{"id":"1","name":"動画の字幕直し","project":"ひかりスタ"},{"id":"2","name":"別の会話"}]}', [task],
    );
    expect([...answers!.keys()]).toEqual([task.id]);
    expect(answers!.get(task.id)).toMatchObject({ name: "動画の字幕直し", project: "ひかりスタ" });
  });

  it("rejects judgment rows and incomplete naming JSON as names", () => {
    expect(parseNameAnswer('[{"id":"1","label":"動画の字幕直し"}]', [task])).toBeNull();
    expect(parseNameAnswer('{"tasks":[{"id":"1","name":"字幕直し"}', [task])).toBeNull();
  });

  it("normalizes naming labels to twenty code points without unsafe symbols", () => {
    expect(normalizeSuggestedLabel("12345678901234567890123", 20)).toBe("12345678901234567890");
    expect(normalizeSuggestedLabel("+＋'`\"<>安全", 20)).toBe("安全");
    expect(normalizeSuggestedLabel("+＋'`\"<>", 20)).toBeUndefined();
  });
});

describe("tab sweep UI helpers", () => {
  it("formats elapsed output age against the scan snapshot", () => {
    expect(formatLastOutputAge(NOW - 9_000, NOW)).toBe("最終出力から9秒");
    expect(formatLastOutputAge(NOW - 5 * 60_000, NOW)).toBe("最終出力から5分");
    expect(formatLastOutputAge(NOW - 2 * 60 * 60_000, NOW)).toBe("最終出力から2時間");
    expect(formatLastOutputAge(null, NOW)).toBe("最後の出力時刻は不明");
  });

  it("keeps the meaningful last line and the end of a long cwd", () => {
    expect(lastMeaningfulTailLine(["build complete", "❯"])).toBe("build complete");
    expect(lastMeaningfulTailLine(["❯"])).toBe("表示する出力なし");
    const shortened = shortenCwdFromStart("C:\\Users\\example\\very\\long\\project\\directory", 20);
    expect(shortened.startsWith("…")).toBe(true);
    expect(shortened.endsWith("project\\directory")).toBe(true);
  });

  it("includes skipped and failed counts in the completion summary", () => {
    expect(formatSweepCompletion("2件閉じました", {
      closed: 2,
      renamed: 0,
      skipped: ["a"],
      errors: ["b: failed"],
    })).toBe("2件閉じました（1件は状態が変わったため見送りました、1件は処理できませんでした）");
  });

  it("maps judge errors to Japanese while retaining raw detail", () => {
    expect(formatJudgeError({ code: "timeout", detail: "timed out raw" }, "codex")).toEqual({
      summary: "判定が時間切れになりました。もう一度実行してください。",
      raw: "timed out raw",
    });
    expect(formatJudgeError({ code: "cli_not_found", detail: "not found raw" }, "codex").summary).toContain("見つかりません");
    expect(formatJudgeError({ code: "cli_failed", detail: "stderr raw" }, "codex").summary).toContain("エラー終了");
  });

  it("names the configured CLI when it is missing, not a fixed one", () => {
    expect(formatJudgeError({ code: "cli_not_found", detail: "x" }, "codex").summary).toContain("Codex (codex)");
    expect(formatJudgeError({ code: "cli_not_found", detail: "x" }, "claude-code").summary)
      .toContain("Claude Code (claude)");
  });

  it("explains the ai_disabled rejection the backend returns", () => {
    expect(formatJudgeError({ code: "ai_disabled", detail: "ai features are disabled in settings" }, "codex").summary)
      .toContain("「AI 連携」がオフです");
  });

});

describe("tab sweep AI footer note", () => {
  it("names the configured provider and model instead of a hardcoded one", () => {
    const judge = formatSweepAiNote("judge", "codex", "gpt-5.6-terra", true);
    expect(judge).toContain("Codex (gpt-5.6-terra)");
    expect(judge).toContain("8行");
    expect(judge).not.toContain("haiku");

    const naming = formatSweepAiNote("naming", "claude-code", "claude-opus-5", true);
    expect(naming).toContain("Claude Code (claude-opus-5)");
    expect(naming).toContain("頼んだ文");
    expect(naming).not.toContain("画面の最後");
  });

  it("explains why nothing will run when the AI setting is off", () => {
    expect(formatSweepAiNote("judge", "codex", "gpt-5.6-luna", false)).toContain("「AI 連携」がオフです");
  });
});

describe("sweep row list and checkbox state", () => {
  function aged(id: string, category: SweepTab["category"], lastOutputAt: number | null): SweepTab {
    return { ...tab(id, category), lastOutputAt };
  }

  it("orders DEAD, then CANDIDATE oldest-output-first, then LOCKED", () => {
    const rows = buildSweepRows(report([
      aged("locked", "LOCKED", NOW - 1_000),
      aged("recent-candidate", "CANDIDATE", NOW - 60_000),
      aged("dead", "DEAD", NOW),
      aged("old-candidate", "CANDIDATE", NOW - 86_400_000),
      aged("unknown-candidate", "CANDIDATE", null),
    ]));
    expect(rows.map((row) => row.tab.id)).toEqual([
      "dead",
      "unknown-candidate",
      "old-candidate",
      "recent-candidate",
      "locked",
    ]);
    expect(rows.map((row) => row.selectable)).toEqual([true, true, true, true, false]);
    expect(buildSweepRows(null)).toEqual([]);
  });

  it("checks DEAD by default, leaves CANDIDATE clear, and never selects LOCKED", () => {
    const rows = buildSweepRows(report([
      tab("dead", "DEAD"),
      tab("candidate", "CANDIDATE"),
      tab("locked", "LOCKED"),
    ]));
    const selection = initialSweepSelection(rows);
    expect([...selection]).toEqual(["dead"]);
    // A LOCKED id cannot survive even if something tries to force it in.
    expect([...retainSweepSelection(new Set(["dead", "locked", "gone"]), rows)]).toEqual(["dead"]);
  });

  it("lets the judge propose ticks without clearing or gating the user's own", () => {
    const rows = buildSweepRows(report([
      tab("dead", "DEAD"),
      tab("done", "CANDIDATE"),
      tab("busy", "CANDIDATE"),
      tab("manual", "CANDIDATE"),
    ]));
    const selection = applyVerdictSelection(
      new Set(["dead", "manual"]),
      rows,
      [
        { id: "done", verdict: "done_waiting" },
        { id: "busy", verdict: "working" },
        { id: "manual", verdict: "working" },
      ],
    );
    expect([...selection].sort()).toEqual(["dead", "done", "manual"]);
    expect(selection.has("busy")).toBe(false);
  });

  it("toggles single rows and splits the selection into the two close channels", () => {
    const rows = buildSweepRows(report([
      tab("dead", "DEAD"),
      tab("candidate", "CANDIDATE"),
      tab("locked", "LOCKED"),
    ]));
    let selection: ReadonlySet<string> = initialSweepSelection(rows);
    selection = toggleSweepSelection(selection, "candidate", true);
    selection = toggleSweepSelection(selection, "locked", true);
    expect(splitSweepSelection(selection, rows)).toEqual({
      deadIds: ["dead"],
      candidateIds: ["candidate"],
    });
    selection = toggleSweepSelection(selection, "dead", false);
    expect(splitSweepSelection(selection, rows)).toEqual({
      deadIds: [],
      candidateIds: ["candidate"],
    });
  });
});

describe("applySweep safety invariants", () => {
  it("S1 skips a candidate that became LOCKED before apply", async () => {
    const command = vi.fn(async () => ({}));
    const reports = [report([tab("a", "LOCKED")])];
    const scan = vi.fn(async () => reports[0]);
    await applySweep(
      { closeCandidateTabIds: ["a"], verdicts: [{ id: "a", verdict: "done_waiting" }] },
      { scan, command },
    );
    expect(command).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledWith("a");
  });

  it("S1 skips when the target changes between the two immediate safety scans", async () => {
    const command = vi.fn(async () => ({}));
    const states = [report([tab("a", "CANDIDATE")]), report([tab("a", "LOCKED")])];
    const scan = vi.fn(async () => states.shift() ?? report([]));
    const result = await applySweep(
      { closeCandidateTabIds: ["a"], verdicts: [{ id: "a", verdict: "done_waiting" }] },
      { scan, command },
    );
    expect(result.closed).toBe(0);
    expect(command).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("S2 closes only explicit done_waiting candidate ids", async () => {
    const command = vi.fn(async () => ({}));
    const current = report([tab("done", "CANDIDATE"), tab("unknown", "CANDIDATE")]);
    const result = await applySweep(
      {
        closeCandidateTabIds: ["done", "unknown"],
        verdicts: [
          { id: "done", verdict: "done_waiting" },
          { id: "unknown", verdict: "unknown" },
        ],
      },
      { scan: async () => current, command },
    );
    expect(result.closed).toBe(1);
    expect(command).toHaveBeenCalledWith("pane.close_tab", { sessionId: "session-done" });
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("B-9 manually closes a stable candidate without weakening the AI path", async () => {
    const command = vi.fn(async () => ({}));
    const current = report([tab("manual", "CANDIDATE")]);
    const result = await applySweep(
      { manualCloseCandidateTabIds: ["manual"] },
      { scan: async () => current, command },
    );
    expect(result.closed).toBe(1);
    expect(command).toHaveBeenCalledWith("pane.close_tab", { sessionId: "session-manual" });
  });

  it("B-9 keeps a manually selected tab when the second safety scan becomes locked", async () => {
    const command = vi.fn(async () => ({}));
    const states = [report([tab("manual", "CANDIDATE")]), report([tab("manual", "LOCKED")])];
    const result = await applySweep(
      { manualCloseCandidateTabIds: ["manual"] },
      { scan: async () => states.shift() ?? report([]), command },
    );
    expect(result.closed).toBe(0);
    expect(result.skipped).toEqual(["manual"]);
    expect(command).not.toHaveBeenCalled();
  });

  it("S4 closes DEAD tabs without any judge verdict", async () => {
    const command = vi.fn(async () => ({}));
    const result = await applySweep(
      { closeDeadTabIds: ["dead"] },
      { scan: async () => report([tab("dead", "DEAD")]), command },
    );
    expect(result.closed).toBe(1);
    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith("pane.close_tab", { sessionId: "session-dead" });
  });

  it("S5 renames only tabs that are still unnamed", async () => {
    const command = vi.fn(async () => ({}));
    const named = { ...tab("named", "CANDIDATE"), unnamed: false, label: "既存" };
    const unnamed = tab("unnamed", "CANDIDATE", true);
    const current = report([named, unnamed]);
    const result = await applySweep(
      { renames: [{ id: "named", label: "上書き" }, { id: "unnamed", label: "新しい名前" }] },
      { scan: async () => current, command },
    );
    expect(result.renamed).toBe(1);
    expect(command).toHaveBeenCalledWith("pane.rename_tab", {
      sessionId: "session-unnamed",
      label: "新しい名前",
    });
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("keeps a suggested name whole, with its project", async () => {
    const command = vi.fn(async () => ({}));
    const label = "国語の動画の字幕直し · ひかりスタ";
    const target = { key: "conversation", sessionId: "session-unnamed", ownerWindow: "main" };
    await applySweep(
      { renames: [{ id: "unnamed", label, whole: true, target }] },
      { scan: async () => report([{ ...tab("unnamed", "CANDIDATE", true), nameKey: target.key, ownerWindow: "main" }]), command },
    );
    expect(command).toHaveBeenCalledWith("pane.rename_tab", {
      sessionId: target.sessionId, label, onlyIfUnnamed: true, tabId: "unnamed", nameKey: target.key, ownerWindow: "main",
    });
  });

  it.each([true, false])("matches the naming key when the live conversation is trusted: %s", async trusted => {
    const report = await scanTabs(source({
      workspaces: [workspace([{
        id: "bare", sessionId: "pty", agentId: "claude", agentKind: "claude",
        agentAccountId: "a", agentSessionId: "saved",
      }])],
      processMetadata: { pty: {
        ...liveProcess, session_id: "pty", cwd: "", agent_active: true, live_agent_kind: "claude",
        agent_session_id: "live", agent_session_trusted: trusted,
      } },
    }));
    expect(report.tabs[0].nameKey).toBe(namingKey({
      kind: "claude", tabId: "bare", accountId: "a", agentSessionId: trusted ? "live" : "saved",
    }));
  });

  it.each(["conversation", "account", "window", "session"])("discards a suggestion after a change of %s", async (change) => {
    const command = vi.fn();
    const target = {
      key: namingKey({ kind: "codex", tabId: "bare", accountId: "a", agentSessionId: "one" }),
      sessionId: "pty", ownerWindow: "main",
    };
    const current = await scanTabs(source({
      workspaces: [workspace([{
        id: "bare", sessionId: change === "session" ? "new" : "pty", agentId: "codex", agentKind: "codex",
        agentAccountId: change === "account" ? "b" : "a", agentSessionId: change === "conversation" ? "two" : "one",
      }])],
      processMetadata: { pty: liveProcess, new: liveProcess },
    }));
    if (change === "window") current.tabs[0].ownerWindow = "other";
    expect(current.tabs[0].unnamed).toBe(true);
    const result = await applySweep(
      { renames: [{ id: "bare", label: "字幕の修正", whole: true, target }] },
      { scan: async () => current, command },
    );
    expect(result).toMatchObject({ renamed: 0, skipped: ["bare"] });
    expect(command).not.toHaveBeenCalled();
  });

  it("renames an existing label only with explicit overwrite", async () => {
    const command = vi.fn(async () => ({}));
    const named = { ...tab("named", "CANDIDATE"), unnamed: false, label: "既存" };
    const result = await applySweep(
      { renames: [{ id: "named", label: "更新名", overwrite: true }] },
      { scan: async () => report([named]), command },
    );
    expect(result.renamed).toBe(1);
    expect(command).toHaveBeenCalledWith("pane.rename_tab", {
      sessionId: "session-named",
      label: "更新名",
    });
  });

  it("keeps named tabs unchanged when overwrite is omitted", async () => {
    const command = vi.fn(async () => ({}));
    const named = { ...tab("named", "CANDIDATE"), unnamed: false, label: "既存" };
    const result = await applySweep(
      { renames: [{ id: "named", label: "更新名" }] },
      { scan: async () => report([named]), command },
    );
    expect(result.renamed).toBe(0);
    expect(result.skipped).toEqual(["named"]);
    expect(command).not.toHaveBeenCalled();
  });

  it("never renames a DEAD tab even with overwrite", async () => {
    const command = vi.fn(async () => ({}));
    const dead = { ...tab("dead", "DEAD"), label: "既存", unnamed: false };
    const result = await applySweep(
      { renames: [{ id: "dead", label: "更新名", overwrite: true }] },
      { scan: async () => report([dead]), command },
    );
    expect(result.renamed).toBe(0);
    expect(result.skipped).toEqual(["dead"]);
    expect(command).not.toHaveBeenCalled();
  });
});

describe("tab sweep row names", () => {
  it("names a resting Codex tab by its own service, as its heading does", async () => {
    const result = await scanTabs(source({ workspaces: [workspace([
      { id: "resting", sessionId: "s-resting", agentId: "shell-starter", agentKind: "codex", type: "terminal", cwd: "C:/work/mycmux" },
    ])] }));
    expect(getTabDisplayLabel(result.tabs[0])).toBe("Codex · mycmux");
  });
});
