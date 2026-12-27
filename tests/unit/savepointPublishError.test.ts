import { expect, it } from "vitest";
import { savepointPublishErrorMessage } from "../../src/components/online/onlineSavepoints";

it.each([
  "Session transcript new-tab.jsonl not found under C:/example/projects",
  "Session transcript with a user message not found",
])("explains when to save a new conversation without exposing its ID or path (case %#)", (error) => {
  expect(savepointPublishErrorMessage(error)).toBe(
    "保存する会話の記録が見つかりません。1 往復やり取りしてから保存してください。",
  );
});
