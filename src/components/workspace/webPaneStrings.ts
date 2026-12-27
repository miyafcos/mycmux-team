// Web ペインの状態バーの文言 (2026-09-03)。
// TerminalPane / WebPaneStatusBar 側のハンドラは非 ASCII を持たず、文言はここに集約する
// (委譲先の文字化け防止・terminalPaneStrings と同じ方針)。
export const webPaneStrings = {
  linkBlocked: "このリンクは開けません。別のリンクを選んでください。",
  shortcutWaiting: "AI の応答待ちのため、この Web タブでは mycmux のショートカットを使えません。",
  operatorFocus: {
    timeout: "移動先のウィンドウから応答がありませんでした。もう一度押してください。",
    missing: "タブが見つかりません。すでに閉じたか、別のウィンドウにあります。",
    notTerminal: "端末のタブではないので、前に出しませんでした。",
    closing: "そのタブは閉じている途中なので、前に出しませんでした。",
    blocked: "いまは前に出せません。開いている画面を閉じてから、もう一度押してください。",
    automation: "AI の操作後は、この Web タブ内のボタンで端末を表示できません。Web タブを閉じて開き直すと使えます。",
  },
  // ログイン済みのときは何も出さない。出すのはサインアウト画面を掴んだときだけ。
  signedOut: (service: string) => `${service} にログインしていません。`,
  signInButton: "ログイン",
  // 一度きりであることを明示する。毎回出るなら不具合。
  signInHint: "別ウィンドウのログイン状態を同じ保存先のWebタブで共有します。",
  signInRunning: (service: string) =>
    `${service} のログイン用ウィンドウを開いています。ログインが終わったら閉じてください。`,
  signInFailed: "ログイン用ウィンドウを開けませんでした",
  reopening: "ログイン用ウィンドウを閉じたので、タブを開き直しています…",
} as const;
