export const updateStrings = {
  available: (version: string) => `v${version} に更新できます`,
  heading: "mycmux を更新",
  versions: (currentVersion: string, version: string) => `v${currentVersion} → v${version}`,
  warning: "更新すると mycmux を再起動します。タブは開き直されますが、動いている作業は止まります。入力欄の書きかけは消えます。保存していない資料の変更がある場合は、破棄するかどうかを確認します。",
  discardQuestion: (restartOnly: boolean) =>
    `すべてのウィンドウで、保存していない資料の変更を破棄して${restartOnly ? "再起動" : "更新"}しますか？\n変更を残すには、各ウィンドウで資料を保存してからもう一度お試しください。`,
  draftsUnconfirmed: "すべてのウィンドウで資料の保存状態を確認できませんでした。資料を確認してからもう一度お試しください。",
  draftsChanged: (installed: boolean) =>
    `確認後に資料が編集されたため、${installed ? "再起動" : "更新"}を見送りました。資料を確認してからもう一度お試しください。`,
  install: "更新して再起動",
  later: "あとで",
  downloading: (version: string) => `v${version} を取得しています…`,
  installError: "更新できませんでした。時間をおいてもう一度押してください。",
  restartPending: (version: string) => `v${version} の更新は完了しました。もう一度押すと再起動します。`,
  checking: "更新を確認中...",
  latest: "最新版です",
  checkError: "更新の確認に失敗しました",
  restarting: (version: string) => `v${version} を再起動しています…`,
  developmentSkipped: "開発中のため自動更新をスキップしました",
  unavailable: "このウィンドウでは更新を確認できません",
  recentlyChecked: "直近で確認済みです",
};
