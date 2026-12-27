const explanations: Record<string,string> = {
  unlinked:"会話の記録はまだ関連付けられていません", recordMissing:"この会話の記録はまだ見つかりません",
  permissionDenied:"この会話の記録を読み取れません", ambiguousSource:"同じ会話の記録が複数あり、開けません",
  identityMismatch:"この会話の記録だと確認できませんでした", sourceChanged:"記録が変更されました。表示中の内容を保持しています",
  cursorExpired:"この位置から続きを読めません。履歴に「もう一度開く」が表示されたら押してください", bindingChanged:"以前の会話を表示しています。新しい発言の表示は停止しています",
  readerBusy:"記録の読み取りが混み合っています。少し待ってからもう一度お試しください", unsupportedAgent:"この種類のエージェントは会話履歴の表示に対応していません",
  locatingRecord:"この会話の記録を探しています", incompleteRecord:"記録の書き込みが終わるのを待っています",
  contextPending:"会話の記録を読み込んでいます", searching:"前の会話を検索しています", targetMissing:"指定した発言は記録に見つかりませんでした",
  searchPaused:"検索を一時停止しました。再試行できます", selectionPaused:"選択を解除すると検索できます",
  ambiguousTarget:"該当する発言が複数あり、移動先を特定できません",
  anchorPaused:"読んでいる位置を保つため、読み込みを止めました。別のページまでスクロールしてから、もう一度お試しください",
};
export const explain = (code: string): string => explanations[code]??"会話を読み取れませんでした。再試行できます";
