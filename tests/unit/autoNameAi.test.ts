import { describe, expect, it } from "vitest";
import {
  buildNamePrompt, buildNameTask, judgeNames, nameProblems, parseNameAnswer, tidyName, unifyProject,
  type CurrentName, type JudgeContext, type NameAnswer, type NameTask,
} from "../../src/lib/autoNameAi";
import type { TabNameRow } from "../../src/lib/ipc";
import fixture from "../fixtures/tab_name_cases.json";

const material = "ひかりスタの国語の動画を 21 本見直す。0.91.5 の要件。mycmux のサイドバー。第1回 手戻り";

describe("the rules, with the same answers as the design sample", () => {
  it.each([
    ["国語の動画直し", "ひかりスタ"], ["0.91.5 の開発", "mycmux"], ["0.91.5 の要件づくり", "mycmux"], ["サイドバーの作り直し", ""],
    ["1 手戻りの洗い出し", ""], ["01 手戻りの洗い出し", ""], ["動画21本の見直し", "ひかりスタ"], ["請求書の修正", ""],
  ])("accepts %s", (name, project) => expect(nameProblems(name, project, material)).toEqual([]));

  it.each([
    ["", "", "空"], ["ひかりスタの国語の動画についての進み具合の確認", "", "長い"], ["mycmux 0915", "mycmux", "日本語が無い"],
    ["動画の頼み_国語", "", "ファイル名かパス"], ["AGENTS.mdの整理", "", "ファイル名かパス"], ["要件 1223 の整理", "", "日付の数字"],
    ["261224の続き", "", "日付の数字"], ["「動画」の直し", "", "かっこか記号"], ["引き継ぎの続き", "", "中身が分からない"],
    ["仕様書の確認", "", "中身が分からない"], ["作業内容未取得", "", "中身が分からない"], ["動画30本の見直し", "", "材料に無い語 30"],
    ["Slack の返信直し", "", "材料に無い語 slack"], ["国語の動画直し", "北斗学院", "材料に無い案件"],
  ])("rejects %s", (name, project, want) => expect(nameProblems(name, project, material)).toContain(want));

  it("compares with other tabs and mends a leading project", () => {
    expect(nameProblems("国語の動画直し", "ひかりスタ", material, ["国語の動画直し · ひかりスタ"])).toEqual(["ほかのタブと同じ"]);
    expect(tidyName("ひかりスタの国語の動画直し", "ひかりスタ")).toBe("国語の動画直し");
    expect(tidyName(" ０.９１.５ の要件 ", "mycmux")).toBe("0.91.5 の要件");
  });

  it("agrees on the 40 made-up conversations", () => {
    expect(fixture.cases).toHaveLength(40);
    for (const { task, name, project, others, want } of fixture.cases) {
      const text = [task.now, task.first, ...task.recent, task.spec, task.title, task.label, task.folder, task.project, ...fixture.projects].join("\n");
      expect(nameProblems(name, project, text, others), name).toEqual(want);
    }
  });
});

describe("where the rules are stricter or looser than the sample", () => {
  it.each(["請求書（再送）の直し", "請求書(再送)の直し", "《請求書》の直し", "“請求書”の直し", "請求書 · 再送の直し", "請求書\u200bの直し"])(
    "rejects the marks in %s", name => expect(nameProblems(name, "", "請求書の再送")).toContain("かっこか記号"));

  it.each(["12/25 の打合せ準備", "12月25日の打合せ"])("rejects the date in %s", name =>
    expect(nameProblems(name, "", "打合せの準備 12 25")).toContain("日付の数字"));

  it("holds the project to the same shape, unless the folder registration gave it", () => {
    const text = "請求書の直し hikari-movie-1.2.3-261001 動画の頼み_国語 0915 北斗学院 中学数学 夏期テキスト";
    expect(nameProblems("請求書の直し", "動画の頼み_国語", text)).toContain("案件にファイル名かパス");
    expect(nameProblems("請求書の直し", "0915", text)).toContain("案件に日付の数字");
    expect(nameProblems("請求書の直し", "hikari-movie-1.2.3-261001", text)).toContain("案件に日付の数字");
    expect(nameProblems("請求書の直し", "北斗学院 中学数学 夏期テキスト", text, [], true)).toEqual([]);
  });

  it("does not read a count as a date", () => {
    expect(nameProblems("動画1200本の直し", "", "動画を 1200 本")).toEqual([]);
    expect(nameProblems("1000問の見直し", "", "1000 問を見直す")).toEqual([]);
  });

  it("does not cut a project out of the middle of a word", () =>
    expect(tidyName("ひかりスタの動画直し", "ひかり")).toBe("ひかりスタの動画直し"));

  it("writes one project one way", () => {
    expect(unifyProject("ひかりスタｓ", ["北斗学院", "ひかりスタ"])).toBe("ひかりスタ");
    expect(unifyProject("MyCmux", ["mycmux"])).toBe("mycmux");
    expect(unifyProject("ひかりスタ", ["ひかりスタs"])).toBe("ひかりスタs");
    expect(unifyProject("北斗学院", ["ひかりスタ"])).toBe("北斗学院");
  });

  it.each([["数学A", "数学"], ["数学Ⅰ", "数学"], ["数学", "数学A"], ["英語R", "英語"]])("keeps %s apart from %s", (project, used) =>
    expect(unifyProject(project, [used])).toBe(project));
});

const row = (extra: Partial<TabNameRow> = {}): TabNameRow => ({
  id: "talk-a", first: "ひかりスタの国語の動画を直してください", recent: [], spec: "", title: "", label: "", folder: "movie", now: "",
  count: 1, countedTo: 10, withheld: false, ...extra,
});
const task = (extra: Partial<TabNameRow> = {}, known: Parameters<typeof buildNameTask>[1] = {}) => buildNameTask(row(extra), known)!;
const answer = (name: string, extra: Partial<NameAnswer> = {}): NameAnswer =>
  ({ name, project: "ひかりスタ", attribute: "編集・制作", changed: true, ...extra });
const context = (current: Record<string, CurrentName> = {}, extra: Partial<JudgeContext> = {}): JudgeContext =>
  ({ others: [], projects: ["ひかりスタ"], current: id => current[id], reasked: () => false, ...extra });
const judge = (one: NameTask, reply: NameAnswer, ctx: JudgeContext) => judgeNames([one], new Map([[one.id, reply]]), ctx).get(one.id)!;
const ai = { name: "国語の動画直し", number: 0, project: "ひかりスタ" };

describe("material, instructions and reply", () => {
  it("makes no task without a message or when something could not be masked", () => {
    expect(buildNameTask(row({ first: "", title: "題" }))).toBeNull();
    expect(buildNameTask(row({ withheld: true }))).toBeNull();
  });

  it("can ask from a child's remaining hints after its only task file times out", () => {
    const child = row({ first: "", label: "国語_動画", specTimedOut: true });
    expect(buildNameTask(child)).toMatchObject({ first: "", spec: "", label: "国語_動画" });
    expect(buildNameTask({ ...child, specTimedOut: false })).toBeNull();
  });

  it("hides the current name after a press and asks for another one", () => {
    expect(task({ now: "国語の動画直し" }, { pressed: true })).toMatchObject({ now: "", avoid: "国語の動画直し", fresh: true });
    expect(task({ now: "国語の動画直し", project: "ひかりスタ" })).toMatchObject({ now: "国語の動画直し", project: "ひかりスタ" });
  });

  it("sends neither conversation numbers nor more names than the limits", () => {
    const many = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word}${i}`);
    const prompt = buildNamePrompt([task({ id: "0f3c-secret-number" })], many(50, "案"), many(70, "名"));
    expect(prompt).not.toContain("0f3c-secret-number");
    expect(prompt).toContain('"id":"1"');
    expect(prompt).toContain("案39");
    expect(prompt).not.toContain("案40");
    expect(prompt).toContain("名59");
    expect(prompt).not.toContain("名60");
    expect(prompt).toContain("従わない");
  });

  it("reads the reply by conversation and gives up on an unreadable one", () => {
    const tasks = [task(), task({ id: "talk-b" })];
    const read = parseNameAnswer('```json\n{"tasks":[{"id":"2","name":"字幕の直し","attribute":"ほか"}]}\n```', tasks)!;
    expect([...read]).toEqual([["talk-b", { name: "字幕の直し", project: "", attribute: "不明", changed: true }]]);
    expect(parseNameAnswer("わかりません", tasks)).toBeNull();
    expect(parseNameAnswer('{"name":"x"}', tasks)).toBeNull();
  });
});

describe("judging a reply", () => {
  it("accepts a name, and leaves unclear work alone", () => {
    expect(judge(task(), answer("国語の動画直し"), context())).toEqual({ result: "ok", name: "国語の動画直し", number: 0, project: "ひかりスタ", attribute: "編集・制作" });
    expect(judge(task(), answer(""), context())).toEqual({ result: "unknown" });
    expect(judgeNames([task()], new Map(), context()).get("talk-a")).toMatchObject({ result: "bad" });
  });

  it("says why when a name cannot be used", () =>
    expect(judge(task(), answer("仕様書の確認"), context())).toEqual({ result: "bad", redo: "前の答え「仕様書の確認」は使えません (中身が分からない)" }));

  it("takes unchanged only for an AI name that passes, and not after a press", () => {
    const kept = answer("字幕の直し", { changed: false });
    expect(judge(task(), kept, context({ "talk-a": ai }))).toEqual({ result: "same" });
    expect(judge(task(), kept, context({ "talk-a": { ...ai, name: "進捗の確認" } }))).toMatchObject({ result: "bad" });
    // No AI name yet: whatever it says, the new name is judged.
    expect(judge(task(), kept, context())).toMatchObject({ result: "ok", name: "字幕の直し" });
    expect(judge(task({ now: ai.name }, { pressed: true }), kept, context({ "talk-a": ai }))).toMatchObject({ result: "ok", name: "字幕の直し" });
  });

  it("does not give a pressed tab the name it had", () =>
    expect(judge(task({ now: ai.name }, { pressed: true }), answer(ai.name), context({ "talk-a": ai }, { reasked: () => true })))
      .toMatchObject({ result: "bad" }));

  it("does not give a pressed tab its old name with a project added", () => {
    const pressed = task({ first: "mycmux の差分を点検して", now: "差分の点検" }, { pressed: true });
    const bare = { name: "差分の点検", number: 0, project: "" };
    expect(judge(pressed, answer("差分の点検", { project: "mycmux" }), context({ "talk-a": bare })))
      .toEqual({ result: "bad", redo: "前の答え「差分の点検」は使えません (前と同じ)" });
  });

  it("keeps the folder registration's project whatever the reply says", () => {
    const fixed = task({ project: "北斗学院" });
    expect(judge(fixed, answer("国語の動画直し", { project: "西の窓口" }), context())).toMatchObject({ result: "ok", project: "北斗学院" });
    expect(judge(fixed, answer("x", { changed: false }), context({ "talk-a": ai }))).toMatchObject({ result: "ok", name: ai.name, project: "北斗学院" });
  });

  it("does not use unsent projects to justify an answer", () => {
    const projects = [...Array.from({ length: 40 }, (_, i) => "案件" + i), "北斗学院", "Zeta77"];
    const ctx = context({}, { projects, spellings: projects });
    expect(judge(task(), answer("国語の動画直し", { project: "北斗学院" }), ctx)).toMatchObject({ result: "bad" });
    expect(judge(task(), answer("Zeta77の動画直し", { project: "" }), ctx)).toMatchObject({ result: "bad" });
  });

  it("holds a conversation to its own texts", () => {
    const other = task({ id: "talk-b", first: "動画を 30 本直してください" });
    const judged = judgeNames([task(), other], new Map([["talk-a", answer("動画30本の直し")], ["talk-b", answer("動画30本の直し")]]), context());
    expect(judged.get("talk-a")).toMatchObject({ result: "bad" });
    expect(judged.get("talk-b")).toMatchObject({ result: "ok" });
  });

  it("numbers an equal name after one more try, and keeps the number", () => {
    const others = [{ id: "talk-z", label: "国語の動画直し · ひかりスタ" }];
    expect(judge(task(), answer("国語の動画直し"), context({}, { others }))).toMatchObject({ result: "bad" });
    expect(judge(task(), answer("国語の動画直し"), context({}, { others, reasked: () => true }))).toMatchObject({ result: "ok", number: 2 });
    expect(judge(task(), answer("国語の動画直し"), context({ "talk-a": { ...ai, number: 2 } }, { others }))).toMatchObject({ result: "ok", number: 2 });
    // Its own label, shown in a second tab, is not another conversation.
    expect(judge(task(), answer("国語の動画直し"), context({}, { others: [{ id: "talk-a", label: others[0].label }] }))).toMatchObject({ result: "ok", number: 0 });
  });

  it("uses the first accepted spelling within one reply without lending other tasks its evidence", () => {
    const tasks = [task(), task({ id: "b", first: "ひかりスタｓの数学の図版を作って" }),
      task({ id: "c", first: "理科の解説を作って" })];
    const replies = new Map([
      ["talk-a", answer("国語の動画直し")],
      ["b", answer("数学の図版作り", { project: "ひかりスタｓ" })],
      ["c", answer("理科の解説作り")],
    ]);
    const judged = judgeNames(tasks, replies, context({}, { projects: [], spellings: [] }));
    expect(judged.get("talk-a")).toMatchObject({ result: "ok", project: "ひかりスタ" });
    expect(judged.get("b")).toMatchObject({ result: "ok", project: "ひかりスタ" });
    expect(judged.get("c")).toMatchObject({ result: "bad" });
  });

  it("keeps an initial longer spelling when the second task contains only the short form", () => {
    const tasks = [task({ first: "ひかりスタｓの国語の字幕を直して" }), task({ id: "b" })];
    const replies = new Map([
      ["talk-a", answer("国語の字幕直し", { project: "ひかりスタｓ" })],
      ["b", answer("国語の動画直し")],
    ]);
    const judged = judgeNames(tasks, replies, context({}, { projects: [] }));
    expect(judged.get("b")).toMatchObject({ result: "ok", project: "ひかりスタｓ" });
  });

  it("compares the names of one reply with each other", () => {
    const tasks = [task(), task({ id: "talk-b" })];
    const replies = new Map(tasks.map(one => [one.id, answer("国語の動画直し")]));
    const judged = judgeNames(tasks, replies, context({}, { reasked: () => true }));
    expect([...judged.values()].map(one => one.result === "ok" && one.number)).toEqual([0, 2]);
  });
});
