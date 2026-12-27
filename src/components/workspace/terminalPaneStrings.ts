import { conversationRecordProblems } from "../../lib/agentSessionConfig";
import { withKey } from "../../lib/keybindings";

// ターミナルペインのパスリンク操作の文言 (2026-08-20)。
// 失敗は英語の短文で握りつぶさず日本語で見える化する。文言はここに集約し、
// TerminalPane 側のハンドラは非 ASCII を持たない (委譲先の文字化け防止)。
export const terminalPaneStrings = {
  paneActions: "タブの操作",
  searchTerminal: "端末内を検索",
  searchConversationTitle: (shortcut: string) => withKey("会話履歴を検索", shortcut),
  searchTerminalTitle: (shortcut: string) => withKey("端末内を検索", shortcut),
  searchPlaceholder: "検索…",
  searchUnavailable: "実行中の端末タブで検索できます",
  reopenTab: "閉じたタブを開き直す",
  noClosedTab: "復元できる閉じたタブがありません",
  repaintDisplay: "このタブの表示を描き直す",
  reloadWindow: "この画面を読み直す",
  discardForReload: "保存できていない書きかけや変更が失われます。読み直しますか？",
  reloadFailed: "書きかけとタブの配置を確認できませんでした。少し待ってから、もう一度「この画面を読み直す」を押してください。",
  reloadCooldown: "前の読み直しから10秒たっていません。少し待ってから「この画面を読み直す」を押してください。",
  reloadChanged: "確認中に入力が変わりました。もう一度「この画面を読み直す」を押してください。",
  reloadLayoutFailed: "タブの配置を保存できませんでした。少し待ってから、もう一度「この画面を読み直す」を押してください。",
  reconnectPaused: "端末とのつなぎ直しを止めました。「つなぎ直す」を押してください",
  reconnect: "つなぎ直す",
  reconnectFailed: "端末につなぎ直せませんでした。少し待ってから「この画面を読み直す」を押してください。",
  displayRepainted: "タブの表示を描き直しました",
  displayRepaintFailed: "タブの表示を描き直せませんでした",
  displayRestoreUnavailable: "実行中の端末タブで使えます",
  automaticName: "名前はすでに自動設定です",
  openFailed: "開けませんでした",
  revealFailed: "ファイルの場所を表示できませんでした",
  // プレビューに失敗し、既定のアプリへのフォールバックも失敗したとき (別の障害面として区別する)
  previewFallbackFailed: "プレビューに失敗し、既定のアプリでも開けませんでした",
} as const;

export const closedTabsStrings = {
  ...conversationRecordProblems,
  title: "閉じたタブの一覧",
  empty: "閉じたタブはありません",
  open: "開く",
  close: "閉じる",
  noConversation: "会話は戻せません",
  terminal: "端末",
  from: {
    button: "閉じるボタン",
    key: "キー操作",
    sweep: "タブ掃除",
    command: "外部コマンド",
    window: "ウィンドウを閉じた",
  },
  busy: "終了処理中です。終了処理が終わってから「開く」を押してください。",
  silent: "別のウィンドウで開いたか確認できません。そちらを確かめてから「開く」を押してください。",
  failed: "タブを戻す場所を作れませんでした。通常のウィンドウで「開く」を押してください。",
  unsent: "控えを保存できませんでした。「開く」を押すと保存からやり直します。",
  unavailable: "控えを取得できませんでした。もう一度「開く」を押してください。",
  identity: "同じ会話を特定できません。開いているタブと登録アカウントを確認してから「開く」を押してください。",
  saveFailed: "戻したタブの配置を保存できませんでした。もう一度「開く」を押してください。",
  inUse: "別のウィンドウでタブを戻しています。そちらのウィンドウを確認してください。",
  readFailed: "控えを読み込めませんでした。一覧を開き直してください。",
} as const;

// タブのツールバーとペインの操作ボタンの tooltip (2026-09-10)。
// 同じ 1 本のツールバーに "Split right" と「セッションを複製」が並んでいて、
// ホバーするたび言語が入れ替わっていた。ショートカットは埋め込まず
// formatShortcutLabel で組む — mac は ⇧⌘↩ で、Ctrl とは書かれていない。
export const paneToolbarStrings = {
  newTab: "新しいタブを開く",
  splitRight: "右にタブを開く",
  splitDown: "下にタブを開く",
  splitRightAt: (shortcut: string) => withKey("右にタブを開く", shortcut),
  splitDownAt: (shortcut: string) => withKey("下にタブを開く", shortcut),
  zoomPane: "このタブだけ表示",
  restorePane: "元の表示に戻す",
  zoomPaneAt: (shortcut: string) => withKey("このタブだけ表示", shortcut),
  restorePaneAt: (shortcut: string) => withKey("元の表示に戻す", shortcut),
  openInDashboard: "ダッシュボードで開く",
  closePane: (behindCount: number) => behindCount > 0
    ? `この場所のタブ ${behindCount + 1} 個を閉じる`
    : "このタブを閉じる",
  closePaneWithHidden: (count: number) => `この場所のタブ ${count + 1} 個を閉じる`,
  reopenTerminals: "ターミナルのタブは全部開き直せる",
  lastPaneCloseUnavailable: "ワークスペースのタブをすべて閉じることはできません",
  duplicateSession: "セッションを複製",
  pinTab: "タブを並びの先頭に固定",
  unpinTab: "並びの先頭の固定を解除",
  pinnedTab: "並びの先頭に固定中のタブ",
  closeTab: "タブを閉じる",
  allTabs: "タブ一覧",
  allTabsAt: (position: string) => `タブ一覧 (${position})`,
} as const;

// ペイン (つまみ) を右クリック (⋮ 経由) したときのメニュー。
export const paneTabMenuStrings = {
  rename: "名前を変更",
  resetName: "名前を自動に戻す",
  renameByAi: "名前を付け直す",
  renaming: "名前を付けています",
  renameFailed: (reason: string) => `名前を付けられなかった: ${reason}`,
} as const;

export const toastStrings = {
  close: "閉じる",
} as const;

export const resumeStrings = {
  targetKind: "引き継ぎ先の種別",
  sessionKind: "履歴の種別",
} as const;
