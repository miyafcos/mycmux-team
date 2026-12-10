export const tearoutStrings = {
  dashboardMainUnavailable: "本体の窓が開いていないため、ダッシュボードを開けません",
  close: "このウィンドウのタブを閉じる",
  closeHint: "このウィンドウのセッションを終了します。戻すには、閉じる前にタブか上部のバーを戻したいウィンドウのタブ欄へドラッグしてください。",
  failed: "ウィンドウを操作できませんでした。もう一度お試しください。",
  windowTitle: (count: number): string => `タブ ${count} 個`,
} as const;
