import { withKey } from "../../lib/keybindings";

// タイトルバーの文言。
// 設定・最小化・最大化・閉じるの tooltip だけが英語で残っていて、
// 隣のワークスペース名や保存パネルは日本語という状態だった。
// ウィンドウ操作の 3 つは Windows でしか出ない (macOS は信号機ボタン)。
export const titleBarStrings = {
  settings: "設定",
  newWorkspaceAdvanced: "エージェントとモデルを選んでワークスペースを作成",
  newWorkspaceAdvancedAt: (shortcut: string) =>
    withKey("エージェントとモデルを選んでワークスペースを作成", shortcut),
  minimize: "最小化",
  maximize: "最大化",
  restore: "元のサイズに戻す",
  close: "閉じる",
} as const;
