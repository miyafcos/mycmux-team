// ランチャーペインの文言 (2026-09-04)。
// LauncherPane.tsx 側は非 ASCII を持たず、文言はここに集約する
// (委譲先の文字化け防止・webPaneStrings / terminalPaneStrings と同じ方針)。
const unlistedNames = (services: readonly ("grok" | "agy")[]): string =>
  services.map((service) => (service === "grok" ? "Grok" : "agy")).join("・");

export const launcherStrings = {
  // 打っても打たなくても選べる、が S2 の狙い。
  searchPlaceholder: "入力で検索 / 一覧から選択",
  launch: "新規に起動",
  terminal: "端末",
  browser: "ブラウザ",
  runInTerminal: (command: string) => `端末で実行: ${command}`,
  commandSingleLine: "改行や制御文字は使えません。1 行で入力してください。",
  commandTooLong: "入力は 4,096 文字までにしてください",
  web: "Web",
  dev: "開発",
  anken: "案件",
  showAll: (total: number) => `すべて (${total})`,
  collapse: "たたむ",
  // セクションの壁が消えたことを明示する (S4)。
  flatCount: (count: number) => `フォルダと履歴 ${count} 件`,
  noMatch: (query: string) => `「${query}」に一致なし`,
  // model / effort は delegation のティア運用が依存しているので必ず残す (§6.3)。
  specTooltip: (label: string) => `${label} のモデル・effort を選ぶ (Tab / Shift+Enter)`,
  specKeyHint: (hasModelChoices: boolean, multi = false) => [
    "←→ 選ぶ", "↑↓ Tab 行", ...(multi ? ["Space 選択・解除"] : []), ...(hasModelChoices ? ["F2 手入力"] : []), "Enter 起動", "Esc 戻る",
  ],
  accountLabel: "アカウント",
  accountLoading: "アカウントの一覧を読み込んでいます…",
  accountReadFailed: "アカウントの一覧を読めませんでした",
  accountManagement: "アカウント管理でタブ用に登録",
  accountManagementFailed: "アカウント管理を開けませんでした。",
  accountClaudeLimitations: "このタブでは Remote Control・Claude in Chrome・ファイルの添付など、claude.ai へのサインインが要る機能は使えません",
  modelLabel: "モデル",
  modelDefault: "モデル (既定)",
  modelManual: "手入力…",
  modelUnavailable: (model: string) => `${model} はモデル候補から外れました。選び直してください。`,
  restoredAgyModelUnavailable: (model: string) => `保存されていた agy のモデル「${model}」は候補から外れたため、既定のモデルに戻しました。`,
  effortUnavailable: (effort: string) => `effort ${effort} は候補から外れました。選び直してください。`,
  effortLabel: "effort",
  subagentLabel: "サブエージェントの候補",
  subagentTooltip: "Claude がサブエージェントを起動するときに、仕事に合わせて選ぶモデルの候補",
  collabLabel: "併用",
  collabNone: "なし",
  collabSearching: "併用できる AI を探しています",
  collabCheckFailed: "併用できる AI を確認できませんでした",
  collabMissing: (tool: string) => tool + " が見つかりません",
  saveCombination: "この組み合わせを保存",
  savedCombinations: "よく使う組み合わせ",
  saveCombinationHint: "よく使う組み合わせは「この組み合わせを保存」でランチャーに出せます",
  combinationName: "組み合わせの名前",
  combinationNameLength: "名前を 1〜24 文字で入力してください",
  combinationSaveFailed: "メインウィンドウで組み合わせを保存できませんでした",
  combinationNameDuplicate: "同じ名前が使われています",
  resetInvalidFields: "読み取れなかった項目を既定に戻す",
  detectToolsAgain: "併用する道具を再検出",
  combinationUnavailable: "現在の候補にない項目があります。選び直してください",
  combinationDelete: (name: string) => "「" + name + "」を削除",
  hybridLaunchTooltip: "Claude Code の画面で GPT を使う。併用とは別",
  save: "保存",
  effortDefault: "effort (既定)",
  // チップとして並べるときは「既定」だけで足りる (見出しが直前にある)。
  specDefault: "既定",
  launchButton: "起動",
  cancel: "やめる",
  cwdUnset: "(起動先は既定)",
  changeCwd: "変更",
  changeCwdTooltip: "起動先を変える (開発・案件をすべて開く)",
  resume: "続きから",
  resumeLoading: "履歴を読み込み中…",
  resumeEmpty: "再開できるセッションがありません",
  // 取得に失敗したときは 0 件と言い切らない (2026-09-17)。
  // Mac で一覧が空だったのは履歴が無かったからではなく読めなかったからで、
  // 同じ文言だったので原因にたどり着けなかった。理由は次の行に添える。
  resumeFailed: "履歴を読めませんでした",
  resumeCheckFailed: "会話を確認できませんでした。もう一度選んでください。",
  resumeWrongAccount: "アカウントが違うため開けません。使うアカウントのタブで会話を選んでください。",
  resumeTabWithoutAgent: "この会話は、前に出たタブにあります。AI が動いていないときは、そのタブを閉じてから、もう一度選んでください。",
  resumeSettingsUnreadable:
    "保存済みの設定を読めなかったため、画面に表示中の設定を使います。",
  continuePreview: "直前の会話を再開",
  // The last-conversation shortcut remains available even without individual rows.
  listScopeContinueRows: (services: readonly ("grok" | "agy")[]) => `${unlistedNames(services)} の会話は一覧に出ません。直前の会話は上の行から再開できます。`,
  listScopeNotListed: (services: readonly ("grok" | "agy")[]) => `${unlistedNames(services)} の会話はこの一覧に出ません。`,
  listScopeContinueElsewhere: (services: readonly ("grok" | "agy")[]) =>
    `${unlistedNames(services)} の会話はこの一覧に出ません。直前の会話はランチャータブの「続きから」で再開できます。`,
  listScopeAccount: "アカウントを指定したタブの会話は出ません",
  // セクションに登録が無いとき (2026-09-05)。候補の件数は Phase 2 で足す。
  dirEmpty: "登録なし —",
  dirEmptyAction: "設定で登録",
  dirEmptyTooltip: "設定 → 起動メニューと再開 を開く",
  // 候補があるときだけ件数を添える (Phase 2)。
  dirEmptyCandidates: (n: number) => `(候補 ${n} 件)`,
  // 右端に収まる長さで。日付より「どれくらい前か」の方が探しやすい。
  relativeWhen: (iso: string, now: number = Date.now()): string => {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return "";
    const minutes = Math.floor((now - at) / 60000);
    if (minutes < 1) return "たった今";
    if (minutes < 60) return `${minutes}分前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}時間前`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "昨日";
    if (days < 7) return `${days}日前`;
    return `${Math.floor(days / 7)}週間前`;
  },
} as const;
