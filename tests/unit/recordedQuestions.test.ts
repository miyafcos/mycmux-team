import { describe, expect, it } from "vitest";
import { askedQuestions, endsWithOpenQuestion, omitPendingQuestion, questionAnswers, recordedAnswer } from "../../src/components/dashboard/conversationRows";
import type { ArchiveItem } from "../../src/lib/livebrief";

const LINES = "集計表の並びを決めてください。\n\n今の集計表は国語が先頭です。";
const RECORDED = `${LINES.replace(/\n/g, "\u2028")}\n今の集計表\n北斗学院\n\n科目はどの順に並べますか？\n五十音\n配点`;
const asks = (text = RECORDED) => ({ occurrenceId: "ask", kind: "question", callId: "call", text, timestamp: 1 }) as ArchiveItem;
const result = (text: string) => ({ occurrenceId: "result", kind: "toolResult", callId: "call", text, timestamp: 2 }) as ArchiveItem;

describe("questions as the record has them", () => {
  it("keeps the lines of a question apart from its choices", () => {
    expect(askedQuestions(RECORDED)).toEqual([
      { question: LINES, options: ["今の集計表", "北斗学院"] },
      { question: "科目はどの順に並べますか？", options: ["五十音", "配点"] },
    ]);
  });

  it("are left to the card while it asks one of them, lists the answers, or is about to come", () => {
    const said = { occurrenceId: "said", kind: "user", callId: null, text: "続けて", timestamp: 0 } as ArchiveItem;
    const left = (prompt: string | null, rows = [said, asks()], answers = questionAnswers(rows)) =>
      omitPendingQuestion([...rows], answers, prompt, null).map(row => row.occurrenceId);
    // The card can write the lines of the question in another way.
    expect(left("集計表の並びを決めてください。 今の集計表は国語が先頭です。")).toEqual(["said"]);
    expect(left("科目はどの順に並べますか？")).toEqual(["said"]);
    expect(left("")).toEqual(["said"]);
    expect(left(null)).toEqual(["said"]);
    expect(left("ほかの質問ですか？")).toEqual(["said", "ask"]);
    // One that has its answer stays, and so does one the person has written past.
    expect(left(null, [said, asks(), result("The user doesn't want to proceed with this tool use.")])).toEqual(["said", "ask", "result"]);
    expect(left(null, [asks(), said])).toEqual(["ask", "said"]);
  });

  it("are open until they have an answer, or the reply is stopped", () => {
    const open = (...rows: ArchiveItem[]) => endsWithOpenQuestion(rows, questionAnswers(rows));
    const row = (kind: ArchiveItem["kind"]) => ({ occurrenceId: kind, kind, callId: null, text: "", timestamp: 3 }) as ArchiveItem;
    expect(open(asks())).toBe(true);
    expect(open(asks(), row("assistant"))).toBe(true);
    expect(open(asks(), result("はい"))).toBe(false);
    expect(open(asks(), row("boundary"))).toBe(false);
    expect(open(asks(), row("user"))).toBe(false);
  });
});

// The sentences are the ones Claude Code 2.1.358 gives back; the last two are from earlier versions.
describe("the answer in the result of a question", () => {
  const chosen = (pairs: string) => `Your questions have been answered: ${pairs}. You can now continue with these answers in mind.`;
  const typed = (pairs: string) => `The user answered: ${pairs}. Read the answers carefully — they may request clarification, changes, or `
    + "that you not proceed — and follow what they actually say.";

  it("is what was chosen or typed for each question", () => {
    const first = `"${LINES}"`, second = "\"科目はどの順に並べますか？\"";
    const read = (text: string) => questionAnswers([asks(), result(text)]).get("ask");
    expect(read(chosen(`${first}="北斗学院", ${second}="五十音"`))).toEqual({ text: "北斗学院\n五十音", timestamp: 2 });
    expect(read(typed(`${first}="数学を先頭にする\n英語はその次", ${second}="配点"`))?.text).toBe("数学を先頭にする\n英語はその次\n配点");
    expect(read(typed(`${first}="平均点, 2 回目の最高点", ${second}="配点"`))?.text).toBe("平均点, 2 回目の最高点\n配点");
    expect(read(typed(`${first}="北斗学院" notes: 数学を先頭にする`))?.text).toBe("北斗学院\n未回答");
    expect(read(chosen(`${first}=""英語" を先頭", ${second}="五十音"`))?.text).toBe("\"英語\" を先頭\n五十音");
    expect(read("The user doesn't want to proceed with this tool use.")).toBeNull();
  });

  it("belongs to its question, whatever the other answers say", () => {
    const asked = "先頭は？\n国語\n\n次は？\n数学\n\n最後は？\n英語";
    const read = (...said: string[]) => recordedAnswer(asked, typed(["先頭は？", "次は？", "最後は？"].map((question, at) => `"${question}"="${said[at]}"`).join(", ")));
    expect(read("国語", "数学", "英語")).toBe("国語\n数学\n英語");
    // An answer can quote a question that comes later, or end like the sentence.
    expect(read("\"最後は？\"=\"英語\" の次", "数学", "理科")).toBe("\"最後は？\"=\"英語\" の次\n数学\n理科");
    expect(read("\"国語\", \"数学\". That is all", "数学", "英語")).toBe("\"国語\", \"数学\". That is all\n数学\n英語");
    // Several can be sent with one of them left open.
    expect(recordedAnswer(asked, chosen("\"先頭は？\"=\"国語\", \"最後は？\"=\"英語\""))).toBe("国語\n未回答\n英語");
  });

  it("is put in the order Codex asked in, by the names of the questions", () => {
    const text = "先頭は？\n国語\n\n次は？\n数学";
    const said = "{\"answers\":{\"second\":{\"answers\":[\"数学\"]},\"first\":{\"answers\":[\"国語\"]}}}";
    expect(recordedAnswer(text, said, ["first", "second"])).toBe("国語\n数学");
    expect(recordedAnswer(text, said, ["first", "skipped", "second"])).toBe("国語\n未回答\n数学");
    expect(recordedAnswer(text, "{\"answers\":{\"first\":{\"answers\":[]}}}", ["first", "second"])).toBeNull();
    const rows = [{ ...asks(text), tool: "request_user_input", target: "first\nsecond" } as ArchiveItem, result(said)];
    expect(questionAnswers(rows).get("ask")?.text).toBe("国語\n数学");
  });

  it("is read from earlier versions and from Codex too", () => {
    const asked = "続けますか？\nはい\nいいえ";
    expect(recordedAnswer(asked, "User has answered your questions: \"続けますか？\"=\"はい\" selected preview:\n| 表 |. You can now continue with the user's answers in mind."))
      .toBe("はい");
    expect(recordedAnswer(asked, "User has answered your questions: \"続けますか？\"=\"いいえ\" user notes: 明日. You can now continue with the user's answers in mind."))
      .toBe("いいえ");
    expect(recordedAnswer(asked, "{\"answers\":{\"go\":{\"answers\":[\"はい\",\"明日\"]}}}")).toBe("はい\n明日");
  });
});
