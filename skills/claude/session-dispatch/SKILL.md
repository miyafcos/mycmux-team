---
name: session-dispatch
description: "母艦で受けた依頼を「母艦継続 / 新ペインの新鮮な Claude セッション / 並列N本」へ振り分け、\nspec 生成→mycmux spawn→台帳記録→完了回収→close-tab まで回す。mycmux 内\n(MYCMUX_TERM_PROGRAM=mycmux) 限定。"
metadata:
  triggers:
    - "新ペインでやって"
    - "分散して"
    - "並列で回して"
    - "別セッションで"
    - "セッション分けて"
    - "手が空いてるやつにやらせて"
  exclusions:
    - "git worktree の並列開発=bunshin"
  auto_apply: "素材投入型の重い独立依頼 / 章・科目単位で割れる一括作業 / 母艦のコンテキストが\n重いときの新規重タスク。"
---

# session-dispatch — セッション分散ディスパッチ (L1)
目的: コンテキスト限界に近づく前に、独立した重作業を新鮮なフルセッション (可視ペイン) へ流す。
`references/dispatch-operation-notes.md`

## 判定表 (依頼受領時に3秒で)
| 依頼の型 | 振り先 |
|---|---|
| Q&A・相談・判断・母艦も書いてよい仕事 (想定 30 分以内・利用者とやり取りしながら決まる文書・書式の体裁・日本語大量 Write。delegation.md)・skill/Git/MCP 操作 | 母艦のまま (2 段目以上は 段ごとの点検の決まりに従う) |
| 協働の指定 (`MYCMUX_COLLAB`。親から引き継いだ指定を含む) に codex があるか、利用者の今の指示で Codex を名指しした仕事で、下の行に当たらない物 (どちらも無ければ Codex に出さず、ほかの行に当たればその振り先、当たらなければ新ペイン claude・2026-12-11 `model-routing-current.md` の頭の節) | codex 委譲 |
| 素材投入型 (パスの一覧+検収/照合/修正反映) で現行作業と独立 | 新ペイン claude 1本 |
| 一括・複数単位の重い依頼 (章・学年・科目・工程・検証観点) | **分割設計** (references/decompose-guide.md) → 新ペイン並列 (席の数に上限は置かない)。納品物・作問・量産は分割案3〜5行を提示して GO / 内部作業は全自動+事後報告 |
| 母艦が重い (compact 接近・長大化) ときに来た新規の重依頼 | 新ペインへ。母艦は司令塔に徹する (母艦は案件・製品ごとに 1 本・会話を替えるときの付け替えは references/dispatch-guide.md) |
| 「どこまでやったっけ」系で、この先に重作業が続く | 母艦で現状整理 → 作業本体を spec 化して新ペイン |
| 軽い読み調査・その場の検証 | 母艦直 (サブエージェント・ペインにしない) |
| 素材大量の走査・分類・抽出 (MCP 不要) | 指定に codex が無く利用者の Codex の名指しも無いときは新ペイン claude (並列可)。どちらかあるときは codex ペイン (`gpt-6.3-astra` max を明示起動 `spawn-tab --no-activate -- powershell -NoLogo -NoExit -Command "codex --model gpt-6.3-astra -c model_reasoning_effort=max -c features.fast_mode=false"`。素の `spawn --target codex` は config.toml の既定で立ち、gpt-6.3-astra / max になるとは限らないので、委譲では使わない) |
| MCP 必須素材・日本語プロースの fan-out | Agent tool で model を明示 (実装・下書き = `'sonnet'` / レビュー・判断 = `'opus'` / 軽い検索・抽出 = `'haiku'`・2026-10-09〜。無指定は agent-model-guard hook が遮断) |

非 mycmux セッション (cron 等) では spawn 不可 → Agent tool / Workflow で代替する。

## 表示形態と寿命 (既定=裏ペイン。横のタブは利用者の指定か確認承認後のみ — 2026-08-11 裁定)
| 型 | 形態 | 完了時 |
|---|---|---|
| 自律完遂型 (機械検収コマンドを spec に書ける: 照合・変換・量産・調査・整備) | **裏ペイン** (--no-activate) | watcher が自動検収 PASS → **自動 close** |
| 対話往復が見込まれる (owner_judgment / 仕様が緩く ask 多発見込み) | **裏ペイン** (--no-activate)。往復は ask カードで回す | DONE/ask 消化後、親検収して close |
| 機械検収が書けない (成果物が意味判断) | 裏ペイン | DONE 通知→ペイン温存、親検収後に close |

- **可視 `--split` 横のタブはオプトイン制**。発動は2条件のみ: ①利用者の明示指定 (「横に出して」「見たい」「画面に出して」等) ②親が見せる価値ありと判断したら **AskUserQuestion で確認し承認を得てから**。親の独断で split しない。split 時も --no-activate は維持し、対話終了後に親が手動 close
- **`spawn-tab --detach` も `--split` と同格のオプトイン (既定禁止)** — 新しいタブに出る。長時間ジョブ保護はタブ閉じ前の確認ダイアログに任せる (2026-08-21 裁定・`--detach` 推奨は撤回)。CLI は暗黙に split しない: `--workspace/--anchor-pane/--direction` 単独・env 欠落はエラーで止まる (隣のタブへは落ちない)。応答 JSON の `placement` が `tab` であることを台帳に残す
- close は可逆: 子の全ログは `~/.claude/projects/` に常在し、resume パレットから復帰できる
- 自動 close の条件は「**親が spec に書いた機械検収が PASS**」のみ (子の DONE 自己申告では閉じない)

## 手順 (詳細・台帳スキーマ: references/dispatch-guide.md)
0. **WIP gate (spawn 前に必ず)**: `python ~/.claude/ops/ops_common.py list --asks` で pending の
   判断カードを確認。**pending ask が3件以上、または最古が実働10分超なら、人間判断を要し得る新規 dispatch を保留**
   (先にカードを利用者と消化する)。自律完遂型 (判断カードが出ない見込みの機械作業) は続行可
1. **spec 作成**: `~/.claude/dispatch/<YYMMDD>-<slug>/spec.md` を references/spec-template.md の型で書く。
   必須4点 (境界/完了条件/接続先/判断者) + DONE 契約 + **ask カード契約 (references/ask-card-contract.md)**。
   effort・モデルは `--prompt-file` の spawn では CLI から渡らず、子は既定の設定で立つ。spec の実行指定は記録として書き、実際の effort は子のヘッダーで確かめる (spec に深さを書いても思考量は変わらない)
2. **spawn**:
   `python <resolved-mycmux-agent-cli> spawn --target claude --prompt-file <spec> --label <slug> --cwd <作業フォルダ> --no-activate`
   — `spawn` と `spawn-tab` で Claude Code の新しい会話を始めると、既定では親の「併用する AI」(`MYCMUX_COLLAB`) だけを引き継ぐ。そのときは応答 JSON に `collabInherited: true` と `collab` が載る。モデル・許可の扱い・最初の依頼は引き継がない。子の指定を変えるときは `--collab codex,agy` のように明示し、利用者が「子では使わない」と言ったときは `--collab none` を付ける。spec の頭の「協働の指定」に子の指定 (無ければ「指定なし」) と、利用者の名指しがあれば原文と日時を写す (2026-12-11 `model-routing-current.md` の頭の節)。`--split` は利用者の指定 or AskUserQuestion 承認後のみ足す。spawn / spawn-tab はどちらも `--no-activate` を付け、`--activate` は付けない (前面を奪うと戻せない)。`~/.codex/hooks.json` が、作業に進んだ最後の Codex の席より新しいときは、量の席の前に 1 席で hook の信頼を通す (references/dispatch-guide.md「Codex の hook の信頼の画面」)。
   応答 JSON を台帳に記録
3. **台帳記録**: `scripts/dispatch_ledger.py append --slug <YYMMDD-名前> --status open --json '<spawn応答+dir/cwd/target>'` (target は起動した CLI: spawn の `--target`、ペインを手で立てたときは `codex` などの CLI 名。子の会話の記録を取り違えないために要る)
   (手書き `>>` 追記は禁止 — パス中の `\` で行が壊れる。slug は日付必須・キーは snake)
3a. **ゴールと会話 ID の記録**: この skill のコマンド例の `python3` は、macOS/Linux ではそのまま実行する。Windows PowerShell で `python3` が使えないときは `py -3` に読み替える (`"$HOME/..."` の引用と `-X utf8` はそのまま使える)。spawn の台帳記録直後、ゴールが分かっていれば `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" bind --slug <slug> --tab-session-id <tab_session_id> --goal-id <ゴールの ID>` を1回実行する。
   3b の watcher を起動してから、子の起動を画面か `status` で確かめ、spawn から60秒以上たってから `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" bind --slug <slug> --tab-session-id <tab_session_id> --find-session` を実行する。
   2回目で会話 ID が決まらなければ、回収した子の DONE に記載された会話の番号だけを `--agent-session-id <会話の番号>` で記録する。DONE が「不明」または番号が無い場合は記録を見送る。
   2回目で推して書いた番号 (`bound_by` が `codex-rollout`・`claude-transcript`) が DONE の番号と同じなら、同じ番号を `--agent-session-id` で渡して `given` の行を書く (ボードで確かになる)。
   終了値は `0` が記録または同値、`2` が記録なし、`3` が `goal_id` のみ追記。
   回収で確かめた成果物の正本 (ファイルの絶対パスか https の URL) を `--deliverable` で渡す (1 回 20 本・累計 200 本。同じ物は重ねて記録しない)。
3b. **watcher 起動 (自律完遂型は必須)**: spawn 直後に
   `python ~/.claude/skills/session-dispatch/scripts/dispatch_watch.py --slug <slug>` を
   **バックグラウンド実行** (Bash run_in_background)。DONE 検知→spec の機械検収→PASS なら
   close-tab+台帳更新まで watcher が勝手にやる (閉じは台帳の `close` と同じ道を通り、台帳に入ってから `DONE-VERIFIED-CLOSED`)。FAIL・TIMEOUT・TAB-GONE・`TAB-CLOSED-LEDGER-PENDING` (閉じたが台帳に入っていない・`--retry-ledger` で反映だけやり直す) は exit 非0 で通知が返る。終了値の一覧 (親のすること): `DONE-VERIFIED-CLOSE-UNKNOWN` (1・時間切れなら保留の印が残る。タブの一覧と台帳の印を確かめる)・`DONE-VERIFIED-CLOSE-UNCONFIRMED` (1・台帳と一覧を見て手で `close`)・`DONE-VERIFIED-STATE-CHANGED` (1・便の今の状態を確かめ、要れば watcher を起動し直す)・`DONE-SETTLED-ELSEWHERE` (closed 系 0・lost 2)・`DONE-VERIFIED-ALREADY-CLOSED` (0)。詳細は `references/dispatch-guide.md` の watcher の節。STALL (ログ停止 45 分) では終了せず、台帳に記録して監視を続ける (`--legacy-stall-exit` 指定時だけ exit 2)
3c. **複数の子をまとめて待つ・様子を見る**: DONE.md を grep したり待ちのスクリプトをその場で書いたりせず、`python -X utf8 ~/.claude/skills/session-dispatch/scripts/seat_watch.py wait --seat <slug> [--seat ...] [--watch "<ready の glob>"] --state <自分の dispatch フォルダ>/watch_state.json` を run_in_background で 1 回呼ぶ (どれかの DONE の節か ready が動いたら終了 0 で起きる)。今の様子は同じ引数の `status` (席ごと 1 行)。
   state が無い初回は、先に同じ引数で `status` を 1 回回して DONE=YES の席を先に回収し、それから wait を呼ぶ (wait は呼んだ後の変化でしか起きない。status も state を保存するので、続けて呼ぶ wait はそこが基準になる)。
   同じ `--state` の wait は 1 本だけ動かす (張り直す前に前の待ちを止める)。【期限付き: 常駐の取り次ぎ (別設計) に移るまで】この wait が空きメモリ不足で Claude Code に止められたら、前景で空きメモリを測り、前の待ちを止めて 0 本を確かめたうえで空きが 2.0GB 以上なら、聞かずにこの 1 本だけ張り直して事後に報告する。2.0GB 未満は伺う。重い検査・描画・push・heavy_lock を持つ処理は対象外で、止められたら伺う。取り次ぎへ移した便から、この注記を外す。
   `--seat` は slug、絶対パス、作業フォルダからの相対パス (`./name`・`../name`・区切り付きのパス) を受ける。保存済みの state に無い席は DONE.md がまだ無いときだけ、保存済みの state に無い glob は当たるファイルがまだ無いときだけ、今の状態を基準に取り込み、その後の変化で起きる。DONE.md が既にある席・当たるファイルが既にある glob は、待つ側がまだ見ていない知らせなので、足した直後の wait がすぐ CHANGED で起きる。
   `--state` の親フォルダは先に用意する。存在と書き込み可否を待つ前に確かめ、不可なら exit 2 で止まる。
4. **回収**: watcher の verdict (`DONE-VERIFIED-CLOSED` なら完了。`DONE-VERIFIED-TAB-GONE` はタブが一覧に無く台帳だけ整理した完了。`DONE-VERIFIED-STATE-CHANGED`・`DONE-SETTLED-ELSEWHERE` は検収の間に親が状態を変えたので、親が今の状態を見る) を確認。needs_review /
   watcher 無し運用は `dispatch_status.py` で突合し、**成果物を親が実体検証**
   (Test-Path / 行数 / diff / 実行出力)。DONE.md の自己申告は成果と見なさない
4b. **判断カードの回収**: カードは母艦ターン開始時に自動注入される (ask-inject.py)。回答は
   `python ~/.claude/ops/ops_common.py answer-ask <id> --text "<回答>"` の**1コマンドのみ**
   (状態を読んで本文→読み直して Enter 1 回→子の再開観測→resolved)。手動 send+done に分けない。
   exit 3 = 何も書いていない (カードは pending に戻る。子が落ち着いてから打ち直す)、exit 4 = Enter は確認・再開は未観測
   (打ち直すと観測だけする)、exit 5 = 届いたか不明 (自動では送り直さない。子の入力欄を見て、届いていれば
   `--mark-delivered`、届いていなければ入力欄の本文を消してから `--resend`)。**カード単体で答えられない
   低品質カードは利用者に出さず子へ契約違反を差し戻す**。却下は `dismiss <id> --reason <分類>`
5. **片付け**: `DONE-VERIFIED-CLOSED`・`DONE-VERIFIED-TAB-GONE` の席は片付け済み。親検収を通した席や対話終了後の横タブは
   `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" close --slug <slug> --tab-session-id <当該便の tab_session_id>` で閉じる。タブが一覧になければ3秒あけて2回確認する。応答の `tab_closed` は、この呼び出しでタブの閉鎖を確認できたかを示す。別の台帳で監視した場合は、watcher と同じ `DISPATCH_LEDGER` を環境に置くか、サブコマンドの前に `--ledger <その台帳>` を付ける (`dispatch_status.py` も同じ順。空の指定は誤りで止まる)。台帳に `close_unknown_tab` が残っている間は、同じタブをもう一度閉じる要求も、別の便への引き継ぎもできない (一覧から消えるまで待つか、確かめて `update --set close_unknown_tab=` で解く)。
   画面で閉じた席や再起動の復元後も一覧に戻らない席は `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" reconcile` で下見する。
   下見の `registry_problem` に理由が出たら適用を見送る。使える一覧なら `candidate_count`・`needs_review_count`・`candidates_fingerprint` を見る。
   **`--apply` は起動・復元が済んだ既定の mycmux でのみ実行する。** 台本は別の `--profile`、空の一覧、呼び出し元のタブが欠けた一覧で止める (`close` も同じ。mycmux の中で自分の席を決められないときはタブを閉じる要求を出さない)。適用時は3秒あけた2回の一覧で不在を確かめる。
   要検収は候補の `done`・`close_failed`、または `open`・`running`・`blocked`・`lost` で `done_file_exists` が真の便 (`done_path` を記録していれば、そのファイルがあるとき。無ければ便のフォルダに `DONE.md` か `DONE_01.md` などのレーン別の DONE があるとき。相対の `done_path` は記録した絶対の `dir` を起点に調べ、起点が決まらない便は `done_file_unverified` が真で要検収に数える)。候補 JSON の `status` と `done_file_exists` で確かめる。
   `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_status.py" --no-pin` でも状況を確認し、要検収の便を親が片付ける。表の「DONE(要検収)」は上の件数と範囲が異なる。
   片付け後に下見をやり直し、`python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" reconcile --apply --expect-candidates <下見の candidate_count> --expect-fingerprint <下見の candidates_fingerprint>` を実行する。件数が変わるか、同じ件数でも候補が入れ替わると止まる。既定は 20 件までで、超えて閉じるには `--expect-candidates` と `--max-candidates` の両方を明示する。残る要検収の便も閉じてよいと親が確認した場合だけ `--allow-needs-review` を足す。
   `superseded_count` は新しい未閉鎖便がある旧便、`sibling_alive_count` は同じ slug の古い便のタブが残っているため除いた新しい便の数。後者を `close` で片付けた場合は応答の `warning` を見る。
   `newer open run` なら新しい便を先に片付ける。旧便のタブが既に無く台帳だけ閉じる必要があれば、slug 単位の表示への影響を確認して `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" update --slug <slug> --tab-session-id <旧便の tab_session_id> --status closed` を使う。
   `ledger changed` は下見または `close` からやり直す。`close-tab succeeded` や追記後の照合エラーではタブの有無と台帳の closed 行を先に確かめる。`tab appeared in the second listing` は一覧を確認してから `close` をやり直す。
   タブ番号の無い便は `close` と `reconcile` の対象外。`python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" update --slug <slug> --spawn-ts <台帳の spawn_ts 全文> --status closed` を使う。表の spawn 列は先頭19文字だけ。

## 鉄則
- spawn は可逆 (close-tab で戻せる) → 確認なしで自動実行し事後報告。同時 dispatch の本数に上限は置かない
- 子への追加指示は **`scripts/dispatch_send.py --slug <slug> --text ...`** を使う。`attention` が `none` のときと、返答終了後 (`done`) に送れる。質問・許可待ち、エラー、利用上限のときは送らない。状態を確認して本文を書き、表示が安定してから Enter を 1 回送る。結果の `text_written` は、本文を書いたら `true`、書く前に止まったら `false`、書いたか分からないときは `"unknown"`。本文は最長 60 秒待ち、間に合わなければ Enter を押さずに終わる。別コマンドで Enter を後追いしない。Enter 要求済み (`enter_sent: true`) は再送防止のため exit 0。配送未確認なら JSON の `warning` を確認し、本文も自動再送しない。配送の観測は `result: observed_delivered` で判断する
- `--expect-conversation <会話の番号>` を付けると、確認済みの会話にだけ送る (アプリ 0.91.5 以降)。番号が違うか照合できないときは `write_reason: "target_changed"` で止まるので、送信先を確かめる。省略時は番号を補わない。agy の会話は確かめられない。`/clear` の直後は前の番号が残る間、誤送信を防げないので、新しい番号を確認してから送る。`guard_pending: true` が返ったら、監視が Enter だけを送るので、本文も Enter も送り直さない (詳しくは references/dispatch-guide.md)
- ファイルの本文は `--text-file "追加の指示.txt"` で送る (`--text` とは併用できない)。UTF-8 で 100,000 字まで読み、BOM と末尾の改行を除き、改行を LF にそろえる。送れる本文はどちらも 20,000 字まで。超えると書き込まずに `text_too_long` と上限の `maxChars` を返すので、文を短くするか、ファイルの場所を伝える
- **close-tab / send は「その dispatch の行が持つ tab_session_id」だけに撃つ**。同じ slug が別日に2本あるとき、台帳の後勝ちマージで旧ペインへ撃つのが過去の事故経路 (2026-08-13 修正)
- **`--session` / `--anchor-session` に渡すのは PTY `session_id` だけ** (spawn 応答の `sessionId` = 台帳の `tab_session_id`、または `mycmux_bridge.py list` の `session_id`)。`tab.id`・`pane.id`・`workspace.id` を渡さない。`--resume-session` / `--handoff-from-session` だけは agent 側の `claude_session_id` を取る
- **resume に失敗した席 (画面に `Session ID … is already in use`) へ催促・再送をしない**。復帰は mycmux-bridge と同じ手順: `close-tab --session <その PTY session_id>` → 同じタブで生きている兄弟ペインの PTY を `--anchor-session` に `spawn-tab --anchor-session <兄弟の PTY session_id> --target claude --resume-session <claude_session_id> --no-activate` → `read` で履歴が戻ってから send。台帳は古い行を closed にし、新しい spawn 応答を append する (同一性は (slug, tab_session_id))
- **再起動のあとの立て直し (2026-10-02)**: mycmux や PC の再起動のあと、台帳の席は `status --session <tab_session_id>` で確かめる。`not_started` が返ったら、その席は復元済みでまだ起動していないだけなので、`start-tab --session <tab_session_id>` で起こす (同じペインで同じ会話を再開し、台帳の行はそのまま)。新しい席は立てない (9/24 は「席が消えた」と読んで同じ指示書の席を 2 つ作り、10/2 は同じ会話の席が 2 つできた)。`spawn-tab --resume-session` が `AGENT_SESSION_ALREADY_RUNNING` で失敗したら、JSON の `ownerSessionId` の席を使う。`(no pane and no PTY)` のエラーのときだけ、席が本当に無い
- pane.read は表示中ペインの renderer buffer、背景ペインでは PTY scrollback を headless xterm で再生した画面を返す (transcript ではない)。完了検知は DONE.md / セッション JSONL 増分 / 成果物 mtime で行い、canonical state は `mycmux_agent_cli.py status --session <id>` で読む
- 状態は常に外部化 (spec / DONE / 成果物ファイル)。「子の画面を見ないと分からない」状態を作らない
- **子は人間に生ログを読ませない**。走行中の判断は ask カード (契約=references/ask-card-contract.md)、それ以外は DONE の「要判断」。**黙って止まるのは契約違反** — idle なのに DONE も ask も無い子 (silent blocker) を見つけたら、人間向けカードを親が代作せず、子へ「ask を発行するか自分で判断して続行せよ」を send する (ほかの AI を使うかを聞く段 (先方に出す物の別系統の確かめ) は、自分で判断させず ask を出させる・2026-12-11)
- 委譲契約の正本は `~/cmux-for-linux-dev-master/docs/agent-integration.md`。矛盾したらそちらが勝つ

## guard が停止している送りの完結 (v0.90.7)
Enter が通らないときに人へ Enter を頼まない。`dispatch_send.py` が `guard.alive: false`・`stale_staged_draft` を返したときに自分で直す範囲・旧版での回り道・判断カードの epoch の扱いは、`references/dispatch-guide.md` の同じ名前の節 (2026-12-05 に文言そのまま移した)。

## 監視 (dispatch_guard.py)
- `~/.claude/dispatch/guard/DISABLED` がない PC では、子を立てなくても、mycmux で Claude Code・claude-codex・Codex・Grok を開くたびにランチャーが `ensure` を呼び、止まっている監視を起動する。`MYCMUX_DISPATCH_GUARD=off` で防げるのはランチャーからの起動だけで、子の起動前の確認や送信後、子の作業が止まったときにも監視が始まることがある。`stop` だけでは監視が再起動することがある。停止を続けるには、先に `DISABLED` を置き、`doctor` で監視が動いていれば `stop` で止める (`DISPATCH_GUARD_DIR` を指定した場合は、そのフォルダに `DISABLED` を置く)。
- ファイルがある PC では `ensure`・`run`・`once` は監視を始めずに終わる。監視が動いていないときは、親が `dispatch_status.py --no-pin` で子の状態を確認し、`references/dispatch-guide.md` の「STALL 時の介入」に沿って対応する。
- spawn 前に `python -X utf8 ~/.claude/skills/session-dispatch/scripts/dispatch_preflight.py run --cwd <cwd> --spec <spec.md> --json` を実行する。exit 3 は必要な認証経路の不通で spawn を止める。settings.json は変更しない。
- 人が書いた本文は送らない。send の返却値・台帳の lost / blocked・canary 試験は references/dispatch-guide.md。
