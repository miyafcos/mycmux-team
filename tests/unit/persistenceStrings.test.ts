import { expect, it } from "vitest";
import { persistenceStrings } from "../../src/lib/persistenceStrings";

it.each([
  ["unsupportedSchema", `保存データの形式（バージョン 999）に対応していません。この起動中の変更は保存されず、元の data.json はそのままです。`, () => persistenceStrings.unsupportedSchema(999)],
  ["hydrationFailed", "保存データを読み込めなかったため、今回は保存を停止しました。この起動中のワークスペースの変更は保存されません。", () => persistenceStrings.hydrationFailed],
  ["unsupportedPlatform", "この環境では data.json を安全に保存できないため、この起動中は保存を停止しました。元の data.json は変更していません。", () => persistenceStrings.unsupportedPlatform],
  ["invalidPayloadSchema", `書き込もうとしたデータの形式（バージョン 999）が合いません。この起動中の変更は保存されず、元の data.json はそのままです。`, () => persistenceStrings.invalidPayloadSchema(999)],
  ["unsavedQuit", "ワークスペースを保存できていません。保存せずに終了しますか？", () => persistenceStrings.unsavedQuit],
] as const)("preserves the approved %s diagnostic", (_key, expected, actual) => {
  expect(actual()).toBe(expected);
});
