// キーボードショートカット画面の文言。
// 画面全体が英語のまま残っていて、行の名前だけが 38 件中 7 件だけ日本語という
// 状態だった。文言はここに集約し、行の名前は KEYBINDING_DEFINITIONS 側が持つ。
export const keybindingStrings = {
  title: "キーボードショートカット",
  restoreDefaults: "すべて初期設定に戻す",
  done: "閉じる",
  reset: "戻す",
  cancel: "やめる",
  none: "使わない",
  pressKeys: "キーを押す…",
  jump: "番号のワークスペースへ",
  clash: (names: readonly string[]) => `${names.map((name) => `「${name}」`).join("")}と重なっている`,
} as const;
