import { AI_PROVIDERS } from "../../lib/aiModels";

// ダッシュボード (全ワークスペース×全ペインの一覧) の文言。
// 用語は「ワークスペース > タブ > ペイン」(2026-08-11 確定)。
// 表示方針: 会話の正本は livebrief の意味イベント。生端末は小さな切替で確認し、
// 「裏」「観測外」のような断定表示は置かない (2026-08-12 段3)。
type PrimaryActionLabel = "openSession" | "answerQuestion" | "retryWorkItem" | "reviewConflict" | "raiseBudget" | "acknowledgeGoalReached";
type AttentionFactKindLabel = "pendingQuestion" | "queuedInput" | "noUpdate";
type AttentionKindLabel = "agentAsked" | "workStopped" | "reportsComplete" | "completionWithoutTests" | "budgetReached" | "outOfScopeWrite" | "conflictDetected" | "goalReached" | "nextItemReady" | "workOrderStalled" | "sessionBoardIncident";

export const dashboardStrings = {
  peerWindow: "別のウィンドウ",
  listOrder: "一覧の並び",
  listProjectRole: "案件・役割",
  listActivity: "作業状態",
  addedTabs: "追加",
  finishedChildren: (count: number) => "終わった子 " + count + "件",
  childAnswers: (count: number) => "このタブから始めた作業の要回答 " + count + "件",
  documentTab: "資料",
  launcherTab: "ランチャー",
  viewersInPlace: (name: string, documents: boolean, launchers: boolean) =>
    name + (/[a-z0-9]$/iu.test(name) ? " の" : "の") + (documents && launchers ? "資料とランチャー" : documents ? "資料" : "ランチャー"),
  dashboardTabNotFound: "そのタブを本体のダッシュボードで見つけられませんでした",
  buttonTitle: "ダッシュボード",
  panelAriaLabel: "ダッシュボード — 全タブ一覧",
  // 状態語 (resolveDisplayState の6値に対応)
  stateNeedsHuman: "要回答・要確認",
  stateNeedsAnswer: "要回答",
  stateNeedsReview: "要確認",
  stateError: "エラー",
  stateRunning: "作業中",
  stateNoUpdate: "出力なし",
  stateDone: "完了",
  stateTurnEnded: "返答終了",
  stateUnknown: "状態確認不能",
  stateIdle: "待機",
  stateStopped: "停止",
  delegatedTo: (label: string): string => `依頼元: ${label}`,
  backgroundWork: (count: number): string => `バックグラウンド作業 ${count}件`,
  lastActivityAgo: (min: number): string => `最後の動きから ${min}分`,
  modelResponseWait: "AI の応答待ち",
  noReplyYet: "まだ返事はありません",
  turnStateUnknown: "作業状態を確認中",
  collapsedDone: (n: number): string => `完了 ${n}件`,
  collapsedIdle: (n: number): string => `待機・未起動 ${n}件`,
  collapsedTitle: "クリックで展開",
  jumpButtonTitle: "このタブへ移動",
  myInstructionLabel: "私の指示",
  agentAskingLabel: "エージェントの質問",
  clearDoneButton: (n: number): string => `完了通知を既読にする ${n}`,
  countUnit: (n: number): string => `${n}件`,
  paneLocation: (tab: number | string, pane: number | string): string => `タブ${tab}-${pane}`,
  breadcrumb: (ws: string, tab: number | string, pane: number | string): string => `${ws} › タブ${tab}-${pane}`,
  elapsed: (min: number): string => (min < 60 ? `${min}分` : `${Math.floor(min / 60)}時間${min % 60}分`),
  // 停滞理由 (P5: 常時検知の3分類)
  stallNoOutput: "5分 出力なし",
  stallQueuedInput: "未送信の指示が残っている",
  stallPtyDead: "このタブの端末は終了しています",
  stallSince: (min: number): string => `最後の動きから${min}分`,
  stallQueuedPreviewLabel: "未送信テキスト",
  // フルスクリーンビュー (2026-08-11) / 2ペイン化 (2026-08-12)
  viewAriaLabel: "ダッシュボード — 全タブの概要",
  sessionListAriaLabel: "セッション一覧",
  sectionNeedsHuman: "要対応",
  sectionNeedsAnswer: "要回答",
  sectionNeedsReview: "要確認",
  sectionWorking: "作業中",
  sectionOther: "その他",
  sectionAllSessions: "全セッション",
  searchPlaceholder: "セッションを検索",
  askStripTitle: "質問",
  askStripAriaLabel: "未解決の質問",
  askStripEmpty: "なし — 全員動いています",
  watchTitle: "委譲の見守り",
  watchUnmeasured: "確認時刻の記録なし",
  watchRunning: "動作中",
  watchStopped: "停止",
  watchHidden: "ウィンドウ非表示のため停止",
  watchNotMain: "子ウィンドウのため停止",
  watchDisabled: "見守りがオフ",
  watchNotifyOff: "見守りの通知オフ",
  layoutMinimapTitle: "配置図",
  layoutMinimapCollapseTitle: "配置図を閉じる",
  layoutMinimapExpandTitle: "配置図を開く",
  layoutMinimapResizeTitle: "配置図の幅を変更",
  layoutMinimapResizeBlocked: "配置図の幅を変えるには、ウィンドウを広げてください",
  layoutMinimapAriaLabel: "ワークスペースのタブ配置図",
  watchLastTick: (value: string): string => `最終チェック ${value}`,
  watchNextTick: (value: string): string => `次回 ${value}`,
  watchDueIn: (minutes: number): string => `${minutes}分後`,
  watchJustNow: "たった今",
  watchAgo: (minutes: number): string => `${minutes}分前`,
  backToSession: "元の画面に戻る",
  agentFilterTitle: "エージェント",
  allWorkspaces: "全て",
  keyboardHint: "j/k 選択 · Enter 移動 · Tab 次の要対応 · / 検索 · Esc 戻る",
  markReadButton: "完了を既読",
  // 手動の完了マーク (状態を問わず個別カードを完了扱いにする。新しい動きがあれば自動で解除)
  markDoneButton: "完了にする",
  unmarkDoneButton: "完了を解除",
  markDoneTitle: "このセッションに確認済みの印を付け、完了として表示します。新しい動きがあれば印は自動で外れます",
  unmarkDoneTitle: "手動の完了マークを外す",
  manualDoneBadge: "確認済み",
  totalSummary: (panes: number, ws: number): string => `全${panes}タブ / ${ws}ワークスペース`,
  filteredSummary: (n: number, m: number): string => `絞り込み ${n} / 全 ${m}`,
  chatColumnLimitGroupLabel: "同時に開ける会話数",
  chatColumnLimitButtonLabel: (n: number): string => `会話を ${n} 件まで`,
  chatColumnCapLabel: (n: number): string => `${n}列まで`,
  chatColumnPin: "固定",
  chatColumnPinAriaLabel: "固定する",
  chatColumnUnpinAriaLabel: "固定を解除",
  chatColumnOpenBlocked: "全ての列が固定されています。固定を外すか上限を上げてください",
  listEmpty: "該当するセッションがありません",
  chatColumnsEmpty: "左の一覧から会話を選ぶと、ここに出ます",
  // ライブ要約 (LiveBrief) — 英語ハードコード全廃 (2026-08-12)
  liveBriefTitle: "ライブ要約",
  liveBriefTaskLabel: "目的",
  liveBriefActivityLabel: "実行中",
  liveBriefCheckpointLabel: "確認済み",
  liveBriefQuestionLabel: "質問",
  // 介入結果 (intervene.rs の InterventionResult 7種に対応)
  interventionConfirmed: "送信を会話ログで確認しました",
  interventionConflict: "回答先が変わったため送信していません",
  interventionBusy: "この質問に回答を送信中です",
  interventionWritten: "回答を端末に送りました。入力が完了したかはまだ確認できません。自動では再送しません",
  interventionRejected: (reason: string): string => `送っていません: ${reason}`,
  interventionReason: (code: string): string => {
    if (code === "target_missing") return "質問の対象を特定できませんでした";
    if (code === "transport") return "内部通信に失敗しました";
    if (code === "screen_list") return "選択肢から選ぶ質問です。質問カードか端末で答えてください";
    if (code === "agent_identity") return "このタブの会話を確かめられません。端末で答えてください";
    if (code === "reply_contains_control_character") return "質問への返事は 1 行で送ってください。改行やタブを消すと送れます";
    if (code === "reply_too_large") return "返事が長すぎます。短くするか、ファイルに保存して場所を伝えてください";
    if (code === "empty_reply") return "返事が空です";
    if (code === "foreground_agent_ownership") return "この端末で動いているエージェントを確かめられませんでした。端末で答えてください";
    return code;
  },
  interventionIndeterminate: "どこまで入力できたか端末で確認してください。自動では再送しません",
  interventionUnconfirmed: "端末に回答を入力しましたが、会話ログでは確認できず、質問が残っています。自動では再送しません",
  // テレメトリの健全性 (TelemetryHealth)
  telemetryUnlinked: "セッションの履歴がまだ結び付いていません",
  telemetryUnavailable: "履歴を読み取れません（記録が見つからない、複数ある、大きすぎるなど）",
  lastCheckedAgo: (min: number): string => `最終確認 ${min}分前`,
  noUpdateFor: (min: number): string => `更新なし ${min}分`,
  recommendedBadge: "推奨",
  otherFreeText: "その他 (自由入力)…",
  numberKeyHint: "1 / 2 / 3 キーでも選択",
  askQuestionSubmit: "送る",
  askQuestionNext: "次へ",
  askQuestionReview: "この答えで送りますか？",
  askQuestionUnanswered: "未回答",
  askQuestionAnswered: "回答済み",
  askQuestionWritten: "端末に書きかけの答え",
  askQuestionChangeInTerminal: "端末で直す",
  askQuestionSending: "送信中",
  askQuestionUseTerminal: "端末で回答してください。",
  approvalWaits: "許可の確認が出ています",
  questionWaits: "質問が出ています",
  answerInTerminal: "端末で答える",
  otherAnswerInTerminal: "ほかの答えを端末で書く",
  askQuestionTabProgress: (step: number, total: number): string => `${step} / ${total}`,
  askQuestionStopReason: (code: string): string => {
    if (code === "superseded_launch") return "エージェントが起動し直されたため、前の質問には送っていません";
    if (code === "timed_out") return "回答を入力しましたが、端末の画面が変わりません。端末で確認してください";
    if (code === "already_answered") return "この質問にはすでに回答を送っています。画面が変わらないときは端末で確認してください";
    if (code === "typed_in_terminal") return "端末に別の答えが書かれているため、送っていません。端末で確認してください";
    if (code === "unconfirmed_text") return "書いた文が端末に入ったか確かめられず、送信を止めました。端末で確認してください";
    if (code === "busy") return "この質問に回答を送信中です";
    if (code === "stale_question") return "質問が変わったため入力を止めました。一部はすでに入力された可能性があります";
    if (code === "null_scan") return "質問を読み取れず、入力を止めました。一部はすでに入力された可能性があります";
    if (code === "attention_mismatch") return "回答待ちの状態が変わり、入力を止めました。一部はすでに入力された可能性があります";
    if (code === "session_revision_mismatch") return "送信先の状態が変わり、入力を止めました。一部は入力済みの可能性があるため、端末で確認してください";
    if (code === "target_disappeared") return "回答先のタブが見つからず、入力を止めました。それまでの入力は届いている可能性があります";
    if (code === "unchanged_screen") return "画面の変化を確認できず、続きの入力を止めました。直前の入力は届いている可能性があります";
    if (code === "read_failure") return "端末を読み取れず、入力を止めました。一部はすでに入力された可能性があります";
    if (code === "transport") return "通信に失敗しました。途中まで入力されている可能性があります。端末で確認してください";
    if (code === "ambiguous") return "端末の状態を確認できず、入力を止めました。一部はすでに入力された可能性があります";
    if (code === "undiscovered_tab") return "未表示の質問には送っていません";
    if (code === "needs_confirmation") return "次の質問が出ています";
    return code;
  },
  // チャット (ChatTranscript)
  // 読み込み失敗と「本当に空」を区別する (2026-08-17 FB)。理由の詳細は telemetryUnlinked / telemetryUnavailable を併記
  chatUnavailable: "会話の記録を読み込めていません",
  recordUnsupported: "このエージェントの会話の記録には対応していません。端末で確認してください",
  chatAriaLabel: "会話ログ (整形表示)",
  // Web ペイン (ChatGPT などのページ) をダッシュボードで読むときの行。
  webTranscriptSource: "ページから読み取り",
  webTranscriptFetchedAt: (clock: string): string => `取得 ${clock}`,
  webTranscriptLoading: "ページを読み取り中",
  webTranscriptRefresh: "読み直す",
  webTranscriptEmpty: "このページにまだ会話がありません",
  webTranscriptSignedOut: "サインインしていません",
  webTranscriptGenerating: "ページで返答を作成中",
  webTranscriptTruncated: "読み取り上限のため、ページの内容を一部省いています",
  chatRoleUser: "私",
  chatRoleAgent: "エージェント",
  toolOutputEncodingNote: "文字コードが合わず、記録の時点で読めなくなった字があります。",
  userTurnNavAriaLabel: (n: number, total: number): string => `自分の指示 ${n}/${total}`,
  userTurnPrevAriaLabel: "前の指示へ",
  userTurnNextAriaLabel: "次の指示へ（最後なら最新へ）",
  // 端末 tail
  terminalTailTitle: "画面の末尾 40行",
  terminalNoChat: "この端末には会話がありません",
  fallbackTitle: "端末で確認できた情報",
  fallbackHint: "端末を開くと元の出力を確認できます",
  // v2: 終了・未起動 (断定しない事実表示)
  telemetryEnded: "エージェントは終了しました。記録は残っています",
  stateNotStarted: "未起動",
  notStartedDetail: "このタブの端末からは、まだ出力が届いていません。元の画面でこのタブを開いてください",
  // v2: 常設コンポーザ (ReplyComposer)
  composerPlaceholder: "ここに指示をタイプ",
  composerSend: "送信 ⏎",
  composerAriaLabel: "選択中のタブに指示を入力",
  composerTargetUnknown: "送信先を確認できないため、書きかけの文を送れません",
  composerNotStarted: "今は送信できません。元の画面でこのタブを開いてください",
  composerWebPane: "Web ページには送信できません。ページを開いて入力してください",
  composerBlockedByAskQuestion: "質問カードで回答するまで通常の指示は送信できません",
  sendConfirmedOnScreen: "送信を確認しました",
  sendUnverified: "端末に入力が届いたか、画面で確認できませんでした",
  sendUnverifiedTargetUnmounted: "端末に入力しましたが、送信先の画面を読み取れませんでした",
  sendSubmitUnconfirmed: "本文を入力して Enter を送りましたが、送信結果を確認できませんでした。自動では再送しません",
  sendFailedBeforeWrite: "送信前にエラーが起きたため、送っていません",
  composerMessageSending: "送信中",
  composerMessageSent: "送信済み",
  composerMessageFailed: "送信に失敗しました",
  composerRetry: "再送",
  composerRetryRouteChanged: "送信先の状態が変わったため再送できません",
  // 段6b: 構造化 @メンションによる決定的な宛先指定。
  mentionTokensAriaLabel: "指定した宛先",
  mentionMenuAriaLabel: "メンション候補",
  mentionNoMatches: "一致する宛先がありません",
  removeMention: (label: string): string => `@${label} を外す`,
  statusTemplatesAriaLabel: "定型質問",
  statusTemplateWhat: "これ何してたっけ？",
  statusTemplateGoal: "ゴールと残りは？",
  dispatchPreview: (count: number): string => `${count}件へ送ります`,
  dispatchInvalidTargets: "宛先が消えたか、作業中の宛先がありません。送信していません",
  dispatchPending: "送信を確認中",
  dispatchConfirmed: "送信を確認",
  dispatchUnconfirmed: "届いたか未確認（自動再送なし）",
  dispatchFailed: "送信前に失敗 (再送できます)",
  dispatchBlocked: "送信していません",
  dispatchTargetMissing: "対象が消えたか別のセッションに置き換わりました",
  dispatchResultsAriaLabel: "宛先ごとの送信結果",
  dispatchResults: (count: number): string => `${count}件の送信結果`,
  dispatchRetryFailed: (count: number, includesBlocked = false): string =>
    includesBlocked ? `送れていない ${count}件を送る` : `失敗した ${count}件だけ再送`,
  questionGuardConflict: "質問が更新されたため送信していません。もう一度「その他」を選んでください",
  dispatchMode: (kind: "plain" | "status-request" | "answer-forward" | "continue"): string => {
    if (kind === "status-request") return "定型質問";
    if (kind === "answer-forward") return "質問への回答";
    if (kind === "continue") return "次の一手";
    return "通常の指示";
  },
  // AI案 (NextActionSuggestions) の失敗表示 — 無言で消さない (2026-08-17 FB)
  aiSuggestionFailed: "AI案を作れませんでした",
  aiSuggestionFailureReason: (code: string): string => {
    if (code === "ai_disabled") return "AI機能がオフです";
    if (code === "cli_not_found") return "選んだ AI のコマンドが見つかりません";
    if (code === "cli_failed") return "選んだ AI のコマンドを実行できませんでした";
    if (code === "model_unavailable") return "モデルを選び直してください";
    if (code === "invalid_output") return "AI の応答を解釈できませんでした";
    if (code === "timeout") return "応答が時間内に返りませんでした";
    if (code === "provider_model_mismatch") return "「作業の補助と自動化」の「返信案」で、使う AI に合うモデルを選んでください";
    if (code === "duplicate_request") return "同じ依頼が処理中です";
    if (code === "no_context") return "会話の記録がまだ無いため案を作れません";
    return "原因を特定できませんでした";
  },
  // 次の一手 v2 — 選択中チャット専用の AI 提案 (2026-08-20)。
  // 文言はここに集約し、NextActionSuggestions 側は非 ASCII を持たない (委譲先の文字化け防止)。
  nextActionAriaLabel: "次の一手",
  nextActionLoading: "次の一手を用意中… (会話を読んでいます)",
  nextActionRetry: "作り直す",
  // 案 1 (2026-11-06): 読み込んだあとは 1 行。先頭の提案と「ほか N 件」だけを出し、残りは上に開く面へ。
  nextActionMoreCount: (count: number): string => `ほか ${count} 件`,
  nextActionMoreDetail: "詳細",
  nextActionMorePanelLabel: "次の一手の続き",
  nextActionRecommended: "推奨",
  nextActionSendPreviewTitle: "送る全文",
  nextActionSendConfirm: "この内容を送る",
  nextActionSendCancel: "戻る",
  nextActionFailed: (reason: string): string => `AI案を作れませんでした: ${reason}`,
  // パスリンクの操作 (DashboardLinkedText) — 失敗は無言にせず日本語で見える化 (2026-08-20)
  pathActionOpenDefault: "既定のアプリで開く",
  pathActionReveal: "ファイルの場所を表示",
  pathActionFailed: (reason: string): string => `開けませんでした: ${reason}`,
  copyReply: "返事をコピー",
  replyCopied: "コピーしました",
  replyCopyFailed: "返事をコピーできませんでした",
  /** Without a count while the start of that work is not loaded. */
  progressReports: (count: number | null): string => count === null ? "途中の報告" : `途中の報告 ${count} 件`,
  repliedAt: (clock: string): string => `${clock} の返事`,
  readWholeMessage: "全文を表示",
  readingRest: "続きを読み込んでいます",
  restUnreadable: "続きを読み込めませんでした",
  readRestAgain: "もう一度読み込む",
  findingEarlier: "前の会話を探しています",
  stopFinding: "止める",
  reopenRecord: "もう一度開く",
  madeFilesTitle: (count: number): string => `できた物 ${count} 件`,
  madeFilesReveal: "フォルダを開く",
  madeFilesMore: (count: number): string => `ほか ${count} 件`,
  // 「機械信号」「機械」は実装都合の語なので画面には出さない (2026-08-15 FB)。
  previewColumnTitle: "プレビュー",
  attentionNavHint: "質問や未送信の入力、出力が途切れたタブなどを表示します。数字は一覧で回答待ちかエラーになっているタブの数です",
  attentionRailIcon: "気",
  sessionListCollapse: "◀ 畳む",
  sessionListExpand: "▶",
  sessionListCollapseTitle: "一覧を閉じる",
  sessionListExpandTitle: "一覧を開く",
  attentionTitle: "気づき",
  // 事実カード (2026-09-16)。観測できたことと経過だけを書き、どうするかは書かない。
  attentionFactOpen: "このセッションを開く",
  attentionFactKindLabel: (kind: AttentionFactKindLabel, minutes: number | null): string => {
    if (kind === "pendingQuestion") return "質問";
    if (kind === "queuedInput") return "未送信の指示が残っている";
    return minutes === null ? "出力なし" : `${dashboardStrings.elapsed(minutes)} 出力なし`;
  },
  attentionWhyNow: "今知らせる理由",
  attentionImpact: "影響",
  attentionEvidence: "根拠",
  attentionReplyRoute: "返す先",
  attentionResolution: "解消の条件",
  attentionNoReplyRoute: "返答は不要です",
  attentionReplyToSession: "このセッションへ返します",
  attentionReplyToContract: "この実行契約へ返します",
  attentionResolveByAcknowledgement: "確認したときに解消します",
  attentionResolveWhenFinished: "実行が終わると解消します",
  attentionResolveWhenChanged: "状態が変わると解消します",
  attentionActionSucceeded: "操作しました",
  attentionActionFailed: "操作できませんでした",
  attentionActionLabel: (kind: PrimaryActionLabel): string => {
    if (kind === "answerQuestion") return "開いて答える";
    if (kind === "retryWorkItem") return "再試行";
    if (kind === "reviewConflict") return "該当のタブを開く";
    if (kind === "raiseBudget") return "該当のタブを開く";
    if (kind === "acknowledgeGoalReached") return "完了を確認";
    return "開く";
  },
  attentionKindLabel: (kind: AttentionKindLabel): string => {
    if (kind === "agentAsked") return "回答待ち";
    if (kind === "workStopped") return "停止を検知";
    if (kind === "reportsComplete") return "報告がそろいました";
    if (kind === "completionWithoutTests") return "確認が残っています";
    if (kind === "budgetReached") return "起動・計画変更の上限";
    if (kind === "outOfScopeWrite") return "範囲外に変更あり";
    if (kind === "conflictDetected") return "食い違いを検知";
    if (kind === "goalReached") return "完了条件を満たしました";
    if (kind === "nextItemReady") return "次の作業を始められます";
    if (kind === "sessionBoardIncident") return "調整事項";
    return "対応をまとめました";
  },
  // 段1: 実行契約カード
  contractTitle: "実行契約",
  contractAriaLabel: "実行契約",
  contractAfterGoAriaLabel: "GO 後の実行契約",
  contractAiPlan: "指示と宛先から計画案を作ります",
  contractMachineNumbers: "素材の取得状況を件数で示します",
  contractBeforeGo: "下書きと素材の取得状況を先に保存します。「GO」を押すと、作業をまとめるセッションが起動します",
  contractPurpose: "目的",
  contractMaterials: "素材",
  contractExecution: "実行",
  contractReferenceLabel: "参照位置",
  contractWrite: "書込み",
  contractCompletion: "完了条件",
  contractCoverage: "取得状況",
  contractRoleMaterial: "素材",
  contractRoleWork: "作業",
  contractRoleIntegrator: "統合役",
  contractRoleReview: "レビュー",
  contractRoleCaret: "▾",
  contractRoleMenuFor: (label: string): string => `@${label} の役割を選ぶ`,
  contractNewSession: "新規セッション 1",
  contractExecutionDetail: (agent: string): string => `${agent} で起動します`,
  contractReference: (label: string, eventId: string): string => `${label}:#${eventId}`,
  contractReferenceSeparator: " ｜ ",
  contractReferencePending: "確認中",
  contractReferenceRefreshing: "役割の変更に合わせて、素材をどこまで読み取ったか確認しています",
  contractWriteTarget: "この作業専用のフォルダ",
  contractWriteUnavailable: "この場所では専用の作業フォルダを用意できません",
  contractWritePending: "作業先を確認中",
  contractWriteRefreshing: "役割の変更に合わせて、作業先を確認しています",
  contractBranchProtection: "(本ブランチには触りません)",
  contractCoverageSummary: (target: number, acquired: number, missing: number, failed: number): string => `対象${target} ｜ 取得${acquired} ｜ 未取得${missing}${failed ? ` ｜ 失敗${failed}` : ""}`,
  contractPromptSummary: "統合役に渡す指示のプレビュー",
  contractPromptPending: "確認中",
  contractNoSourceSend: "素材セッションには何も送りません",
  contractFix: "直す",
  contractCancel: "やめる",
  contractGo: "GO — 1セッション起動",
  contractMissingIntegrator: "作業をまとめる「統合役」を1つ選んでください",
  contractMultipleIntegrators: "統合役が複数あります。1つに絞ってください",
  contractMissingSources: "まだ取り込めていない素材があるため、「GO」で開始できません",
  contractWorkingDirectoryUnavailable: "選択中のセッションの作業フォルダを確認できません",
  contractPreparing: "計画を確認中です",
  contractRefreshing: "変更した役割で計画を作り直しています",
  contractOperationFailed: "計画を確認できませんでした",
  contractRepositoryUnavailable: "選択中の作業フォルダはリポジトリではありません",
  contractSourceAcquisitionFailed: "素材を取得できていません",
  contractAlreadyStarted: "すでに開始済みのため、新しいセッションは起動していません",
  contractCorrectionHint: "セッション名を押して役割を選び直してください",
  contractPlanSealed: "計画v1 · 確定済み",
  contractRunSources: "素材の取り込み",
  contractRunSourcesAcquired: (count: number): string => `${count}件を取得済み`,
  contractRunSourcesPartial: "一部を取得できていません",
  contractRunSession: "統合用セッション",
  contractLaunchPending: "セッションの起動待ちです",
  contractLaunchChecking: "起動結果を確認中です",
  contractLaunchDelivered: "起動済み",
  contractLaunchFailed: "起動失敗",
  contractLaunchUnknown: "まだ分かりません",
  contractLaunchFailureUnknown: "起動に失敗した理由を確認できませんでした",
  contractLaunchFailureFrontend: "セッションを起動できませんでした",
  contractRetryLaunch: "もう一度起動する",
  contractDismissRunning: "表示を閉じる",
  contractHiddenPath: "非表示の場所",
  contractSourceNameUnknown: "名前を確認できない素材",
  contractPromptSnapshotUnavailable: "素材の記録を取得できませんでした",
  contractPromptTelemetryUnavailable: "セッションの状況を取得できませんでした",
  contractPromptStatusUnavailable: "状況を取得できませんでした",
  contractRunTests: "統合テスト",
  contractRunUnknown: "まだ分かりません",
  contractRunMerge: "本ブランチへの反映",
  contractHumanApprovalRequired: "人の承認が必要",
  futureSchemaUnsavedQuitPrompt: "新しい形式の設定ファイルを検出したため、この起動中の変更は保存されません。終了しますか？",
} as const;

export const tabGroupingStrings = {
  buttonLabel: "タブ再配置",
  buttonBusy: "再配置を分析中…",
  panelAriaLabel: "タブ再配置",
  title: "タブ再配置",
  stepCompare: "1. 案を比較",
  stepEdit: "2. 内容を編集",
  stepConfirm: "3. 適用前に確認",
  analyzing: "全ワークスペースを分析しています…",
  // Each stage names what is happening, so the elapsed seconds read as
  // "still working on this" rather than "nothing is happening". Repeating
  // "分析しています" after the stage would just say the same thing twice.
  analysisStage: (stage: "scanning" | "judging" | "validating" | "retrying"): string => ({
    scanning: "各ワークスペースのタブを確認中",
    judging: "配置を判定中",
    validating: "結果を検証中",
    retrying: "もう一度判定中",
  })[stage],
  analysisProgress: (
    stage: "scanning" | "judging" | "validating" | "retrying",
    seconds: number,
  ): string => `${tabGroupingStrings.analysisStage(stage)}… ${seconds}秒`,
  analysisBackground: "AI案を作成しています。表示中の案はそのまま編集できます",
  analysisSlowHint: "10秒を超えました。AI案を待たずに、表示中の案を編集・適用できます。",
  analysisSlowNoPlanHint: "10秒を超えています。AI案はまだ完成していません。",
  analysisDuration: (seconds: number): string => `AI案の作成: ${seconds}秒`,
  analysisTimingDetail: (scan: number, judge: number, validation: number): string =>
    `画面取得 ${scan}秒 / AI応答 ${judge}秒 / 検証 ${validation}秒`,
  judgeReadyAfterWait: "AI案ができました。「AI案に切り替える」で確認できます。",
  judgeReadyKeepingCurrent: "AI の案ができました。編集中の案を残しています。「AI案に切り替える」で確認できます。",
  judgeFailedKeepingCurrent: "AI の案を取得できませんでした。表示中の案は引き続き編集・確認できます。",
  showReadyPlans: "AI案に切り替える",
  showReadyPlansHint: "現在の編集内容を置き換えて、生成済みのAI案を表示します",
  analysisDetails: "応答の詳細を表示",
  partialPlans: "一部の案を使えませんでした。有効な案を表示しています。",
  localPlanWhileJudging: "作業フォルダとタブの起動元から作成した案です。このまま編集・適用できます。",
  analyzeAgain: "再分析する",
  analyzed: "分析完了",
  unassignedTitle: "未分類（移動しません）",
  moveToUnassigned: "移動せず残す",
  applyZeroMoves: "動かすタブがありません",
  warningsTitle: "警告",
  close: "閉じる",
  empty: "再配置できる生きたターミナルがありません",
  comparisonInsufficient: "案を1件作成しました。このまま編集・確認できます。",
  strategyProject: "案件",
  strategyRole: "役割",
  strategyMinimal: "移動最小",
  strategyMixed: "複合",
  strategyActiveWatch: "稼働中だけ",
  strategyMainSessions: "メインだけ",
  strategyAttribute: "属性でまとめる",
  attributeAnalysisNote: (enabled: boolean, provider: string, model: string): string => enabled
    ? `${AI_PROVIDERS.find((entry) => entry.id === provider)?.label ?? provider}（${model}）に仮番号・題名・ラベル・作業フォルダ・案件名と登録情報を送ります。端末の表示内容は送りません。`
    : "AI がオフのため、特定できた案件と登録情報をもとに配置案を作ります。",
  strategyAttributeDescription: "案件別にタブをまとめ、タブの少ない案件は仕事の種類（編集・制作、アプリ・開発、整理・事務）が近いものを2〜3件ずつまとめます。既存のワークスペース名は変わりません。AIがオンなら案件を分類します。Jevもオンなら、別案の役割判定用にタブ名・題名・フォルダ・エージェントの種類・ワークスペースと親子関係をOpenRouter経由で送ります。",
  strategyActiveWatchDescription: "次の返事待ちが出るまで見張るタブだけ",
  strategyMainSessionsDescription: "いま主に相手にしている2〜3本だけ",
  presetLabel: "まとめ方",
  presetRecommended: "おすすめ",
  presetKind: "種類ごと",
  kindCapacity: "1 つのワークスペースに並べる数",
  kindFewer: "減らす",
  kindMore: "増やす",
  kindPaneWidth: (n: number): string => `1 つの幅 約 ${n} 字`,
  kindRows: "段",
  kindRowsOption: (n: number): string => `${n} 段`,
  kindTotal: (before: number, after: number): string => `ワークスペース ${before} → ${after}`,
  kindPlanCount: (n: number): string => `ワークスペース ${n}`,
  kindCloses: (launchers: number, workspaces: number): string => {
    const parts = [launchers ? `空の起動メニュー ${launchers} 個` : "", workspaces ? `ワークスペース ${workspaces} つ` : ""]
      .filter(Boolean);
    return parts.length ? `閉じる: ${parts.join("・")}` : "";
  },
  kindOtherWindows: (n: number): string => `ほかのウィンドウに ${n} 個`,
  discardOnClose: "編集した内容を捨てて閉じますか？",
  backToProposal: "今回の案に戻る",
  kindSaveFailed: "数と段を記憶できませんでした。今回は選んだ設定で分けています",
  kindSessionsFailed: "動いている端末を確認できませんでした。もう一度「適用」を押してください",
  kindDraftChanged: "起動メニューに書きかけがあります。「再分析する」で案を作り直してください",
  kindDiscardEdits: "編集した内容を捨てて、分け直しますか？",
  kindStatus: (time: string): string => `種類ごとの案・${time}`,
  kindAsking: "案件の決まっていないタブを AI に聞いています。このまま編集・適用できます",
  kindAskFailed: "AI に聞けなかったので、分かる案件だけで分けています。もう一度聞くには「再分析する」を押してください",
  kindNoTabs: "並べ直すタブがありません",
  kindUndoExpired: "並びが変わったので、元に戻せません",
  presetRecommendedDescription: "案件・役割・移動の少なさから案を比較",
  presetPlanWhileJudging: "表示中の案は現在の状態から組んだものです。このまま編集・適用できます。",
  movedCount: (n: number): string => `移動 ${n}`,
  newWorkspaceCount: (n: number): string => `新規ワークスペース ${n}`,
  keptCount: (n: number): string => `現状維持 ${n}`,
  warningCount: (n: number): string => `警告 ${n}`,
  showCurrent: "現在を表示",
  showAfter: "適用後を表示",
  adopt: "採用",
  defer: "保留",
  deferredHint: "現状位置に残します",
  changeDestination: "変更",
  destinationCurrent: "今の場所に残す",
  destinationExisting: "既存ワークスペースへ合流",
  destinationNew: "新しいワークスペース",
  newGroup: "＋新しいグループ",
  moveSelected: "移動先…",
  selectedTabs: (n: number): string => `${n}件を選択中`,
  paneRoleMother: "母艦",
  paneRoleWorker: "作業",
  paneRoleReview: "レビュー",
  paneRoleMixed: "混在",
  paneRoleUnspecified: "未指定",
  confirmCurrent: "現在",
  confirmAfter: "適用後",
  confirmDiff: "差分",
  confirmSideBySide: "並べて見る",
  sideBySideLegend: "線は、同じワークスペース内の移動も含め、タブの移動元と移動先を結びます。色は移動先のワークスペースを示します。タブをクリックすると線を固定できます",
  sideBySideDiffCount: (crossCount: number, withinCount: number): string => (
    withinCount === 0
      ? `移動 ${crossCount}件（すべて別ワークスペースへ）`
      : `移動 ${crossCount + withinCount}件（別ワークスペースへ ${crossCount}件・同じワークスペース内 ${withinCount}件）`
  ),
  moveBadgeColumns: (fromColumn: number, toColumn: number): string => `表示場所${fromColumn}→${toColumn}`,
  moveBadgePanes: (fromPaneTitle: string, toPaneTitle: string): string => `${fromPaneTitle} → ${toPaneTitle}`,
  moveBadgeAriaLabel: (label: string, detail: string): string => `${label} は同じワークスペース内で移動します（${detail}）`,
  lineageChild: (parentName: string): string => `${parentName} から起動`,
  lineageOrphan: "起動元のタブは残っていません",
  sideBySideGroupAriaLabel: (side: string): string => `${side}の配置図。矢印キーで項目間を移動し、Enterで移動線の表示を固定できます`,
  liveChipAriaDescription: (status: string, age: string | null): string => (
    age ? `${status}・最終出力から${age}` : status
  ),
  sideBySideMoveAriaDescription: (fromWorkspaceName: string, toWorkspaceName: string): string => (
    `${fromWorkspaceName} から ${toWorkspaceName} へ`
  ),
  sideBySideNoMoves: "移動するタブはありません",
  apply: "適用",
  applying: "適用しています…",
  applyBlocked: "状態が変わったため適用できません。差分を確認して編集に戻ってください。",
  applyPlanChanged: "確認後に再配置案が変更されました。もう一度確認してください。",
  applyInvalidInput: "適用内容を確認できませんでした。編集に戻って内容を見直してください。",
  applyMismatch: "適用結果が想定と一致しなかったため元に戻しました。",
  applySchemaIncompatible: "保存形式が更新されたため適用できません。アプリを再起動してください。",
  applyOperationInProgress: "別のタブ再配置が進行中です。終わってからもう一度お試しください。",
  prepareFailed: "再配置の内容を確認できませんでした。",
  ticketInvalidated: "配置が変わりました。適用する前に、もう一度内容を確認してください。",
  emptyWorkspaces: (n: number): string => `適用すると、空になるワークスペースを${n}個閉じます。`,
  inspectEmpty: "確認する",
  emptyWorkspaceBadge: "タブなし",
  newBadge: "新規",
  undoApplied: (n: number): string => `再配置を適用しました — ${n}タブ移動`,
  undo: "元に戻す",
  undoRestored: "再配置を元に戻しました",
  undoReview: "変更内容を見る",
  undoExpired: "その後レイアウトが変更されたため元に戻せません",
  undoMissing: "戻せる再配置がありません",
  undoRestoreFailed: "元に戻せませんでした。現在の配置を確認してください。",
  undoPostFailed: "再配置は元に戻しましたが、保存処理を完了できませんでした。現在の配置を確認してください。",
  headCounts: (tabs: number, workspaces: number): string => `${tabs}タブ / ${workspaces}ワークスペース`,
  planEditing: (title: string): string => `${title} を編集中`,
  toEdit: "この案を編集",
  confirmPlan: "この案で確認",
  editPlan: "内容を編集",
  changedOnly: "変更分だけ表示",
  editMapLegend: "タブを選んで、右の配置図で移動先の表示場所をクリックします",
  keepTrayHint: "ここへ入れたタブは現在の位置に残ります",
  emptyGroupDropHint: "タブをここへ戻すと、元の配置を復元します",
  dragGhostCount: (count: number): string => `${count}件`,
  dragCancelAnnounce: "移動を取り消しました",
  dragNoopAnnounce: "移動先が同じため変更しませんでした",
  dragTargetGoneAnnounce: "移動先が見つからないため取り消しました",
  dropPickerHint: "矢印キーで移動先を選び、Enter で確定、Esc で中断します",
  dragCancelHint: "ドラッグ中に Esc を押すと中断できます",
  moveAnnounce: (count: number, destination: string): string => `${count}件を${destination}へ移動しました`,
  keepAnnounce: (count: number): string => `${count}件を現在の位置に残しました`,
  dispositionLabel: (title: string) => `${title}の扱い`,
  dispositionReorganize: "再配置する",
  dispositionKeep: "現状維持",
  stateMoved: "移動",
  stateKept: "現状維持",
  stateUnassigned: "未分類",
  editSummary: (moved: number, kept: number, unassigned: number) => `${moved}タブ移動 / ${kept}タブ現状維持 / ${unassigned}タブ未分類`,
  dropTargetLabel: (workspaceName: string, paneTitle: string) => `${workspaceName} の ${paneTitle} へ移動`,
  dropDestinationLabel: (workspaceName: string, paneTitle: string) => `${workspaceName} の ${paneTitle}`,
  retryPrepare: "もう一度確認する",
  durabilityPending: "保存中です。アプリを終了しないでください。",
  goConfirm: "適用前に確認",
  backToCompare: "案の比較へ戻る",
  backToEdit: "編集へ戻る",
  planMoveNote: (n: number): string => `この案で ${n}タブ移動`,
  unassignedCount: (n: number): string => `未分類 ${n}`,
  previewLegend: "青=移動するタブ / 黄=未分類のタブ / 破線=新しいワークスペース",
  adoptSwitchLabel: (title: string): string => `${title}を採用する`,
  groupAdoptedMeta: (n: number): string => `新規ワークスペース・${n}タブ`,
  destinationHeading: (name: string): string => `移動先: ${name}`,
  selectHint: "タブをクリックで選択",
  columnLabel: (n: number): string => `列${n}`,
  emptyColumn: "（空）",
  fromWorkspace: (name: string): string => `${name}から`,
  excludeToCurrent: "除外して現状維持",
  confirmSummary: (moved: number, created: number, kept: number): string => `${moved}タブを移動 / ${created}個のワークスペースを作成 / ${kept}タブは現状維持`,
  confirmSummaryNote: "「適用」の後、次に配置を変えるまでは「元に戻す」で元の配置に戻せます。",
  newGroupTitle: "新しいグループ",
  stepsAriaLabel: "手順",
  tabCount: (n: number): string => `${n}タブ`,
  statusPoisoned: "元の配置に戻せたか確認できないため、タブ再配置を停止しました。端末は引き続き使えます。今の配置は保存されません。作業内容を確認してアプリを再起動すると、最後に正常に保存した配置に戻ります。",
  statusCopyDiagnostics: "診断情報をコピー",
  statusInspectLayout: "現在の配置を確認",
  statusRestartApp: "アプリを再起動",
  statusRestartUnconfirmed: "再起動の準備ができませんでした。少し待ってから「アプリを再起動」を押してください。",
  statusRestartFailed: "再起動できませんでした。もう一度「アプリを再起動」を押してください。",
  statusDurabilityWarning: "再配置は適用されましたが、ディスクへの保存を確認できません。アプリを終了せず、再保存を待ってください。",
  unnamedTab: "無名タブ",
  undoEdit: "元に戻す (編集)",
  resetToAiPlan: "編集前の案に戻す",
  renameLabel: "名前を編集",
  liveLegendWithParentRef: "●は作業中 / ◐は要回答 / ✓は要確認・完了 / ✗はエラー・途中で停止・利用上限 / 数字は最終出力からの経過 / ↑は起動元",
  liveParentRef: (parentName: string, parentWorkspaceName: string | null): string => (
    parentWorkspaceName ? `↑${parentWorkspaceName}/${parentName}` : `↑${parentName}`
  ),
  liveParentRefAriaLabel: (parentName: string, parentWorkspaceName: string | null): string => (
    parentWorkspaceName
      ? `${parentWorkspaceName}の${parentName}から起動`
      : `${parentName}から起動`
  ),
} as const;
