// 設定 →「使うサービス」と、サービスの表示・非表示が効く画面の文言 (2026-10-16)。
// 文言はここに集約する (launcherTabStrings.ts と同じ方針 — 委譲先の文字化け防止)。
// サービス名そのもの (Claude Code・Codex など) は AGENT_CATALOG の label を使い、ここには持たない。
export const agentServiceVisibilityStrings = {
  tabLabel: "使うサービス",
  heading: "使うサービス（すべての場所）",

  // 各サービスの行の右に出す、この PC での見つかり方
  detected: "この PC で見つかりました",
  notDetected: "この PC では見つかりません",
  detecting: "確認中…",
  notChecked: "まだ確かめていません",
  detectFailed: "確認できませんでした",

  // エージェント設計で、表示できるサービスが 1 つも無いとき
  agentDesignNone: "表示するサービスがありません。設定の「アカウント・使用量」の「使うサービス」でオンにしてください。",

  // ふりかえり (AI ログ) の空の状態の文。names は表示中のサービス名 (例: ["Claude Code", "Codex"])
  ailogEmptyBody: (names: readonly string[]) =>
    `${names.length > 0 ? names.join("、") : "エージェント"} の記録を取り込むと、ここに集計が出ます。初回は数十秒かかります。`,
  // ふりかえりの「CLI」で分けるときの説明。names は表示中のサービス名 (例: ["Claude Code", "Codex"])
  ailogKindHint: (names: readonly string[]) => (names.length > 0 ? names.join(" / ") : "エージェントの種類"),
  // ふりかえりの集計の注記。names は表示中の対象サービス名、agy は agy を表示しているか
  ailogCoverage: (names: readonly string[], agy: boolean) => [
    names.length > 0 ? `集計と要約の対象は ${names.join("・")} の記録です。` : "",
    agy ? "Gemini (agy) は集計と要約の対象外です。" : "",
  ].join(""),
} as const;
