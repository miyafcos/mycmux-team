---
name: mycmux-collab
description: "Claude Code で codex・agy・grok を併用し、役割と利用枠を確かめて進める手順。別系統の独立した確かめや盲検が必要になった会話では、併用の印が無い場合も、着手前に開き直しを検討する。"
---

# Claude Code の併用

環境や作業中のスキルに道具の使い方が決まっている場合は、その決まりを優先します。

## 印を確かめる

Bash で `printenv MYCMUX_COLLAB`、PowerShell で `$env:MYCMUX_COLLAB` を読みます。変数がある会話では、その値に並ぶ道具だけを使います。道具の印は順に `CODEX_COLLAB=1`、`AGY_COLLAB=1`、`GROK_COLLAB=1` です。変数が無い会話に限り、利用者の既存の指示と `CODEX_COLLAB=1` を codex の印として使えます。

起動時の指示にある `MYCMUX_COLLAB=` の値を環境変数と照合します。食い違う場合は併用が効いていないことを伝え、続けるか開き直すかを人に委ねます。会話内の再開、圧縮、長い中断のあとに照合し直します。

## 着手時に役を決める

有効な道具ごとに「一次作成」「独立した確かめ」「両方」「担当なし」のいずれかを選び、最初の返事に 1 行で書きます。

- codex は原稿やコードの一次作成、または文字とコードの独立した確かめを担当します。
- agy は別系統の独立した確かめや、大きな PDF・画像・動画の読み取りを担当します。
- grok は Web・X にある新しい情報の調査や、別系統の独立した確かめを担当します。
- Claude は計画、依頼文の組み立て、工程の管理、実物との照合、結果の報告を担当します。

## 利用枠を測る

担当がある道具を呼ぶ前に、README の共通の解決順で mycmux の agent CLI を探し、使用率と戻る時刻を確かめます。codex は provider `codex`、agy は `gemini`、grok は `grok` です。`usage --provider grok --brief` が利用枠を取得できないときは「不明」と記録して作業を続けます。Gemini は手元の記録に基づくので、記録の古さも読みます。

- macOS: `python3 "<resolved-mycmux-agent-cli>" usage --provider <provider> --brief`
- Windows: `python "<resolved-mycmux-agent-cli>" usage --provider <provider> --brief`

枠が少ないときは、探索、やり直し、補助の二重検査、一次作成の順に道具の担当を減らします。必要な独立検査を優先し、枠が尽きたり道具が見つからなかったりした場合は省いた担当を最後に書きます。追加課金や利用口座の変更は人が決めます。

## 役に合わせてモデルを選ぶ

各道具の `MYCMUX_COLLAB_<TOOL>_MODELS` はカンマ区切りの候補です。一次作成は先頭、独立した確かめは別の候補を使う例を示します。候補が 1 つなら両方にそのモデルを使い、候補が空ならモデルの引数を省きます。effort は同じ道具の役に共通です。

```bash
call_peer() {
  local name="$1" path suffix
  shift
  if declare -F "$name" >/dev/null; then "$name" "$@"; return; fi
  path=$(type -P "$name") || path=""
  if [ -z "$path" ]; then
    case "${MSYSTEM:-}:$OSTYPE" in
      ?*:*|*:msys*|*:cygwin*)
        for suffix in .exe .com .cmd .bat; do path=$(type -P "$name$suffix") && break; done
        if [ -z "$path" ] && [ "$name" = codex ] && [ -f "$APPDATA/npm/codex.cmd" ]; then path="$APPDATA/npm/codex.cmd"; fi
        ;;
    esac
  fi
  if [ -z "$path" ] && [ "$name" = grok ]; then
    for path in "$HOME/.grok/bin/grok" "$HOME/.grok/bin/grok.exe"; do [ ! -x "$path" ] || break; done
  fi
  [ -n "$path" ] && [ -x "$path" ] || return 127
  "$path" "$@"
}
pick_model() {
  local -a models=()
  IFS=, read -r -a models <<< "$1"
  if [ "$2" = check ] && [ -n "${models[1]:-}" ]; then
    printf '%s' "${models[1]}"
  else
    printf '%s' "${models[0]:-}"
  fi
}
```

Bash を呼ぶたびに、この関数定義と使う道具の例を同じコマンドに入れ、役に合わせて `role=draft` または `role=check` を設定します。Claude 自身がサブエージェントを呼ぶときは、`MYCMUX_SUBAGENT_MODELS` に候補があれば、仕事の重さに合わせて 1 つを選び、呼び出しの `model` に指定します。

## codex を呼ぶ

```bash
codex_options=()
model=$(pick_model "${MYCMUX_COLLAB_CODEX_MODELS:-}" "$role")
if [ -n "$model" ]; then
  codex_options+=(-m "$model")
fi
if [ -n "${MYCMUX_COLLAB_CODEX_EFFORT:-}" ]; then
  codex_options+=(-c "model_reasoning_effort=$MYCMUX_COLLAB_CODEX_EFFORT")
fi
call_peer codex exec "${codex_options[@]}" -C "$work_dir" -o "$answer_path" "$task_prompt"
```

依頼文に目的、入力、出力先と形式、受け入れ条件、変更できる範囲を入れます。重い effort の `codex exec` は Claude Code の Bash ツールで背景実行を選び、完了を確認してから結果を読みます。短い呼び出しでも Bash ツールの既定の時間切れは約 2 分なので、必要な時間を指定します。

## agy を呼ぶ

```bash
agy_options=()
model=$(pick_model "${MYCMUX_COLLAB_AGY_MODELS:-}" "$role")
if [ -n "$model" ]; then
  agy_options+=(--model "$model")
fi
if [ -n "${MYCMUX_COLLAB_AGY_EFFORT:-}" ]; then
  agy_options+=(--effort "$MYCMUX_COLLAB_AGY_EFFORT")
fi
call_peer agy -p "$task_prompt" "${agy_options[@]}" --output-format text --print-timeout 120s
```

Bash ツールの時間切れは `--print-timeout` より長く設定します。時間がかかる場合は背景実行を選びます。対象のページ、範囲、確認したいことを具体的に伝え、agy の読み取りは Claude が実物と照合します。

## grok を呼ぶ

Bash ツールの時間切れは調査の量に合わせて長めに取ります。Web・X の調査では出典と日付を回答に含めます。

```bash
grok_options=()
model=$(pick_model "${MYCMUX_COLLAB_GROK_MODELS:-}" "$role")
if [ -n "$model" ]; then grok_options+=(-m "$model"); fi
if [ -n "${MYCMUX_COLLAB_GROK_EFFORT:-}" ]; then
  grok_options+=(--effort "$MYCMUX_COLLAB_GROK_EFFORT")
fi
call_peer grok -p "$task_prompt" "${grok_options[@]}" --output-format plain
```

## 盲検と食い違い

独立した確かめを担当する道具には、作成者の答えや指摘を見せず、同じ入力と受け入れ条件を渡します。両方を担当させるときは、独立した確認に新しい呼び出しを使い、作成時の回答を引き継がせません。結果が異なる箇所は実物や試験で確認し、判断が残る箇所を人に示します。個人情報や認証情報の扱いは作業場所の決まりに従います。公開、送付、納品の判断は人が行います。

## 終わりの確かめ

有効な道具ごとに、最初に決めた役を果たしたかを確認し、結果と使った根拠を報告します。省いた役には、枠不足、呼び出し失敗、道具が見つからないなどの理由を添えます。必須の独立した確かめが残った場合は、人に判断を求めます。

## 開き直し

印が無い会話で次のいずれかに当てはまる場合は、作る前に 1 回だけ併用での開き直しを提案します。

1. 作業中のスキルが codex を使う手順になっている。
2. 人から別モデルの独立した確かめや盲検を求められた。
3. 検査器、抜き出し器、レンダラー、レビューの関門など、見逃しや黙った欠けを生みうる仕組みを変える。
4. 納品・公開・取り消せない判断に使う成果物で、機械の検査で閉じない危うさがあり、人が全部を見直さない。

了承を得たら、同じ agent CLI で `spawn --target claude --collab codex --handoff-from-session <会話の UUID>` を実行します。使う道具は `--collab codex,agy,grok` のように指定します。人が今の会話で続けると決めた場合は、Claude で進め、省いた役を最後に報告します。
