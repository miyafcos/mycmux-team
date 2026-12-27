// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  createNameRunner, MEMORY_WAIT, suggestTabNames, type NameRunnerDeps, type NamingTab,
} from "../../src/lib/autoNameAiRunner";
import type { StoredTabName, TabNameRequest } from "../../src/lib/ipc";
import { applyTabNames, namingKey } from "../../src/lib/tabNames";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { NamePress } from "../../src/lib/tabNameStore";

interface Asked { id: string; now: string; first: string; recent: string[]; project: string; avoid?: string; redo?: string }
type Answer = (task: Asked, call: number) => Partial<{ name: string; project: string; attribute: string; changed: boolean }>;

const VIDEO = "国語の動画を見直して、字幕の間違いを直してください";

const tab = (id: string, conversation: string | undefined, over: Partial<NamingTab> = {}): NamingTab => ({
  tabId: id, sessionId: `pty-${id}`, workspaceId: "w1", kind: "claude", agentSessionId: conversation,
  cwd: "C:/work/movie", label: "", live: true, ownerWindow: "main", ...over,
});

const keyOf = (id: string, kind = "claude", accountId?: string) =>
  namingKey({ tabId: "unused", agentSessionId: id, kind, accountId });

const kept = (over: Partial<StoredTabName>): StoredTabName => ({
  name: "", number: 0, project: "", attribute: "", previous: "", namedAt: 0, askedAt: 0, textAt: 0, count: 0, countedTo: 0, ...over,
});

function world(start: NamingTab[] = []) {
  const state = {
    clock: 1_000_000_000, on: true, free: 8_000 as number | null, tabs: start,
    texts: new Map<string, string[]>(), used: new Map<string, number>(), names: {} as Record<string, StoredTabName>,
    registered: new Map<string, string>(), calls: [] as Asked[][], callAt: [] as number[], reads: 0,
    presses: [] as Array<[string, NamePress | null]>,
    fail: [] as string[],
    sent: new Map<string, number>(), labels: [] as string[], prompts: [] as string[],
    beforeRead: undefined as ((requests: TabNameRequest[]) => void) | undefined,
    beforeSave: undefined as (() => void) | undefined,
    mask: (value: string) => value, withheld: false,
    answer: (() => ({ name: "国語の動画直し" })) as Answer,
    during: undefined as (() => void) | undefined,
  };
  const deps: NameRunnerDeps = {
    now: () => state.clock,
    on: () => state.on,
    tabs: async () => state.tabs,
    registered: async () => ({ byTab: state.registered, labels: state.labels }),
    names: () => state.names,
    keep: async changes => {
      if (Object.values(changes).some(change => change.name)) state.beforeSave?.();
      for (const [key, change] of Object.entries(changes)) state.names = { ...state.names, [key]: { ...kept({}), ...state.names[key], ...change } };
    },
    materials: async (requests, projects, others, countOnly) => {
      state.reads++;
      if (!countOnly) state.beforeRead?.(requests);
      return {
        projects: projects.map(state.mask), others: others.map(state.mask),
        rows: requests.map(request => {
          const id = request.agentSessionId ?? request.tabId;
          const texts = state.texts.get(request.id) ?? state.texts.get(id) ?? [];
          return {
            id: request.id, first: countOnly ? "" : texts[0] ?? "", recent: countOnly ? [] : texts.slice(1).slice(-3),
            spec: "", title: "", label: state.mask(request.label), commandLabel: state.mask(request.commandLabel ?? ""),
            folder: "movie", now: state.mask(request.now),
            project: state.mask(request.project ?? ""), redo: state.mask(request.redo ?? ""), textAt: state.sent.get(id),
            count: texts.length, countedTo: texts.length * 10, withheld: state.withheld, usedAt: state.used.get(id) ?? 0,
          };
        }),
      };
    },
    ask: async prompt => {
      const tasks = JSON.parse(prompt.split("仕事の一覧 (JSON):\n")[1].split("\n")[0]) as Asked[];
      state.prompts.push(prompt);
      state.calls.push(tasks);
      state.callAt.push(state.clock);
      state.during?.();
      const code = state.fail.shift();
      if (code) throw { code };
      return JSON.stringify({
        tasks: tasks.map(task => ({ id: task.id, project: "", attribute: "編集・制作", changed: true, ...state.answer(task, state.calls.length) })),
      });
    },
    freeMiB: async () => state.free,
    report: (tabId, press) => { state.presses.push([tabId, press]); },
  };
  const runner = createNameRunner(deps);
  const advance = async (seconds: number) => {
    for (let at = 0; at < seconds; at++) {
      state.clock += 1_000;
      await runner.tick();
    }
  };
  const say = (key: string, text: string) => state.texts.set(key, [...(state.texts.get(key) ?? []), text]);
  return { state, deps, runner, advance, say };
}

describe("tab naming runner", () => {
  it("names a conversation within 30 seconds of its first message", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    await runner.tick();
    say("c1", VIDEO);
    const sent = state.clock;
    await advance(15);
    expect(state.calls).toHaveLength(1);
    expect(state.callAt[0] - sent).toBeLessThanOrEqual(10_000);
    expect(state.names[keyOf("c1")]).toMatchObject({ name: "国語の動画直し", attribute: "編集・制作", count: 1, countedTo: 10 });
  });

  it("sends only projects used by open conversations", async () => {
    const { state, runner, say } = world([tab("t", "c"), tab("other", "open"), tab("peer", "known")]);
    state.names[keyOf("closed")] = kept({ project: "終了した案件", name: "以前の動画直し" });
    state.names[keyOf("open")] = kept({ project: "ひかりスタ", name: "字幕の編集" });
    state.registered.set("peer", "北斗学院");
    state.labels = ["北斗学院", "未使用の登録"];
    say("c", VIDEO);
    await runner.press("t");
    expect(state.prompts[0]).toContain("ひかりスタ");
    expect(state.prompts[0]).toContain("北斗学院");
    expect(state.prompts[0]).not.toMatch(/終了した案件|未使用の登録|以前の動画直し/u);
  });

  it("keeps the registered project whatever the AI says", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    state.registered.set("t1", "ひかりスタ");
    state.answer = () => ({ name: "国語の動画直し", project: "北斗学院" });
    await runner.tick();
    say("c1", VIDEO);
    await advance(15);
    expect(state.names[keyOf("c1")].project).toBe("ひかりスタ");
  });

  it("asks again with the reason when an answer breaks the rules", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    state.answer = (_, call) => ({ name: call === 1 ? "引き継ぎ" : "国語の動画直し" });
    await runner.tick();
    say("c1", VIDEO);
    await advance(20);
    expect(state.calls).toHaveLength(2);
    expect(state.calls[1][0].redo).toContain("引き継ぎ");
    expect(state.names[keyOf("c1")].name).toBe("国語の動画直し");
  });

  it("looks again at the third message, ten minutes after the last look at the earliest", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    state.answer = (_, call) => ({ name: call === 1 ? "国語の動画直し" : "請求書の作り直し" });
    await runner.tick();
    say("c1", VIDEO);
    await advance(15);
    say("c1", "請求書を作り直してください");
    await advance(5);
    say("c1", "請求書の宛先も直してください");
    await advance(300);
    expect(state.calls).toHaveLength(1);
    await advance(330);
    expect(state.calls).toHaveLength(2);
    expect(state.calls[1][0].now).toBe("国語の動画直し");
    expect(state.names[keyOf("c1")].name).toBe("請求書の作り直し");
  });

  it("saves the third message and its review together and asks exactly once across restarts", async () => {
    const { state, runner, advance, say, deps } = world([tab("t", "c")]);
    const key = keyOf("c");
    state.during = () => { state.clock += 10_000; };
    state.answer = (_, call) => ({ name: call === 1 ? "国語の動画直し" : "数学の図版作り" });
    await runner.tick();
    say("c", VIDEO);
    await advance(12);
    const due = state.callAt[0] + 600_000;
    say("c", "字幕を直してください");
    await advance(4);
    const save = vi.spyOn(deps, "keep");
    say("c", "次は数学の図版を作ってください");
    state.sent.set("c", state.clock);
    await advance(6);
    const writes = () => save.mock.calls.flatMap(([changes]) => changes[key] ? [changes[key]] : []);
    expect(writes()).toEqual([expect.objectContaining({ count: 3, textAt: state.sent.get("c"), reviewAt: due })]);

    runner.stop();
    const restarted = createNameRunner(deps);
    await restarted.tick();
    state.clock = due - 1;
    await restarted.tick();
    expect(state.calls).toHaveLength(1);
    state.clock = due;
    await restarted.tick();
    expect(state.callAt).toEqual([due - 600_000, due]);
    expect(state.names[key]).toMatchObject({ name: "数学の図版作り", count: 3, reviewAt: 0 });
    expect(writes()).toHaveLength(2);
    const again = createNameRunner(deps);
    await again.tick();
    state.clock += 700_000;
    await again.tick();
    expect(state.calls).toHaveLength(2);
  });

  it("restores a review when the conversation number arrives late and keeps it while blocked", async () => {
    const { state, runner, say, advance } = world([tab("t", undefined)]);
    const key = keyOf("c"), due = state.clock + 8_000;
    for (let i = 0; i < 3; i++) say("c", VIDEO);
    state.names[key] = kept({ name: "国語の動画直し", count: 3, askedAt: due - 600_000, reviewAt: due });
    await runner.tick();
    state.tabs = [tab("t", "c")];
    state.free = 500;
    await advance(8);
    expect(state.calls).toHaveLength(0);
    expect(state.names[key].reviewAt).toBe(due);
    state.free = 4096;
    state.answer = () => ({ name: "国語の動画直し", changed: false });
    await advance(30);
    expect(state.callAt).toEqual([due + 30_000]);
    expect(state.names[key]).toMatchObject({ name: "国語の動画直し", reviewAt: 0 });
  });

  it("orders overdue reviews by recent use even when their conversation numbers arrive together", async () => {
    const { state, runner, say, advance } = world([tab("a", undefined), tab("b", undefined)]);
    await runner.tick();
    for (const id of ["a", "b"]) {
      say(id, id === "a" ? VIDEO : "数学の図版を作ってください");
      state.names[keyOf(id)] = kept({ name: "動画の編集", count: 1, reviewAt: state.clock - 1 });
    }
    state.used.set("b", state.clock);
    state.tabs = [tab("a", "a"), tab("b", "b")];
    state.answer = () => ({ name: "動画の編集", changed: false });
    await advance(3);
    await advance(29);
    expect(state.calls).toHaveLength(0);
    await advance(2);
    expect(state.calls.flat().map(task => task.first)).toEqual(["数学の図版を作ってください", VIDEO]);
  });

  it("does not repeat a submitted review when another window takes over during the reply", async () => {
    const { state, runner, say, advance, deps } = world([tab("t", "c")]);
    say("c", VIDEO);
    const key = keyOf("c"), due = state.clock + 1_000;
    state.names[key] = kept({ name: "動画の編集", count: 1, reviewAt: due });
    state.during = () => runner.stop();
    await runner.tick();
    await advance(1);
    expect(state.names[key]).toMatchObject({ name: "動画の編集", askedAt: due, reviewAt: 0 });
    state.during = undefined;
    const next = createNameRunner(deps);
    await next.tick();
    state.clock += 700_000;
    await next.tick();
    expect(state.callAt).toEqual([due]);
  });

  it("keeps the automatic review across a failed retry of a press and a restart", async () => {
    const { state, runner, say, advance, deps } = world([tab("t", "c")]);
    const key = keyOf("c"), due = state.clock + 600_000;
    say("c", VIDEO);
    state.names[key] = kept({ name: "動画の編集", count: 1, askedAt: state.clock, reviewAt: due });
    state.answer = (_, n) => ({ name: n === 1 ? "引き継ぎ" : "国語の動画直し" });
    state.fail = ["", "cli_failed"];
    await runner.press("t");
    await advance(1);
    expect(state.calls).toHaveLength(2);
    const restarted = createNameRunner(deps);
    await restarted.tick();
    state.clock = due;
    await restarted.tick();
    expect(state.calls).toHaveLength(3);
    expect(state.names[key]).toMatchObject({ name: "国語の動画直し", reviewAt: 0 });
  });

  it("does not restore a spent review when the material could not be used", async () => {
    const { state, runner, say, advance, deps } = world([tab("t", "c")]);
    say("c", VIDEO);
    state.names[keyOf("c")] = kept({ name: "動画の編集", count: 1, reviewAt: state.clock + 1_000 });
    state.withheld = true;
    await runner.tick();
    await advance(2);
    state.withheld = false;
    const restarted = createNameRunner(deps);
    await restarted.tick();
    state.clock += 700_000;
    await restarted.tick();
    expect(state.calls).toHaveLength(0);
    expect(state.names[keyOf("c")]).toMatchObject({ name: "動画の編集", reviewAt: 0 });
  });

  it.each([false, true])("still reviews the project of a tab a person named (restarted: %s)", async restarted => {
    const { state, runner, say, advance, deps } = world([tab("t", "c")]);
    const key = keyOf("c"), due = state.clock + 10_000;
    say("c", VIDEO);
    say("c", "北斗学院の請求書を作り直してください");
    state.names[key] = kept({ name: "動画の編集", project: "ひかりスタ", attribute: "編集・制作", count: 2, reviewAt: due });
    state.answer = () => ({ name: "請求書の作り直し", project: "北斗学院", attribute: "整理・事務" });
    await runner.tick();
    state.tabs = [tab("t", "c", { labelSource: "user", label: "自分の名前" })];
    await advance(5);
    expect(state.names[key]).toMatchObject({ project: "ひかりスタ", reviewAt: due });
    const next = restarted ? createNameRunner(deps) : runner;
    if (restarted) runner.stop();
    await next.tick();
    state.clock = due;
    await next.tick();
    state.clock += 700_000;
    await next.tick();
    expect(state.callAt).toEqual([due]);
    // The person's name stays on the tab, and the stored one is left for when they give it up.
    expect(state.names[key]).toMatchObject({ name: "動画の編集", project: "北斗学院", attribute: "整理・事務", reviewAt: 0 });
  });

  it("clears pending reviews together when switched off, including closed conversations", async () => {
    const { state, runner, say, deps } = world([tab("t", "c")]);
    const keys = [keyOf("c"), keyOf("closed")];
    for (const key of keys) state.names[key] = kept({ name: "国語の動画直し", count: 1, reviewAt: state.clock + 60_000 });
    say("c", VIDEO);
    await runner.tick();
    const save = vi.spyOn(deps, "keep");
    state.on = false;
    await runner.tick();
    await runner.tick();
    expect(save).toHaveBeenCalledTimes(1);
    for (const key of keys) expect(state.names[key]).toMatchObject({ name: "国語の動画直し", count: 1, reviewAt: 0 });
    state.on = true;
    const restarted = createNameRunner(deps);
    await restarted.tick();
    state.clock += 700_000;
    await restarted.tick();
    expect(state.calls).toHaveLength(0);
  });

  it("uses kept names after a restart without asking", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1"), tab("t2", "c2", { live: false })]);
    for (const key of ["c1", "c2"]) {
      say(key, VIDEO);
      state.names[keyOf(key)] = kept({ name: "国語の動画直し", count: 1, countedTo: 10, askedAt: state.clock, textAt: state.clock });
    }
    await runner.tick();
    await advance(120);
    expect(state.calls).toHaveLength(0);
  });

  it("looks again at the first message after a day away", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    say("c1", VIDEO);
    const yesterday = state.clock - 86_400_000;
    state.names[keyOf("c1")] = kept({ name: "国語の動画直し", count: 1, countedTo: 10, askedAt: yesterday, textAt: yesterday });
    await runner.tick();
    say("c1", "請求書を作り直してください");
    await advance(15);
    expect(state.calls).toHaveLength(1);
  });

  it("names dormant and unopened conversations after a start, newest used first", async () => {
    const tabs = Array.from({ length: 45 }, (_, i) => tab(`t${i}`, `c${i}`, { live: i % 2 === 1 }));
    const { state, runner, advance, say } = world(tabs);
    for (let i = 0; i < 45; i++) {
      say(`c${i}`, `${i} 番の国語の動画を見直してください`);
      state.used.set(`c${i}`, i + 1);
    }
    state.answer = task => ({ name: `国語の動画直し${task.first.split(" ")[0]}` });
    await runner.tick();
    await advance(29);
    expect(state.calls).toHaveLength(0);
    await advance(30);
    expect(state.calls[0][0].first).toContain("44 番");
    expect(state.calls.flat().map(task => Number(task.first.split(" ")[0]))).toEqual(Array.from({ length: 45 }, (_, i) => 44 - i));
    expect(state.calls.every(call => call.length <= 8)).toBe(true);
    expect(Object.values(state.names).filter(entry => entry.name)).toHaveLength(45);
  });

  it("keeps the latest use order across settings batches even after an older scan", async () => {
    const tabs = Array.from({ length: 9 }, (_, i) => tab("t" + i, "c" + i));
    const { state, runner, advance, say } = world(tabs);
    tabs.forEach((_, i) => {
      state.names[keyOf("c" + i)] = kept({ name: "前の題", count: 1 });
      say("c" + i, i + " 番の字幕を直してください");
    });
    await runner.tick();
    state.clock += 4_000;
    tabs.forEach((_, i) => state.used.set("c" + i, i + 1));
    state.answer = task => ({ name: "字幕の直し" + task.first[0] });
    await runner.redoAll();
    expect(state.calls[0].map(task => task.first[0])).toEqual(["8", "7", "6", "5", "4", "3", "2", "1"]);
    await advance(2);
    expect(state.calls[1].map(task => task.first[0])).toEqual(["0"]);
  });

  it("does not lift a failure pause on a press without any Gemini material", async () => {
    const { state, runner, say, advance } = world([tab("t", "c"), tab("empty", "g", { kind: "agy" })]);
    state.fail = ["cli_failed", "cli_failed", "cli_failed", "cli_failed"];
    await runner.tick();
    say("c", VIDEO);
    await advance(130);
    expect(state.calls).toHaveLength(3);
    const failedAt = state.callAt[2];
    await runner.press("empty");
    expect(state.presses.at(-1)).toEqual(["empty", { state: "failed", reason: "仕事の中身が分からなかった" }]);
    state.clock = failedAt + 1_799_000;
    await runner.tick();
    expect(state.calls).toHaveLength(3);
    await advance(1);
    expect(state.calls).toHaveLength(4);
    await advance(61);
    expect(state.calls).toHaveLength(4);
  });

  it("answers a press with a new name", async () => {
    const { state, runner, say } = world([tab("t1", "c1")]);
    say("c1", VIDEO);
    state.names[keyOf("c1")] = kept({ name: "国語の動画直し", count: 1, countedTo: 10 });
    state.answer = () => ({ name: "字幕の間違い直し", changed: false });
    await runner.tick();
    await runner.press("t1");
    expect(state.calls[0][0]).toMatchObject({ now: "", avoid: "国語の動画直し" });
    expect(state.names[keyOf("c1")].name).toBe("字幕の間違い直し");
    expect(state.presses).toEqual([["t1", { state: "waiting", reason: "" }], ["t1", null]]);
  });

  it("says why a press could not be done", async () => {
    const { state, runner, say } = world([tab("t1", "c1")]);
    say("c1", VIDEO);
    state.names[keyOf("c1")] = kept({ name: "国語の動画直し", count: 1, countedTo: 10 });
    state.fail = ["cli_failed"];
    await runner.tick();
    await runner.press("t1");
    expect(state.presses.at(-1)).toEqual(["t1", { state: "failed", reason: "AI を呼べなかった" }]);
    expect(state.names[keyOf("c1")].name).toBe("国語の動画直し");
  });

  it("waits for memory and says so on a pressed tab", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    say("c1", VIDEO);
    state.names[keyOf("c1")] = kept({ name: "国語の動画直し", count: 1, countedTo: 10 });
    state.free = 500;
    state.answer = () => ({ name: "字幕の間違い直し" });
    await runner.tick();
    await runner.press("t1");
    expect(state.calls).toHaveLength(0);
    expect(state.presses.at(-1)).toEqual(["t1", { state: "waiting", reason: MEMORY_WAIT }]);
    state.free = 4_000;
    await advance(31);
    expect(state.calls).toHaveLength(1);
  });

  it("does not launch an automatic call if memory drops during the material read", async () => {
    const { state, runner, say, advance } = world([tab("t", "c")]);
    say("c", VIDEO);
    state.beforeRead = () => { state.free = 500; };
    await runner.press("t");
    expect(state.calls).toHaveLength(0);
    expect(state.presses.at(-1)).toEqual(["t", { state: "waiting", reason: MEMORY_WAIT }]);
    state.beforeRead = undefined;
    state.free = 1_024;
    await advance(31);
    expect(state.calls).toHaveLength(1);
    expect(state.presses.at(-1)).toEqual(["t", null]);
  });

  it("retries and numbers a duplicate of a displayed rule name without a saved AI name", async () => {
    const { state, runner, say, advance } = world([
      tab("a", "a", { displayName: "国語の動画直し" }),
      tab("b", "b", { displayName: "国語の動画直し 2", ownerWindow: "peer" }),
      tab("t", "c"),
    ]);
    await runner.tick();
    say("c", VIDEO);
    await advance(12);
    expect(state.calls).toHaveLength(2);
    expect(state.calls[1][0].redo).toContain("ほかのタブと同じ");
    expect(state.names[keyOf("c")]).toMatchObject({ name: "国語の動画直し", number: 3 });
  });

  it("masks an invalid later command separately from the launch label", async () => {
    const { state, runner, say, advance } = world([tab("t", "c", {
      launchLabel: "起動時の題", label: "動画_字幕27_伏せる部分", labelSource: "ai",
    })]);
    state.mask = text => text.replaceAll("伏せる部分", "伏字");
    state.answer = () => ({ name: "字幕27の直し" });
    await runner.tick();
    say("c", VIDEO);
    await advance(12);
    expect(state.calls[0][0]).toMatchObject({ label: "起動時の題", commandLabel: "動画_字幕27_伏字" });
    expect(state.prompts.join("")).not.toContain("伏せる部分");
    expect(state.names[keyOf("c")].name).toBe("字幕27の直し");
  });

  it("sends the launch title after a command changes the control label", async () => {
    const { state, runner, say } = world([tab("t", "c", {
      launchLabel: "起動時の題", label: "名前_変更", labelSource: "ai",
    })]);
    say("c", VIDEO);
    await runner.press("t");
    expect(state.calls[0][0]).toMatchObject({ label: "起動時の題" });
  });

  it("does not read or ask while naming is off", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    state.on = false;
    say("c1", VIDEO);
    await runner.tick();
    await advance(100);
    await runner.press("t1");
    expect(state.reads).toBe(0);
    expect(state.calls).toHaveLength(0);
  });

  it("drops an answer that arrives after naming was switched off", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    state.during = () => { state.on = false; };
    await runner.tick();
    say("c1", VIDEO);
    await advance(20);
    expect(state.calls).toHaveLength(1);
    expect(state.names[keyOf("c1")]?.name ?? "").toBe("");
  });

  it("does not count a call that was not made as a failure", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1")]);
    state.fail = ["naming_busy", "naming_busy", "naming_busy"];
    await runner.tick();
    say("c1", VIDEO);
    await advance(120);
    expect(state.calls).toHaveLength(4);
    expect(state.names[keyOf("c1")].name).toBe("国語の動画直し");
  });

  it("follows a tab whose conversation number becomes known later", async () => {
    const { state, runner, advance, say } = world([tab("t1", undefined, { kind: "codex" })]);
    await runner.tick();
    state.tabs = [tab("t1", "c9", { kind: "codex" })];
    say("c9", VIDEO);
    await advance(15);
    expect(state.names[keyOf("c9", "codex")].name).toBe("国語の動画直し");
    expect(state.calls).toHaveLength(1);
  });

  it("uses an agent's own name that passes the rules without asking", async () => {
    const { state, runner, advance, say } = world([tab("t1", "c1", { label: "請求書の作り直し", labelSource: "launch" })]);
    say("c1", VIDEO);
    await runner.tick();
    await advance(60);
    expect(state.calls).toHaveLength(0);
    expect(state.names[keyOf("c1")].name).toBe("請求書の作り直し");
  });
});

describe("naming across scans, requests and windows", () => {
  it("fits eight child requests, their shared file wait and a slow reply into 30 seconds", async () => {
    const tabs = Array.from({ length: 8 }, (_, i) => tab("t" + i, "c" + i));
    const { state, runner, advance, say } = world(tabs);
    const sent = state.clock;
    tabs.forEach((_, i) => {
      state.sent.set("c" + i, sent);
      say("c" + i, i + " 番の字幕を直してください C:/work/" + i + ".md");
    });
    state.beforeRead = () => { state.clock += 3_000; };
    state.during = () => { state.clock += 20_000; };
    state.answer = task => ({ name: "字幕の直し" + task.first[0] });
    state.clock += 2_700;
    await runner.tick();
    await advance(3);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toHaveLength(8);
    expect(tabs.map(t => state.names[namingKey(t)].name)).toEqual(tabs.map((_, i) => "字幕の直し" + i));
    expect(state.clock - sent).toBeLessThanOrEqual(30_000);
  });

  it("shows a message sent before the very first scan within 30 seconds including a 20 second reply", async () => {
    const { state, runner, advance, say } = world([tab("first", "c1")]);
    state.clock += 100;
    const sent = state.clock;
    state.sent.set("c1", sent);
    say("c1", VIDEO);
    state.clock += 2_700;
    state.during = () => { state.clock += 20_000; };
    await runner.tick();
    await advance(5);
    useSettingsStore.setState({ autoPaneNamingEnabled: true });
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
    useWorkspaceListStore.setState({ workspaces: [{
      id: "w", name: "制作", gridTemplateId: "1x1", status: "running", createdAt: 1,
      panes: [{ id: "p", agentId: "claude", sessionId: "pty-first", activeTabId: "first",
        tabs: [{ id: "first", sessionId: "pty-first", agentId: "claude", agentKind: "claude", agentSessionId: "c1" }] }],
    }] });
    useTabNameStore.setState({ names: state.names });
    state.clock += 100;
    applyTabNames();
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].displayName).toBe("国語の動画直し");
    expect(state.clock - sent).toBeLessThanOrEqual(30_000);
  });

  it("observes yesterday's last message from an older file and reviews a second message today", async () => {
    const { state, runner, advance, say } = world([tab("t", "c1")]);
    say("c1", VIDEO);
    const yesterday = state.clock - 86_400_000;
    state.sent.set("c1", yesterday);
    await runner.tick();
    expect(state.names[keyOf("c1")].textAt).toBe(yesterday);
    await advance(40);
    expect(state.calls).toHaveLength(1);
    state.clock += 86_400_000;
    say("c1", "英語の字幕も直してください");
    state.sent.set("c1", state.clock);
    await advance(10);
    expect(state.calls).toHaveLength(2);
    expect(state.names[keyOf("c1")].count).toBe(2);
  });

  it("restores count and timestamps before taking a late conversation number", async () => {
    const { state, runner, say, advance } = world([tab("t", undefined)]);
    const old = kept({ name: "国語の動画直し", count: 3, countedTo: 30, textAt: 100, askedAt: 200 });
    state.names[keyOf("old")] = old;
    await runner.tick();
    state.tabs = [tab("t", "old")];
    for (let i = 0; i < 3; i++) say("old", VIDEO);
    await advance(100);
    expect(state.calls).toHaveLength(0);
    expect(state.names[keyOf("old")]).toEqual(old);
  });

  it("does not combine one conversation number from separate accounts or services", async () => {
    const tabs = [tab("a", "same", { accountId: "one" }), tab("b", "same", { accountId: "two" }),
      tab("c", "same", { accountId: "one", kind: "codex" })];
    const { state, runner, say, advance } = world(tabs);
    const titles = ["国語の動画直し", "数学の解説直し", "英語の図版直し"];
    tabs.forEach((entry, i) => say(namingKey(entry), titles[i]));
    state.answer = task => ({ name: task.first });
    await runner.tick();
    await advance(45);
    expect(tabs.map(entry => state.names[namingKey(entry)].name)).toEqual(titles);
  });

  it("stops before calling if the switch changes while reading material, and releases the press", async () => {
    const { state, runner, say } = world([tab("t", "c")]);
    say("c", VIDEO);
    state.beforeRead = () => { state.on = false; };
    await runner.press("t");
    expect(state.calls).toHaveLength(0);
    expect(state.presses.at(-1)).toEqual(["t", null]);
    state.beforeRead = undefined;
    state.on = true;
    await runner.press("t");
    expect(state.calls).toHaveLength(1);
    expect(state.names[keyOf("c")].name).toBe("国語の動画直し");
  });

  it("releases a press when the tab is gone or when a reply is cancelled", async () => {
    const { state, runner, say } = world();
    await runner.press("gone");
    expect(state.presses.at(-1)).toEqual(["gone", { state: "failed", reason: expect.any(String) }]);
    state.tabs = [tab("new", "c")];
    say("c", VIDEO);
    state.during = () => { state.on = false; };
    await runner.press("new");
    expect(state.presses.at(-1)).toEqual(["new", null]);
    expect(state.names[keyOf("c")].name).toBe("");
  });

  it("sends only the masked current name, registration and retry, but checks the original name", async () => {
    const shown = "国語の動画直し";
    const { state, runner, say, advance } = world([tab("t", "c", { displayName: "走査時の題" })]);
    state.mask = value => value.replaceAll(shown, "伏せた題").replaceAll("北斗学院", "伏せた案件");
    state.registered.set("t", "北斗学院");
    say("c", VIDEO);
    await runner.press("t", shown);
    await advance(3);
    expect(state.calls).toHaveLength(2);
    expect(state.calls[0][0]).toMatchObject({ now: "", avoid: "伏せた題", project: "伏せた案件" });
    expect(state.calls[1][0].redo).toContain("前と同じ");
    expect(state.calls[1][0].redo).toContain("伏せた題");
    expect(state.prompts.join("")).not.toContain("北斗学院");
    expect(state.names[keyOf("c")].name).toBe("");
    expect(state.presses.at(-1)?.[1]?.state).toBe("failed");
  });

  it("does not put raw stored values back into the masked material", async () => {
    const { state, runner, say } = world([tab("t", "c")]);
    say("c", VIDEO);
    state.names[keyOf("c")] = kept({ name: "数学の解説直し", count: 1 });
    state.mask = value => value === "数学の解説直し" ? "伏せた題" : value;
    await runner.redoAll();
    expect(state.calls[0][0].now).toBe("伏せた題");
    expect(state.prompts[0]).not.toContain("数学の解説直し");
    state.withheld = true;
    await runner.press("t");
    expect(state.calls).toHaveLength(1);
  });

  it("checks the masked list actually sent even when the unmasked list contains the answer", async () => {
    const { state, runner, advance, say } = world([tab("t", "c")]);
    state.labels = ["Video77", ...Array(39).fill(0).map((_, i) => "案件" + i), "北斗学院"];
    state.labels.forEach((project, i) => {
      state.tabs.push(tab("other" + i, "known" + i));
      state.names[keyOf("known" + i)] = kept({ project, namedAt: i + 1 });
    });
    state.mask = value => value === "Video77" ? "伏せた案件" : value;
    state.answer = (_, n) => n === 1 ? { name: "Video77の見直し" } : { name: "字幕の見直し", project: "北斗学院" };
    say("c", VIDEO);
    await runner.press("t");
    await advance(3);
    expect(state.calls).toHaveLength(2);
    expect(state.names[keyOf("c")].name).toBe("");
  });

  it("keeps a valid command during a pending review even before the next scan", async () => {
    const { state, runner, say, advance } = world([tab("t", "c")]);
    say("c", VIDEO);
    const id = keyOf("c");
    state.during = () => {
      state.names[id] = kept({ name: "英語の動画直し", count: 1, namedAt: state.clock });
    };
    await runner.press("t");
    await advance(15);
    expect(state.names[id].name).toBe("英語の動画直し");
    expect(state.calls).toHaveLength(1);
    expect(state.presses.at(-1)).toEqual(["t", null]);
  });

  it("cancels just the renamed conversation before sending", async () => {
    const { state, runner, say } = world([tab("a", "a"), tab("b", "b")]);
    say("a", "数学の問題を作ってください");
    say("b", VIDEO);
    state.beforeRead = () => { runner.command(keyOf("a")); };
    await runner.redoAll();
    expect(state.calls[0].map(task => task.first)).toEqual([VIDEO]);
    expect(state.names[keyOf("a")].name).toBe("");
    expect(state.names[keyOf("b")].name).toBe("国語の動画直し");
  });

  it("preserves a previous name on a failed save and accepts the next press", async () => {
    const { state, runner, say } = world([tab("t", "c")]);
    say("c", VIDEO);
    state.names[keyOf("c")] = kept({ name: "英語の字幕直し", count: 1 });
    state.beforeSave = () => { throw new Error("write failed"); };
    await runner.press("t");
    expect(state.presses.at(-1)).toEqual(["t", { state: "failed", reason: expect.stringContaining("保存") }]);
    expect(state.names[keyOf("c")].name).toBe("英語の字幕直し");
    state.beforeSave = undefined;
    await runner.press("t");
    expect(state.calls).toHaveLength(2);
    expect(state.presses.at(-1)).toEqual(["t", null]);
    expect(state.names[keyOf("c")].name).toBe("国語の動画直し");
  });

  it("restores names in every window after redo before the first poll, excluding manual names", async () => {
    const { state, runner, say } = world();
    state.tabs = [tab("a", "a"), tab("b", "b", { workspaceId: "other" }), tab("manual", "c", { labelSource: "user", label: "手で付けた名前" })];
    for (const id of ["a", "b", "c"]) {
      state.names[keyOf(id)] = kept({ name: "前の名前", previous: "前々の名前", count: 1, askedAt: 10, namedAt: 11 });
      say(id, id === "a" ? VIDEO : "数学の図版を作ってください");
    }
    state.answer = task => ({ name: task.first === VIDEO ? "国語の動画直し" : "数学の図版作り" });
    await runner.redoAll(undefined, "redo");
    expect(state.calls[0]).toHaveLength(2);
    expect(state.names[keyOf("a")].name).toBe("国語の動画直し");
    expect(state.names[keyOf("b")].name).toBe("数学の図版作り");
    expect(state.names[keyOf("c")].name).toBe("前の名前");
    await runner.undo("redo");
    for (const id of ["a", "b"]) {
      expect(state.names[keyOf(id)]).toMatchObject({ name: "前の名前", previous: "前々の名前", count: 1, askedAt: 10, namedAt: 11 });
    }
  });

  it("drops a reply that was undone while in flight and notices newly opened tabs", async () => {
    const { state, runner, say, advance } = world();
    await runner.tick();
    state.tabs = [tab("t", "c")];
    state.names[keyOf("c")] = kept({ name: "前の名前", count: 1 });
    say("c", VIDEO);
    state.during = () => { void runner.undo("pending"); };
    await runner.redoAll(undefined, "pending");
    await advance(65);
    expect(state.calls).toHaveLength(1);
    expect(state.names[keyOf("c")].name).toBe("前の名前");
  });

  it("keeps only the classification for manual tabs until the person returns to automatic names", async () => {
    const manual = tab("t", "c", { label: "自分の名前", labelSource: "user" });
    const { state, runner, say, advance } = world([manual]);
    state.registered.set("t", "ひかりスタ");
    say("c", VIDEO);
    await runner.tick();
    await advance(35);
    expect(state.names[keyOf("c")]).toMatchObject({ name: "", project: "ひかりスタ", attribute: "編集・制作" });
    expect(manual).toMatchObject({ label: "自分の名前", labelSource: "user" });
    await runner.redoAll();
    expect(state.calls).toHaveLength(1);
    state.tabs = [tab("t", "c")];
    await advance(35);
    expect(state.names[keyOf("c")].name).toBe("国語の動画直し");
  });

  it.each([["a review", false], ["a press", true]] as const)(
    "a name given by hand while the AI answers %s keeps the project and attribute only of a review", async (_name, pressed) => {
      const { state, runner, say, advance } = world([tab("t", "c")]);
      const key = keyOf("c");
      say("c", "北斗学院の請求書を作り直してください");
      state.names[key] = kept({
        name: "国語の動画直し", project: "ひかりスタ", attribute: "編集・制作", count: 1, textAt: 1,
        askedAt: state.clock - 700_000, namedAt: state.clock - 700_000, reviewAt: pressed ? 0 : state.clock,
      });
      state.answer = () => ({ name: "請求書の作り直し", project: "北斗学院", attribute: "整理・事務" });
      state.during = () => { state.tabs = [tab("t", "c", { label: "自分の名前", labelSource: "user" })]; };
      await runner.tick();
      if (pressed) await runner.press("t");
      await advance(60);
      expect(state.calls).toHaveLength(1);
      expect(state.names[key]).toMatchObject({
        name: "国語の動画直し", reviewAt: 0,
        ...(pressed ? { project: "ひかりスタ", attribute: "編集・制作" } : { project: "北斗学院", attribute: "整理・事務" }),
      });
      expect(state.presses.at(-1)?.[1] ?? null).toEqual(pressed ? { state: "failed", reason: "タブの名前か会話が変わりました" } : null);
    });

  it("undoes a redo even if the write has already started", async () => {
    const { state, runner, say } = world([tab("t", "c")]);
    state.names[keyOf("c")] = kept({ name: "前の名前", count: 1, namedAt: 5 });
    say("c", VIDEO);
    state.beforeSave = () => {
      state.beforeSave = undefined;
      void runner.undo("during-save");
    };
    await runner.redoAll(undefined, "during-save");
    expect(state.names[keyOf("c")]).toMatchObject({ name: "前の名前", namedAt: 5 });
  });

  it("uses folder registrations even for accepted commands and previously stored names", async () => {
    const { state, runner, say, advance } = world([
      tab("a", "a", { label: "字幕の見直し", labelSource: "launch" }),
      tab("b", "b", { live: false }),
    ]);
    say("a", VIDEO);
    say("b", VIDEO);
    state.registered.set("a", "ひかりスタ");
    state.registered.set("b", "北斗学院");
    state.names[keyOf("b")] = kept({ name: "動画の編集", count: 1 });
    await runner.tick();
    await advance(65);
    expect(state.calls).toHaveLength(0);
    expect(state.names[keyOf("a")]).toMatchObject({ name: "字幕の見直し", project: "ひかりスタ" });
    expect(state.names[keyOf("b")]).toMatchObject({ name: "動画の編集", project: "北斗学院" });
  });
});

describe("names the tab sweep offers", () => {
  const offer = async (deps: NameRunnerDeps, ids: string[]) => {
    const found: Array<[string, string]> = [];
    await suggestTabNames(ids, (tabId, label) => found.push([tabId, label]), () => true, deps);
    return found;
  };

  it("asks with the same material and instructions, and keeps nothing", async () => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null });
    const { state, deps, say } = world([tab("t1", "c1"), tab("t2", "c2")]);
    state.registered.set("t1", "ひかりスタ");
    say(keyOf("c1"), VIDEO);
    say(keyOf("c2"), VIDEO);
    expect(await offer(deps, ["t1"])).toEqual([["t1", "国語の動画直し · ひかりスタ"]]);
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0]).toContain("あなたは、AI と進めている仕事の一覧に出す名前を付けます");
    expect(state.prompts[0]).toContain("- attribute: 編集・制作 / アプリ・開発 / 整理・事務 / 不明 のどれか");
    expect(state.calls[0]).toHaveLength(1);
    expect(state.names).toEqual({});
  });

  it("asks once more about a name that breaks a rule", async () => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null });
    const { state, deps, say } = world([tab("t1", "c1")]);
    say(keyOf("c1"), VIDEO);
    state.answer = (_task, call) => ({ name: call === 1 ? "引き継ぎ" : "国語の動画直し" });
    expect(await offer(deps, ["t1"])).toEqual([["t1", "国語の動画直し"]]);
    expect(state.calls).toHaveLength(2);
    expect(state.calls[1][0].redo).toContain("中身が分からない");
  });

  it("sends only the masked retry reason and drops a retry the reader cannot mask", async () => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
    for (const withheld of [false, true]) {
      const { state, deps, say } = world([tab("t", "c")]);
      say("c", VIDEO);
      state.answer = (_, n) => ({ name: n === 1 ? "引き継ぎ" : "字幕の見直し" });
      state.mask = text => text.replaceAll("引き継ぎ", "伏せた題");
      const reasons: string[] = [];
      state.beforeRead = requests => {
        if (requests[0].redo) {
          reasons.push(requests[0].redo);
          state.withheld = withheld;
        }
      };
      expect(await offer(deps, ["t"])).toEqual(withheld ? [] : [["t", "字幕の見直し"]]);
      expect(reasons).toEqual([expect.stringContaining("引き継ぎ")]);
      expect(state.calls).toHaveLength(withheld ? 1 : 2);
      if (!withheld) {
        expect(state.calls[1][0].redo).toContain("伏せた題");
        expect(state.calls[1][0].redo).not.toContain("引き継ぎ");
      }
    }
  });

  it("allows an explicit request with automatic naming off, but never with AI off", async () => {
    useSettingsStore.setState({ autoPaneNamingEnabled: true });
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: false });
    const { state, deps, say } = world([tab("t", "c", { ownerWindow: "peer", accountId: "one" })]);
    say("c", VIDEO);
    state.names[keyOf("c", "claude", "one")] = kept({ name: "表示していない題" });
    const found = vi.fn();
    await suggestTabNames(["t"], found, () => true, deps);
    expect(state.reads).toBe(0);
    await suggestTabNames(["t"], found, () => true, deps, true);
    expect(found).toHaveBeenCalledWith("t", "国語の動画直し", {
      key: keyOf("c", "claude", "one"), ownerWindow: "peer", sessionId: "pty-t",
    });
    useAiSettingsStore.setState({ aiEnabled: false, tabNamingAiEnabled: true });
    await suggestTabNames(["t"], found, () => true, deps, true);
    await suggestTabNames(["t"], found, () => true, deps);
    expect(state.calls).toHaveLength(1);
    expect(found).toHaveBeenCalledTimes(1);
  });

  it.each([
    { agentSessionId: "other" }, { accountId: "two" }, { kind: "codex" }, { ownerWindow: "peer" },
    { sessionId: "new-pty" }, { label: "人の題", labelSource: "user" as const },
  ])("discards an answer when its target changes during the call (%o)", async change => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
    const { state, deps, say } = world([tab("t", "c", { accountId: "one" })]);
    say("c", VIDEO);
    state.during = () => Object.assign(state.tabs[0], change);
    expect(await offer(deps, ["t"])).toEqual([]);
    expect(state.calls).toHaveLength(1);
    expect(state.names).toEqual({});
  });

  it.each([1, 9])("checks memory again before the next send for %i tabs", async count => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
    const tabs = Array.from({ length: count }, (_, i) => tab("t" + i, "c" + i));
    const { state, deps, say } = world(tabs);
    tabs.forEach((_, i) => say("c" + i, i + " 番の国語の字幕を直してください"));
    state.answer = task => ({ name: count === 1 ? "引き継ぎ" : "国語の字幕直し" + task.first.split(" ")[0] });
    state.free = 1_024;
    state.during = () => { state.free = 1_023; };
    await expect(offer(deps, tabs.map(t => t.tabId))).rejects.toEqual({ code: "low_memory" });
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toHaveLength(Math.min(8, count));
  });

  it("does not retry after the sweep closes during the busy wait", async () => {
    vi.useFakeTimers();
    try {
      useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
      const { state, deps, say } = world([tab("t", "c")]);
      say("c", VIDEO);
      state.fail = ["naming_busy"];
      let open = true;
      const found = vi.fn();
      const pending = suggestTabNames(["t"], found, () => open, deps);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.calls).toHaveLength(1);
      open = false;
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      expect(state.calls).toHaveLength(1);
      expect(found).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks the switch and memory after asynchronous reads and a busy wait", async () => {
    vi.useFakeTimers();
    try {
      useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
      const { state, deps, say } = world([tab("t", "c")]);
      say("c", VIDEO);
      state.fail = ["naming_busy"];
      state.during = () => { state.free = 500; };
      const pending = expect(offer(deps, ["t"])).rejects.toEqual({ code: "low_memory" });
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      deps.freeMiB = async () => {
        useAiSettingsStore.setState({ aiEnabled: false });
        return 8_000;
      };
      expect(await offer(deps, ["t"])).toEqual([]);
      expect(state.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a press and first message the first free slot after an 18 second sweep batch", async () => {
    const { state, runner, advance, say, deps } = world([tab("press", "p"), tab("new", "n")]);
    state.names[keyOf("p")] = kept({ name: "前の名前", count: 1 });
    say("p", "字幕の見直し");
    await runner.tick();
    const start = state.clock;
    const ask = deps.ask;
    const accepted: number[] = [];
    deps.ask = async (prompt, priority) => {
      expect(priority).toBe("urgent");
      if (state.clock < start + 18_000) throw { code: "naming_busy" };
      accepted.push(state.clock - start);
      state.clock += 18_000;
      return ask(prompt, priority);
    };
    state.answer = task => ({ name: task.first });
    await advance(1);
    await runner.press("press");
    say("n", "算数の図版直し");
    await advance(18);
    expect(accepted).toEqual([18_000]);
    expect(state.calls[0].map(task => task.first)).toEqual(["字幕の見直し", "算数の図版直し"]);
    expect(state.presses.at(-1)).toEqual(["press", null]);
    expect(state.clock - start).toBeLessThan(70_000);
  });

  it("yields between eight-tab batches while another window names a new conversation", async () => {
    vi.useFakeTimers();
    try {
      useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
      const tabs = Array.from({ length: 25 }, (_, i) => tab("t" + i, "c" + i));
      const { deps, state, say } = world(tabs);
      tabs.forEach((_, i) => say("c" + i, i + " 番の字幕を見直してください"));
      state.answer = task => ({ name: "字幕の見直し" + task.first.split(" ")[0] });
      const ask = deps.ask;
      const start = Date.now();
      const accepted: number[] = [];
      deps.ask = async (prompt, priority) => {
        expect(priority).toBe("suggestion");
        const now = Date.now() - start;
        if (now >= 18_000 && now < 36_000) throw { code: "naming_busy" };
        accepted.push(now);
        await new Promise(resolve => setTimeout(resolve, 18_000));
        return ask(prompt, priority);
      };
      const pending = offer(deps, tabs.map(t => t.tabId));
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await pending).toHaveLength(25);
      expect(accepted).toEqual([0, 36_000, 54_000, 72_000]);
      expect(state.calls.map(c => c.length)).toEqual([8, 8, 8, 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips automatic offers with the feature off, for a named tab, or short of memory", async () => {
    useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: false });
    useSettingsStore.setState({ autoPaneNamingEnabled: true });
    const { state, deps, say } = world([tab("t1", "c1")]);
    say(keyOf("c1"), VIDEO);
    expect(await offer(deps, ["t1"])).toEqual([]);
    useAiSettingsStore.setState({ tabNamingAiEnabled: null });
    state.names[keyOf("c1")] = kept({ name: "字幕の見直し" });
    expect(await offer(deps, ["t1"])).toEqual([]);
    state.names = {};
    state.free = 500;
    await expect(offer(deps, ["t1"])).rejects.toEqual({ code: "low_memory" });
    expect(state.calls).toHaveLength(0);
  });

  it("waits for another window's naming call to end", async () => {
    vi.useFakeTimers();
    try {
      useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null });
      const { state, deps, say } = world([tab("t1", "c1")]);
      say(keyOf("c1"), VIDEO);
      state.fail = ["naming_busy"];
      const offered = offer(deps, ["t1"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await offered).toEqual([["t1", "国語の動画直し"]]);
      expect(state.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
