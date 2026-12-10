export const persistenceStrings = {
  unsupportedSchema: (schemaVersion: number): string => `保存データの形式（バージョン ${schemaVersion}）に対応していません。この起動中の変更は保存されず、元の data.json はそのままです。`,
  hydrationFailed: "保存データを読み込めなかったため、今回は保存を停止しました。この起動中のワークスペースの変更は保存されません。",
  unsupportedPlatform: "この環境では data.json を安全に保存できないため、この起動中は保存を停止しました。元の data.json は変更していません。",
  invalidPayloadSchema: (schemaVersion: number): string => `書き込もうとしたデータの形式（バージョン ${schemaVersion}）が合いません。この起動中の変更は保存されず、元の data.json はそのままです。`,
  unsavedQuit: "ワークスペースを保存できていません。保存せずに終了しますか？",
  openWindowFailed: "新しいウィンドウを開けませんでした。",
  detachedWindowFallback: (count: number): string =>
    `前回のウィンドウを開けなかったため、ワークスペース ${count} 件をこのウィンドウに戻しました。`,
} as const;
