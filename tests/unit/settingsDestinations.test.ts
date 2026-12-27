import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Screens that were merged or renamed. No screen, notice, README, living
// document or bundled skill may still send the reader to one of them.
const OLD_DESTINATIONS = [
  /設定\s*[>＞→]\s*(AI(?! ?連携)|自動化|ランチャー)/,
  /設定の?「(AI(?! ?連携)|自動化|ランチャー)/,
  /「(AI|自動化)」を開く/,
  /ランチャーと再開/,
  /エージェント連携とスキル/,
  /AI判定後、確認せず/,
  /単価設定は/,
  // Services and agent hooks moved to the accounts screen.
  /起動メニューと再開[^\n]{0,8}使うサービス/,
  /設定(?:の「スキル」|(?:\s*[>＞→]\s*(?:連携とシステム\s*[>＞→]\s*)?「?スキル」?))[^\n]*(?:上に|hook|連携の状態|タブに状態を出す|で直せ)/i,
  /未登録の保存情報|詳しく調整|ターミナルの描画方式|通知サウンド|右下の通知/,
];

const RECORDS = ["docs/adr", "docs/plans", "docs/history"];

function files(path: string): string[] {
  // Do not even stat a restricted entry or descend into its directory.
  const parts = path.split(/[\\/]/);
  if (RECORDS.includes(path) || parts.some((part) =>
    /credentials|^\.env(?:\.|$)|^tokens$|^\.mycmux$|^auth\.json$|^id_(?:rsa|dsa|ecdsa|ed25519)|(?:private[-_]?key|秘密鍵)|\.(?:pem|key|p12|pfx|ppk)$/i.test(part)
  )) return [];
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return [];
  if (!stat.isDirectory()) return /\.(tsx?|rs|sh|md|ps1|html|json|txt)$/.test(path) ? [path] : [];
  return readdirSync(path).flatMap((name) => files(join(path, name).replace(/\\/g, "/")));
}

describe("old settings destinations", () => {
  it("skips restricted files and directories before any filesystem access", () => {
    // None exist: even a stat on one of these paths would throw.
    for (const path of [
      "absent/lib/scrubCredentials.ts", "absent/presend_credentials.rs", "absent/credentials/sample.json",
      "absent/fixtures/client_CREDENTIALS_snapshot.json", "absent/.env", "absent/.env.local",
      "absent/tokens", "absent/tokens/sub/value.json", "absent\\tokens\\value.txt", "absent/auth.json",
      "absent/.mycmux/local-token.json", "absent/id_ed25519", "absent/private-key.json", "absent/secret.pem",
    ]) expect(files(path), path).toEqual([]);
  });

  it("distinguishes old integration directions from installing skills", () => {
    for (const old of [
      "設定 → 連携とシステム → スキルの「Claude Code のスキル」の上に、hook の状態を表示",
      "設定 > スキルで連携の状態を確認", "設定の「スキル」で直せます", "未登録の保存情報",
      "詳しく調整", "ターミナルの描画方式", "通知サウンド", "右下の通知",
    ]) expect(OLD_DESTINATIONS.some((pattern) => pattern.test(old)), old).toBe(true);
    expect(OLD_DESTINATIONS.some((pattern) => pattern.test("設定 → 連携とシステム → スキル → Claude Code スキル → 導入"))).toBe(false);
  });

  it("are gone from screens, notices, the README, documents and bundled skills", () => {
    const searched = ["README.md", "docs", "skills", "src", "src-tauri/src"].flatMap(files);
    expect(searched).toContain("src/lib/codexHookNotice.ts");
    const found = searched.flatMap((path) => readFileSync(path, "utf8").split("\n")
      .filter((line) => OLD_DESTINATIONS.some((pattern) => pattern.test(line)))
      .map((line) => `${path}: ${line.trim().slice(0, 120)}`));
    expect(found).toEqual([]);
  });
});
