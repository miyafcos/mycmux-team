import { describe, expect, it } from "vitest";
import { endsWithTypedAnswer, OWN_ANSWER_PROMPT } from "../../src/lib/askDialogScan";
import { scanAskQuestion, screenContentKey } from "../../src/lib/askQuestionScan";
import { askDialogs, rowsOf } from "./fixtures/askDialog";

const QUESTION = "1月の模試の集計表は、どの並びで出しますか？先生ごとに好みが分かれていて、北斗学院の成績票は英語が先頭です。"
  + "今の集計表は国語が先頭なので、変えると前回までの表と見比べにくくなります。React の画面にも同じ並びを使います。";
const read = (scene: string, step = 0) => scanAskQuestion(rowsOf(scene, step))!;
const choices = (scene: string, step = 0) => read(scene, step).options.map((option) => (
  `${option.current ? ">" : " "}${option.index ?? "-"}${option.checked === undefined ? "" : option.checked ? "[x]" : "[ ]"} ${option.label}`
));

describe("the question dialog of Claude Code 2.1.356 and later", () => {
  it("reads one question with everything its choices say", () => {
    expect(read("written")).toEqual({
      kind: "single",
      dialog: true,
      multiSelect: false,
      tabs: [],
      header: "列の並び",
      question: QUESTION,
      options: [
        { index: 1, label: "国語・数学・英語", current: true, role: "option",
          description: "今の集計表と同じ並びです。前回までの表とそのまま見比べられます。画面の側は直さなくて済みます。" },
        { index: 2, label: "英語・数学・国語", current: false, role: "option",
          description: "北斗学院の成績票と同じ並びです。先生が転記するときに迷いません。前回までの表とは並びが変わります。" },
        { index: 3, label: "得点の高い順", current: false, role: "option",
          description: "平均点の高い科目から並べます。毎回並びが変わります。" },
        { index: 4, label: OWN_ANSWER_PROMPT, current: false, role: "typeSomething" },
      ],
    });
  });

  it("reads the same question in a narrow terminal, in plan mode, and from rows without their indent", () => {
    for (const scene of ["writtenNarrow", "writtenLines", "plan"]) expect(read(scene), scene).toEqual(read("written"));
    for (const { steps } of Object.values(askDialogs)) {
      for (const { rows } of steps) {
        const bare = rows.map((row) => row.trim()).filter(Boolean);
        expect(scanAskQuestion(bare)).toEqual(scanAskQuestion(rows));
      }
    }
  });

  it("puts a long name of a choice back together, and keeps it apart from what the choice says", () => {
    expect(read("longChoices57").options).toEqual(read("longChoices").options);
    expect(read("longChoices").options.filter((option) => option.description).length).toBeGreaterThan(0);
  });

  it("keeps the lines and the paragraphs of a question, and of what a choice says", () => {
    const text = "集計表の並びを決めてください。\n今の集計表は国語が先頭です。\n\n北斗学院の成績票は英語が先頭です。"
      + "先生が転記するときに見比べるので、同じ並びにすると迷いません。どちらに合わせますか？";
    expect(read("lines")).toMatchObject({
      question: text,
      options: [
        { label: "今の集計表", description: "前回までの表と見比べられます。\n画面の側は直しません。" },
        { label: "北斗学院", description: "先生が転記するときに迷いません。\n前回までの表とは並びが変わります。" },
        { label: OWN_ANSWER_PROMPT },
      ],
    });
    // The second line would not have fitted on the first here: where it ends cannot be told.
    expect(read("linesNarrow").question).toBe(text.replace("\n", " "));
    expect(read("linesNarrow").options).toEqual(read("lines").options);
    expect(read("linesFirst")).toMatchObject({ kind: "tabbed", header: "列の並び", question: "集計表の並びを決めてください。\n\n今の集計表は国語が先頭です。" });
    expect(read("list").question).toBe(
      "次の 3 点を確かめてください。\n1. 国語を先頭にするか\n2. 英語を先頭にするか\n- 画面の側は直しません\n- 点数の桁も変えません\nどちらにしますか？",
    );
    expect(read("list").options.map((option) => option.label)).toEqual(["1 番", "2 番", OWN_ANSWER_PROMPT]);
  });

  it("puts an address back together that is longer than a row", () => {
    expect(read("address").question).toContain(
      "[設定](https://example.com/settings/columns/order/of/the/summary/table/for/the/january/mock/exam) にあります。",
    );
  });

  it("follows several questions to the review of their answers", () => {
    const tabs = (step: number) => read("four", step).tabs.map((tab) => `${tab.active ? ">" : ""}${tab.label}${tab.answered ? "*" : ""}`);
    expect(tabs(0)).toEqual([">科目の順", "平均の桁", "欠席の印", "出力"]);
    expect(tabs(1)).toEqual(["科目の順*", ">平均の桁", "欠席の印", "出力"]);
    expect(read("four", 1)).toMatchObject({ kind: "tabbed", header: "平均の桁", question: "平均点は小数第何位まで出しますか？" });
    expect(tabs(4)).toEqual(["科目の順*", "平均の桁*", "欠席の印*", "出力*"]);
    expect(read("four", 4)).toMatchObject({
      kind: "review",
      answers: [
        { label: "科目の順", answer: "科目の順 A" },
        { label: "平均の桁", answer: "平均の桁 B" },
        { label: "欠席の印", answer: "欠席の印 A" },
        { label: "出力", answer: "出力 B" },
      ],
      options: [{ index: 1, role: "submit", current: true }, { index: 2, label: "Cancel", role: "option" }],
    });
    expect(read("severalNone", 2)).toMatchObject({ kind: "review", tabs: [], answers: [{ label: "足す列", answer: null }] });
  });

  it("reads the titles of the questions from a bar that takes several rows", () => {
    for (const scene of ["four40", "four30"]) expect(read(scene).tabs, scene).toEqual(read("four").tabs);
    expect(read("four30", 1).tabs).toEqual(read("four", 1).tabs);
    expect(read("four30", 1).options.map((option) => option.label)).toEqual(read("four", 1).options.map((option) => option.label));
  });

  it("knows the question that was gone back to by its mark", () => {
    expect(read("fourBack", 2)).toMatchObject({ header: "科目の順", question: "科目はどの順に並べますか？" });
    expect(choices("fourBack", 2)).toEqual([">1 科目の順 A", " 2 科目の順 B", ` 3 ${OWN_ANSWER_PROMPT}`]);
  });

  it("reads the boxes of a question that takes several answers", () => {
    expect(read("several")).toMatchObject({ kind: "single", multiSelect: true, header: "足す列" });
    expect(choices("several", 1)).toEqual([
      ">1[x] 平均点", " 2[ ] 順位", " 3[ ] 偏差値", " 4[ ] 前回との差", ` 5[ ] ${OWN_ANSWER_PROMPT}`, " - Submit",
    ]);
    expect(choices("several", 6)[5]).toBe(">- Submit");
    expect(read("several40").options.map((option) => option.description)).toEqual(read("several").options.map((option) => option.description));
    // The first tick marks its own tab, and the row under the choices leads to the next question.
    expect(read("severalFirst", 1)).toMatchObject({ kind: "tabbed", header: "足す列", tabs: [{ active: true, answered: true }, { answered: false }] });
    expect(choices("severalFirst", 6)[5]).toBe(">- Next");
  });

  it("reads what has been typed as an answer of its own, whatever row the cursor is on", () => {
    expect(choices("written", 2)[3]).toBe(">4 数学を先頭にする");
    expect(choices("leaveWritten", 3).slice(2)).toEqual([">3 得点の高い順", " 4 数学を先頭にする"]);
    expect(read("writtenNarrow", 2).options[3]).toEqual({
      index: 4, label: "北斗学院の成績票に合わせて、英語を先頭にしてください。数学はその次です。", current: true, role: "typeSomething",
    });
    expect(choices("severalWritten", 6)[4]).toBe(">5[x] 2 回目の最高点");
  });

  it("reads the same in the vim editor mode, which names other hints while an answer is being written", () => {
    for (const scene of ["vimWritten", "vimWritten30"]) {
      for (const step of [0, 1, 2]) expect(read(scene, step), `${scene} ${step}`).toEqual(read("written", step));
    }
    expect(read("vimWrittenNarrow", 2).options).toEqual(read("written", 2).options);
    expect(read("vimLeaveWritten", 3)).toEqual(read("leaveWritten", 3));
    askDialogs.vimSeveralWritten.steps.slice(0, -1).forEach((_, step) => {
      expect(read("vimSeveralWritten", step), `${step}`).toEqual(read("severalWritten", step));
    });
    expect(read("vimSeveralFirst", 6)).toMatchObject({ kind: "tabbed", header: "足す列", multiSelect: true });
    expect(choices("vimSeveralFirst", 6).slice(4)).toEqual([">5[x] 2 回目の最高点", " - Next"]);
    // Its input box names the mode as well.
    for (const { rows } of askDialogs.vimStopped.steps) expect(scanAskQuestion(rows)).toBeNull();
  });

  it("takes the question for the same one while it is being answered", () => {
    const same = (scene: string, from: number, to: number) => {
      for (let step = from; step <= to; step += 1) {
        expect(screenContentKey(read(scene, step)), `${scene} ${step}`).toBe(screenContentKey(read(scene, from)));
      }
    };
    same("written", 0, 2);
    same("severalWritten", 0, 7);
    same("severalFirst", 0, 6);
    same("vimWritten", 0, 2);
    same("vimSeveralFirst", 0, 7);
    expect(screenContentKey(read("four", 1))).not.toBe(screenContentKey(read("four", 0)));
  });

  it("does not read a dialog that a low terminal cuts short", () => {
    for (const scene of ["low", "lowNarrow", "lowSeveral", "lowReview"]) {
      askDialogs[scene].steps.forEach((step, at) => expect(scanAskQuestion(step.rows), `${scene} ${at}`).toBeNull());
    }
    // Four choices with one of them left out would read as three.
    const rows = rowsOf("written").map((row) => row.replace("  3. ", "\u2193 3. "));
    expect(scanAskQuestion(rows)).toBeNull();
  });

  it("does not read a dialog without its cursor, or with a second one", () => {
    const rows = rowsOf("written");
    expect(scanAskQuestion(rows)).not.toBeNull();
    expect(scanAskQuestion(rows.map((row) => row.replace("\u276F", " ")))).toBeNull();
    expect(scanAskQuestion(rows.map((row) => row.replace("  2. ", "\u276F 2. ")))).toBeNull();
    expect(scanAskQuestion(rowsOf("four", 4).map((row) => row.replace("\u276F", " ")))).toBeNull();
  });

  it("does not guess where a choice begins when what one says starts with a number", () => {
    const at = (first: string) => ["─".repeat(60), "Ask · 並び", "どちらにしますか？", "❯ 1. 今の並び", first, "2. 新しい並び", "英語が先頭です。",
      "3. Type something else", "↑/↓ to navigate · enter to select · esc to cancel"];
    expect(scanAskQuestion(at("国語が先頭です。"))?.options.map((option) => option.label)).toEqual(["今の並び", "新しい並び", OWN_ANSWER_PROMPT]);
    // Under the first choice only a "2." can be taken for the next one.
    expect(scanAskQuestion(at("1. 国語が先頭です。"))?.options[0].description).toBe("1. 国語が先頭です。");
    expect(scanAskQuestion(at("2. 国語が先頭です。"))).toBeNull();
    // Two cursors are never drawn, whatever the second one stands on.
    for (const second of ["❯ 1. 国語が先頭です。", "❯ Next", "❯ 国語"]) expect(scanAskQuestion(at(second))).toBeNull();
  });

  it("does not look past another dialog for the question over it", () => {
    // Nothing should leave a question behind, but the answer would go to the permission under it.
    expect(scanAskQuestion([...rowsOf("written"), ...rowsOf("permission")])).toBeNull();
    const narrow = rowsOf("permission").map((row) => row.replace(/tab to amend \u00B7 /, ""));
    expect(scanAskQuestion([...rowsOf("written"), ...narrow])).toBeNull();
  });

  it("does not take other screens for a question", () => {
    expect(scanAskQuestion(rowsOf("permission"))).toBeNull();
    for (const { steps } of Object.values(askDialogs)) {
      const { rows } = steps[steps.length - 1];
      if (rows[0].startsWith("\u23FA")) expect(scanAskQuestion(rows)).toBeNull();
    }
    // The dialog is the last thing on the screen while it waits.
    expect(scanAskQuestion([...rowsOf("written"), "⏺ 答えのとおりに直しました。"])).toBeNull();
  });
});

describe("a typed answer too long for its question to stay on the screen", () => {
  const line = "北斗学院の成績票に合わせて、英語を先頭にしてください。";
  const text = Array(40).fill(line).join("\n");

  it("is known by its end", () => {
    expect(scanAskQuestion(rowsOf("writtenLong", 2))).toBeNull();
    expect(endsWithTypedAnswer(rowsOf("writtenLong", 2), text)).toBe(true);
    expect(endsWithTypedAnswer(rowsOf("writtenLong", 2), `${text}\n`)).toBe(true);
    expect(endsWithTypedAnswer(rowsOf("writtenLong", 2), `${text}か`)).toBe(false);
    expect(endsWithTypedAnswer(rowsOf("writtenLong", 2), `先に。${text}`)).toBe(false);
    expect(scanAskQuestion(rowsOf("vimWrittenLong", 2))).toBeNull();
    expect(endsWithTypedAnswer(rowsOf("vimWrittenLong", 2), text)).toBe(true);
    expect(endsWithTypedAnswer(rowsOf("vimWrittenLong", 2), `${text}か`)).toBe(false);
  });

  it("is not seen where it has not been typed, or not all of it", () => {
    expect(endsWithTypedAnswer(rowsOf("writtenLong", 1), text)).toBe(false);
    expect(endsWithTypedAnswer(rowsOf("writtenLong", 3), text)).toBe(false);
    expect(endsWithTypedAnswer(rowsOf("written", 2), "数学を先頭にする")).toBe(true);
    expect(endsWithTypedAnswer(rowsOf("written", 2), "数学を先頭にするか")).toBe(false);
    expect(endsWithTypedAnswer(rowsOf("severalWritten", 7), "2 回目の最高点")).toBe(false);
    for (const scene of ["severalWritten", "vimSeveralWritten"]) {
      expect(endsWithTypedAnswer(rowsOf(scene, 6), "2 回目の最高点"), scene).toBe(true);
      expect(endsWithTypedAnswer(rowsOf(scene, 5), "2 回目の最高点"), scene).toBe(false);
    }
    for (const scene of ["vimWritten", "vimWrittenNarrow", "vimWritten30"]) {
      expect(endsWithTypedAnswer(rowsOf(scene, 2), "数学を先頭にする"), scene).toBe(true);
      expect(endsWithTypedAnswer(rowsOf(scene, 3), "数学を先頭にする"), scene).toBe(false);
    }
  });
});
