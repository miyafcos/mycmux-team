# dispatch-guide — 運用詳細 (SKILL.md の下層)

## 台帳 `~/.claude/dispatch/ledger.jsonl`

1 dispatch = 1 行 (JSON)。母艦が spawn 直後に append し、状態変化時は「status を変えた行を追記」する
(上書きしない — append-only で競合を避ける)。

**書き込みは必ず `scripts/dispatch_ledger.py` を通す** (手書き `printf >>` は禁止 — 生バックスラッシュの
`"spec":"C:\Users\..."` で行が JSON として壊れ、2026-08-13 時点で 3 行が読めなくなっていた)。

```bash
# spawn 直後 (新規 dispatch)
python ~/.claude/skills/session-dispatch/scripts/dispatch_ledger.py append \
  --slug 260813-yabat-ch2 --status open \
  --json '{"label":"yabat-ch2","dir":"...","cwd":"...","tab_session_id":"...","tab_id":"...","target":"claude","workstream":"yabat","stage":"build"}'

# 状態変化 (差分行の追記・対象は slug + spawn_ts で特定)
python ~/.claude/skills/session-dispatch/scripts/dispatch_ledger.py update \
  --slug 260813-yabat-ch2 --spawn-ts 2026-08-13T12:34:56 --status closed --set verify=auto-pass
```

- **`slug` は `YYMMDD-<名前>` 必須** (ASCII)。日付なし slug は別日に再利用され、旧 dispatch の
  tab_session_id へ close-tab / send を撃つ事故になる。append は日付なし slug を拒否する
- `status` 語彙は `dispatch_ledger.py` の定数が正本:
  `open` / `running` (作業中) → `done` (DONE.md 自己申告・ペインは生存) →
  `closed` / `done-verified-closed` (ペイン片付け済) / `abandoned` / `fallback-inline` (異常終了)。
  close 失敗は `close_failed` (ペイン未回収・再検収対象) として別記する。
  ペイン片付け済・異常終了の4つが **クローズ集合** = 二度と操作してはいけない集合 (watcher も hook もこれで fail-closed 判定)
- `verify` (watcher が書く): `auto-pass` (機械検収 PASS) / `auto-fail` (FAIL → needs_review 扱い)
- **`workstream`** (ASCII キー・必須): 案件識別子。日本語表示名が要る場合は `workstream_label` を追記
- **`stage`** (必須): 固定バケット `prep / build / verify / done`
  (spawn 時=`build`、DONE.md 検出=`verify`、母艦の検収通過=`done`)。`closed` は stage でなく status
- キーは **snake_case のみ**書く。読みは camel (`tabSessionId` 等) も受けるが、書くと台帳が二枚舌になる
- **後勝ちシャローマージはしない**。dispatch の同一性は `(slug, tab_session_id)`。
  identity を名乗らない差分行だけが同 slug の直近 dispatch に付く。
  同じ slug が別日に2本あっても、片方の tab_session_id がもう片方に混ざることはない

## spawn 応答と tab_session_id

spawn の stdout は mycmux socket の応答 JSON。`sessionId` (ペインの pty セッション ID) が返る —
`append --json` が `sessionId` / `session_id` → `tab_session_id`、`tabId` → `tab_id` を明示対応する。
別名同士の値が異なれば追記を拒否する。過去行は補完しない。close-tab / send / rename はこの PTY ID を使う。
`tabId` も必ず記録する: handoff spawn した claude 子では **tab id = 子の claude セッション UUID**
になり、`~/.claude/projects/<cwdスラッグ>/<tabId>.jsonl` が子のログそのものになる。

## 完了検知 3層 (agent-integration.md の規約準拠)

1. **DONE.md** — `<dispatch-dir>/DONE.md` の実在 = 子の完了自己申告
2. **子セッション JSONL 増分** — Claude の実行ログは `~/.claude/projects/<cwdをスラッグ化>/*.jsonl`。
   スラッグ化規則は `re.sub(r'[^A-Za-z0-9]', '-', cwd)`。**見るのは子1本だけ** —
   `claude_session_id` (無ければ `tab_id`、無ければ spawn 直後に初出した jsonl が1本だけのときに
   pin して台帳へ追記) の 1 ファイルの mtime で RUNNING / STALL を判定する。
   同定できなければ `UNKNOWN` を返す。**「cwd 内の最新 jsonl」で代用しない**
   (親・兄弟・無関係セッションの活動を子の活動と取り違え、closed 済みが RUNNING に見えた)。
   claude-codex の子の記録だけは `~/.claude-codex/config/projects/<cwdスラッグ>/` を読む。
   **--cwd は案件フォルダを指定する** (母艦と同じ cwd だと同定が難しくなる)
3. **成果物 mtime** — spec の「境界」内ファイルの更新

判定は `scripts/dispatch_status.py` が 1–2 を機械実行する。3 は案件依存なので母艦が見る。
`--no-pin` を付けると台帳へ書かずに読むだけになる。

## send は鮮度ガード付きで撃つ (無防備 send の禁止)

`mycmux_agent_cli.py send` の期待値は `--expect-epoch` / `--expect-attention-id` /
`--expect-revision` / `--expect-input-revision` の4点を揃える。
attention が無い場合も `--expect-attention-id null` (または `none`) で JSON null を明示する。
epoch・attention・session revision・input revision が送信時の状態に合わなければ送信は拒否される。

取得元は `mycmux_agent_cli.py status --session <PTY-sessionId>` の `session.state_view`。
bridge の入口も Python 実体のフルパスを使う:
`python "~/.claude/skills/mycmux-bridge/scripts/mycmux_bridge.py" status --session <PTY-sessionId>`。

```bash
# 状態と画面の確認 → 本文投入 → 自分の input revision + 1 を確認 → 安定後 Enter 1回
python ~/.claude/skills/session-dispatch/scripts/dispatch_send.py --slug 260813-yabat-ch2 --text "<指示>"
# 今の質問への回答に限って --expect-attention を付ける。通常の指示は none と返答終了後の done に送れる。
python ~/.claude/skills/session-dispatch/scripts/dispatch_send.py --slug 260813-yabat-ch2 --text "<回答>" --expect-attention
# 期待値のみ / 状態・期待値4点・送る本文を確認 (どちらも送信しない)
python ~/.claude/skills/session-dispatch/scripts/dispatch_send.py --slug 260813-yabat-ch2 --show
python ~/.claude/skills/session-dispatch/scripts/dispatch_send.py --slug 260813-yabat-ch2 --text "<指示>" --dry-run
```

- 台帳の status がクローズ集合なら送らない。同じ slug に active が2本あれば `--spawn-ts` で特定する
- `--expect-conversation <会話の番号>` を指定すると、端末の番号と別に会話も照合する。本文、Enter、監視への引き継ぎと復旧の操作は同じ番号を使う。省略時は補わない。`--show` と `--dry-run` で指定を確認できる。実際の照合は書き込み時にアプリが行う。会話の番号を指定して `write_reason: "target_changed"` が返ったときは、そこで止めて相手を確認する。
- 本文を書いた後に Enter が時間切れ (`still_pasting`) になった場合と、会話の番号を省略して Enter が `target_changed` で断られた場合は `write_failed` を返す。`guard_pending: true` なら監視が次の確認で自分の本文、端末の世代、入力の番号を照合し、Enter だけを送る。会話の番号を指定していれば、同じ番号を付ける。監視に渡せなかった場合は相手と入力欄を確認し、本文を送り直さない。
- ファイルから送る場合は `--text` の代わりに `--text-file "追加の指示.txt"` を指定する。`--dry-run` で送信前の本文を確認できる。UTF-8 のファイルを 100,000 字まで読み、BOM と末尾の改行を除き、改行を LF にそろえる。`--text` でも `--text-file` でも、送れる本文は 20,000 字まで。上限を超えると本文も Enter も送らず、`text_too_long` と上限の `maxChars` を返す。文を短くするか、相手が開けるファイルの場所を伝える。
- 本文送信は bridge の構造化送信を再利用する。`--enter` も受け付けるが、本文があれば既定で Enter まで行う
- 空本文の `--enter` は、現在の状態・画面・input revision が安定したときに semantic Enter を1回だけ送る既存の明示操作。別コマンドで投入した本文の追跡は引き継げないため、本文投入後の後追いには使わない
- `SEND-REFUSED` (exit 3) は対象・状態を検証できず停止。引数不足は exit 2、`draft_not_observed` など Enter 要求前の送信処理失敗は exit 1。結果 JSON の `enter_sent` は false
- Enter 要求を送ったら `enter_sent: true` と exit 0 (応答消失を含む。明示的な `sent: false` 拒否は false / exit 1)。`residue_remains`・検証不能時も自動再送させないため exit 0 とし、stdout の単一 JSON に `warning` を付ける。`ok` / `confirmed` は `observed_delivered` のときだけ true。`--show` / `--dry-run` の `enter_sent` は false
- 残留は最後の入力行に始まる本文だけで判定し、送信履歴の本文は除外する。入力行を特定できない場合は Enter 直前からの画面変化で `observed_delivered` / `residue_remains` を分ける。根拠は `detail` に出す
- `observed_delivered` は配送の観測までで、受信者の実行・適用の証明ではない。exit 0 だけで配送確定とせず、`result` / `confirmed` を見る。`enter_sent: true` なら本文も Enter も自動再送せず、現状を読み直す
- 素の `mycmux_agent_cli.py send --enter` へ切り替えず、この一括処理を使う

## guard が停止している送りの完結 (v0.90.7・2026-12-05 に SKILL.md から文言そのまま移した)
Enter が通らないときに人へ Enter を頼まない。`dispatch_send.py` は、guard が `alive: false` の場合、
その送りを頼んだ呼び出しの中で入力欄と対象を読み直す。入力版が自分の本文1回分だけ進み、
入力欄もその本文だけなら、期待値4点付きで Enter だけを1回送る。
`stale_staged_draft` と本文・Enter の未書込みが返った場合は、自分の本文だけが残ることを再確認し、
ctrl-c を1回 → 空欄と入力版の確認 → 本文と Enter を1回で送る、まで行う。
他の入力・重複・対象の変更・読取不能では送らず、理由を返す。生きていない guard が持つと報告しない。
Enter の応答消失、書込みの結果不明、受付未確認では本文を自動再送しない。

v0.90.6 以前など `stale_staged_draft` を返さない版の明示的な拒否は、従来どおり止める。
旧版での回り道が必要なときは、元の送り手が入力欄に自分の本文1回分だけと確認し、
現在の期待値4点付き ctrl-c → 空欄の確認 → 本文と Enter を1回、の順で完結させる。

判断カードは、enqueue 時に同じ PTY の Claude 会話 ID を保存できた場合、
epoch が変わっても現在の同じ PTY の会話 ID が一致すれば、新しい epoch の期待値で答えを送る。
会話が違う、ID が不明、同じ PTY が重複する場合は止める。保存済みの会話 ID がない旧カードは、
epoch が変わったら従来どおり止める。

## 起動直後の NO-LOG (trust プロンプト詰まり)

新規フォルダを `--cwd` にすると Claude Code の folder-trust プロンプトで入力待ちになり、
セッション JSONL が作られない (dispatch_status.py で NO-LOG のまま)。spawn から 90 秒たっても
NO-LOG なら canonical state と画面を確認する。AskUserQuestion は
`python "~/.claude/skills/mycmux-bridge/scripts/mycmux_bridge.py" answer-ask` の規定経路を使う。
単独 Enter が適切な入力待ちと確認できた場合だけ `dispatch_send.py --slug <slug> --text "" --enter` を使い、
確認できない状態での素の Enter や本文への後追い Enter は行わない。

## Codex の hook の信頼の画面 (hooks.json が変わった日)

Codex の hook (`~/.codex/hooks.json`) は、手で直したときと、mycmux の更新で書き換わったとき (`mycmux_managed` の行) に中身が変わる。変わったあとの最初の起動で、Codex は「hook が変わった。信頼するか」の画面を出す。席が複数あると、同時に止まる。この節が扱うのは、この Codex の hook の信頼の画面だけ。上の節の Claude Code のフォルダの信頼の画面の扱いは変えない。

- 量の席 (2 席以上) の Codex を立てる前に、`~/.codex/hooks.json` の更新時刻を、作業に進んだことを確かめた最後の Codex の席の時刻と比べる。その席は、dispatch のフォルダに `DONE.md` がある Codex の席 (台帳の `target` が `codex` で始まる・`claude-codex` は除く) のうち、立てた時刻 (`ts`) が最後の席 (DONE.md の時刻でなく立てた時刻で比べる)。`dispatch_status.py` の NO-LOG は Claude Code の会話の記録しか見ないので、Codex の席には使わない。更新時刻のほうが新しければ、まず 1 席だけ立てて、その席で利用者に信頼を通していただく。通るまで残りの席を立てない
- 利用者が「信頼する」と答えたら、母艦はどの席のどの画面かを 1 行で返す。形は `信頼の画面: <slug> (<tab_session_id の先頭 8 字>)・<mycmux のワークスペース名>・画面の最後の行「<そのまま>」`。最後の行は `mycmux_bridge.py read` で読んだ物をそのまま写す
- 信頼の画面を押す・Enter を送る操作は利用者が行う。母艦は押さない
- 利用者が通したら、その席が作業に進んだこと (画面を `mycmux_bridge.py read` で読み、作業の出力が出始めたこと) を確かめてから、残りの席を立てる。確かめられなければ残りを立てない
- hook を変える作業は、この手順を入れたあとに行う

## STALL 時の介入

- **先に判断カードを確認**: `ops_common.py list --asks` に当該セッションのカードがあれば STALL ではなく
  正当な判断待ち — answer-ask で回答する (STALL 介入・催促を送らない)
- カードが無い idle (silent blocker) は契約違反 → `dispatch_send.py` で
  「ask を発行するか自分で判断して続行せよ」を届ける。人間向けカードを親が代作しない
- 返答が来ない・壊れている場合はペインを目視 (可視ペインなので画面で確認できる) → 手動判断
- `UNKNOWN` (子ログを同定できない) は STALL ではない。まず `tab_id` / `claude_session_id` が
  台帳にあるかを見る。無ければ子に自己申告させるか、その dispatch は DONE.md と成果物だけで検収する
- `UNKNOWN (non-claude:<種類>)` は codex・grok・agy などの便の正常な表示 (会話の記録を読まない)。DONE.md と成果物で検収する

## 実行が増え続けるとき

- 席や便が増え続けるときは、mycmux の席 (`/seats`・`mycmux_bridge.py list`)・ほかの機械で動かしているバッチ実行 (各実行のログ)・予定実行 (タスク スケジューラ・schedule) のうち、そのとき動いているものを別々に確かめ、dispatch の台帳 (`~/.claude/dispatch/ledger.jsonl`) の依頼・会話 ID と突き合わせる。所有者・経過時間・消費量 (Codex の used_percent など)・成果物の増え方を今ある台帳に書き、取れない欄は未確認と書く。
- 止めるのは、自分の依頼で起動したと台帳で確かめた実行だけにする (mycmux の席は、その dispatch の行の tab_session_id に限る)。所有者が分からない実行は止めずに、利用者の判断待ちとして報告する。skip フラグなどの原因の仮説は、ログで確かめるまで断定しない。



## watcher (dispatch_watch.py) — 自動検収+自動 close

spawn 直後に親が `python ~/.claude/skills/session-dispatch/scripts/dispatch_watch.py --slug <slug>`
をバックグラウンド起動する (1 dispatch = 1 watcher)。挙動:

- DONE.md 検知 → spec の `## 自動検収 (machine gate)` の verify ブロックを PowerShell で実行
- 全行 PASS + `auto_close: true` → 台帳の `close` と同じ道 (持ち主の再確認・母艦と自席と接続先の確かめ・台帳の鍵・
  応答の `closed` が真かの確かめ) で `close-tab` を 1 回だけ実行し、同じ行で台帳 `{status: closed, verify: auto-pass}` 追記
  → 台帳に入ってから verdict `DONE-VERIFIED-CLOSED` (exit 0)。別の便や母艦に引き継がれたタブ・自席のタブは閉じない
- 一覧に 2 回とも載らない (不在を確かめた) タブは、閉じる要求を出さず台帳だけを整理し、`DONE-VERIFIED-TAB-GONE` (exit 0) を返す。`DONE-VERIFIED-CLOSED` は応答の `closed` が真のときだけ。検収の間に親が状態を変えた便は、要求も追記もせず `DONE-VERIFIED-STATE-CHANGED` (exit 1) を返し、DONE の前に親が閉じた・lost にした便は `DONE-SETTLED-ELSEWHERE` で何も書かない
- close 失敗 (確認待ち `needs_confirmation`・壊れた応答・応答なしも含む) → `close_failed` とエラーを記録し
  `DONE-VERIFIED-CLOSE-FAILED` (exit 1)。`closed` にはしない
- 要求の時間切れ (結果が分からない) → `DONE-VERIFIED-CLOSE-UNKNOWN` (exit 1)。台帳に `close_unknown_tab` が残り、
  そのタブへの次の閉じる要求と別の便への引き継ぎは、タブが一覧から消えるか手で解くまで断られる。
  要求の最中に別の処理が台帳を `closed` にし、タブの閉鎖を確認できなかった場合も `DONE-VERIFIED-CLOSE-UNKNOWN` (exit 1) になる。時間切れなら印が残る。エラーの応答があれば印を解除するため、同じ表示でも印がないことがある。親はタブの一覧と台帳の両方を確かめる
- 応答の `closed` が真と確かめられない (`DONE-VERIFIED-CLOSE-UNCONFIRMED`・exit 1) → 閉じたとは言えず台帳にも書かない。親は台帳と一覧を見て、手で `close` する
- 検収の間に親が状態を変えた便 (`DONE-VERIFIED-STATE-CHANGED`・exit 1) → 要求も追記もしない。親は便の今の状態を確かめ、要れば監視を張り直す
- DONE を扱う前に台帳が `closed` 系・`lost` になっていた便 (`DONE-SETTLED-ELSEWHERE`) → 何も書かず要求も出さない。`closed` 系は exit 0、`lost` は exit 2 (`TAB-GONE` と同じ)
- 検収が通ったが、台帳が既に別の書き手で `closed` になっていた便 (`DONE-VERIFIED-ALREADY-CLOSED`・exit 0) → 何もしない。この判定は要求の結果に不明な点が無いときだけ (不明なら上の `DONE-VERIFIED-CLOSE-UNKNOWN`)
- タブは閉じたが台帳への反映が成り立たない → verdict `TAB-CLOSED-LEDGER-PENDING` (exit 4。成功の判定は書かない)。
  台帳を確かめてから、同じ引数に `--retry-ledger` を付けて反映だけをやり直す (閉じる要求は出さない)。やり直しは `VERDICT.md` の記録 (slug・spawn_ts・tab・台帳) の便にだけ書き、対応する closed の行が既にあれば追記しない
- PASS + auto_close false → `DONE-VERIFIED-KEEP` (ペイン温存・exit 0)
- FAIL or gate 無し → `DONE-NEEDS-REVIEW` (ペイン温存・exit 1 → 親が実体検収してから手動 close)
- ログ停止 45分 → 台帳に `stall-handed-to-guard` を記録して監視を続ける (`--legacy-stall-exit` 指定時だけ `STALL` で exit 2) / 180分 → `TIMEOUT` (exit 2) / 台帳が lost → `TAB-GONE` (exit 2) — どれもペインは触らない
- 結果詳細は `<dispatch-dir>/VERDICT.md`。台帳パスは env `DISPATCH_LEDGER` で差し替え可 (テスト用)。空のまま置くと `CONFIG-ERROR` (exit 3)
- **fail-closed**: close-tab はこの dispatch の行が持つ `tab_session_id` にしか撃たない。
  台帳上すでにクローズ集合なら `CONFIG-ERROR` (exit 3) で何もしない。同じ slug に active が
  2本あるときも撃たずに止まる → `--spawn-ts <spawn時のts>` で対象を特定して再実行する

close は可逆: 子の会話ログは `~/.claude/projects/<cwdスラッグ>/*.jsonl` に残り、
resume パレット (Ctrl+Shift+T) からいつでも復帰できる。ペインを閉じても失うものは無い。

## 検収 (親の義務)

DONE.md の「検証手順」を母艦が実行して初めて done。子の「保存しました」を信じない
(feedback_subagent_save_claim_verify — 具体的数字つきの保存報告ごと幻覚だった実例あり)。
検収 NG なら `dispatch_send.py` で差し戻すか、spec を直して新ペインで撃ち直す。

## 片付け

- Windows PowerShell で `python3` が使えないときは、この節のコマンド例の `python3` を `py -3` に読み替える (`"$HOME/..."` の引用と `-X utf8` はそのまま使える)。検収後は `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" close --slug <slug> --tab-session-id <tab_session_id>` でタブを閉じ、台帳に `closed` を記録する。ID の全文は当該便の台帳行から取る。表示の `tab_session` 列は末尾24文字。タブが一覧に無い場合は3秒あけた2回の一覧で不在を確かめる。`close` は持ち主の最後の確かめから `close-tab` の要求と closed の追記までを台帳の鍵を持ったまま続けて行う (要求には8秒の時間の上限がある)。mycmux の中で呼び出し元の席を決められない (`MYCMUX_PANE_SESSION_ID` が無く、`MYCMUX_TAB_ID` に当たるタブも一覧に無い) ときは、タブを閉じる要求を出さない。
- `tab_closed` は今回の `close-tab` がタブの閉鎖を確認したときに真。台帳に追記したかは `wrote` で見る。`already-closed` の応答でも、今回の確認の結果は `tab_closed` に出る。
- 別の台帳で監視した場合 (`DISPATCH_LEDGER`)、`close`・`reconcile`・`update` と `dispatch_status.py` の台帳も同じ環境変数で決まる (`--ledger` → `DISPATCH_LEDGER` → 既定の場所の順)。環境に置かないときは、サブコマンドの前 (`dispatch_status.py` は引数) に `--ledger <使用中の台帳>` を付ける。空の `--ledger` や空の `DISPATCH_LEDGER` は既定の台帳に化けず、操作の前に誤りで止まる。
- `close` の `close-tab` が時間切れ (8 秒) になると、タブが閉じたかどうかは分からない。台帳の便に `close_unknown_tab` が記録され、`close_result` が `unknown` で返る。そのタブへの次の `close` と、同じタブを別の便に割り当てる `append`・`update`・`bind` は、タブが一覧から消える (その後 `close` で台帳に記録する) か、確かめた親が `update --slug <slug> --tab-session-id <id> --set close_unknown_tab=` で解くまで断られる。`MYCMUX_RUNTIME_DIR` を置くときは絶対パスにする (`~` を含む値や相対の値は CLI が作業フォルダの下を見るため、`close` と `--apply` は止まる)。
- 画面で閉じた席や、再起動の復元後も一覧に戻らない席は `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" reconcile` で下見する。`registry_problem` に理由が出た一覧は適用に使えないので、mycmux の復元やプロファイルを確認して下見をやり直す。使える一覧なら `candidate_count`・`needs_review_count`・`candidates_fingerprint` を見る。
- `superseded_count` は、タブが一覧になく、同じ slug に新しい未閉鎖便があるため候補から外した旧便の数。`sibling_alive_count` は、同じ slug の古い便のタブが一覧にあるため候補から外した新しい便の数。後者を明示的な `close` で片付けると `warning` が出る。slug 単位の読み手で古い便の表示への影響を確認する。
- `close` が `newer open run` で止まったら、エラーに出た新しい便を先に片付ける。タブ番号があれば上の `close`、番号が無ければ下の `update --spawn-ts` を使う。同じ slug で立て直す前に旧便を片付けておく。
- 旧便のタブが既に無く台帳だけ閉じる必要があれば、slug 単位の表示への影響を確認して `python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" update --slug <slug> --tab-session-id <旧便の tab_session_id> --status closed` を使う。
- 要検収の件数は、候補の `done`・`close_failed` は DONE の有無にかかわらず、`open`・`running`・`blocked`・`lost` は `done_file_exists` が真の場合に数える。`done_file_exists` は、`done_path` を記録した便ではそのファイル (相対なら記録した絶対の `dir` を起点にする)、無い便では dir の `DONE.md` か `DONE_01.md` などのレーン別の DONE (監視と同じ決まり) があるかで決まる。起点が決まらない指定 (`dir` が無い・相対) は `done_file_unverified` が真になり、`open`・`running`・`blocked`・`lost` でも要検収に数える。候補 JSON の `status` と `done_file_exists` を見て、親検収と片付けを済ませる。`python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_status.py" --no-pin` で状況も確認できる。表の「DONE(要検収)」は dir の DONE.md がある `open`・`running`・`blocked` の表示で、台帳の `done_path` は候補 JSON の方で照合する。
- `--apply` は起動・復元が済んだ既定の mycmux で行う。台本は既定外の実行ディレクトリと、空または呼び出し元のタブが欠けた一覧で止める。
- 片付け後に下見をやり直し、`python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" reconcile --apply --expect-candidates <下見の candidate_count> --expect-fingerprint <下見の candidates_fingerprint>` を実行する。3秒あけた2回の一覧で不在を確かめ、候補数と照合値 (slug・spawn_ts・タブ ID・要検収の状態) が下見と一致し、上限 (既定20件) 以内なら控えを取って追記する。件数が同じでも候補が入れ替わっていれば止まるので、下見をやり直して確認する。既定の20件を超えて閉じるには、`--expect-candidates` と `--max-candidates` の両方を明示する。要検収の候補が残っていて閉じてよいと親が確認した場合だけ `--allow-needs-review` を足す。
- `ledger changed while listing tabs` や `ledger changed before appending closed rows` なら、その後の状態から下見または `close` をやり直す。`close-tab succeeded` の後に台帳のエラーが出たら、閉鎖行があるか先に確かめる。台帳に未反映なら、タブの無い道で `close` を再実行する。追記後の照合エラーでは既に行がある場合があるので、台帳と、表示された控えを確認する。`tab appeared in the second listing` は一覧を確認してから `close` をやり直す。
- タブ番号の無い便は `close` と `reconcile` の対象外。`python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_ledger.py" update --slug <slug> --spawn-ts <台帳の spawn_ts 全文> --status closed` で当該便の台帳を閉じる。オフセットを含め、台帳の `spawn_ts` をそのまま渡す。表の spawn 列は先頭19文字だけ。
- dispatch-dir (spec/DONE) は残す (作業証跡)。月次で `~/.claude/dispatch/_archive/YYYYMM/` へ移動
- ペインを放置しない — mycmux はアイドル 120 分で自動 dormant になるが、閉じるのが正
  (project_mycmux_memory_pressure の再発防止)

## 並列の数と分割粒度

- 同時 open の本数に上限は置かない。検収が溜まって母艦が持ち切れないときは、新しい席を立てる前に検収を先に済ませる。席の数の代わりに、新しい席を立てる前に空きメモリを測り、案件の決まりが定める値を下回るときは立てない。値を決めていない案件では、測った空きを事後の報告に 1 行添える
- 分割は「章・学年・科目・案件」など自然な独立単位で。相互依存する作業を並列にしない
  (マージ判断が母艦に返ってきて母艦が重くなる — 分散の意味が消える)

## 母艦は案件・製品ごとに 1 本

- 同時に生きている母艦 (利用者と話し、子の席を立てて回収する会話) は、案件・製品ごとに 1 本。持ち主 (どの会話がどの案件の母艦か) は、案件の memory か引継メモの持ち主の会話の行で見る。持ち主の書き方 (台帳の母艦の行の作り方) は別設計で決める。別の会話から同じ案件の依頼が来たら、新しい母艦を立てず、利用者に「この件は <持ち主の会話> で」と 1 行で返す。母艦の席へ文を送り込まない (開いている問いの画面に入ると、答えとして決まってしまう)
- ここで決めるのは母艦の数だけ。子の席の数は、上の「並列の数と分割粒度」のとおり
- 圧縮 10 回などで会話を替えるとき (移るかどうかは利用者が決める) は、新しい母艦に移る前に、旧母艦が次の 4 つを済ませる
  1. 台帳の持ち主の付け替え: 子の行の `parent_session_id`・`parent_tab_id` を旧母艦から新母艦へ替える (`dispatch_ledger.py update --slug <slug> --tab-session-id <子の tab_session_id> --set parent_session_id=<新母艦の PTY session_id> --set parent_tab_id=<新母艦の tab_id>`)。最初の 1 件で試し、台帳を読み戻して確かめてから残りを替える
  2. 未受領の便の引き渡し: DONE があるのに親が検収していない便 (`dispatch_status.py --no-pin` の要検収) を、引継メモの先頭に 1 便 1 行 (slug・DONE のパス・見る点) で並べる。新母艦が最初の手番で検収する
  3. 待ちの付け替え: 旧母艦の `seat_watch.py wait` を止め、新母艦の dispatch フォルダの state で張り直す (同じ `--state` の wait は 1 本)
  4. 旧母艦に新しい依頼を送らない。旧母艦の席は `close` が拒む (`kind=bokan`) ので、閉じるかどうかは利用者に任せる
- 付け替えが済むまで、旧母艦と新母艦の両方が同じ案件の子へ指示を出さない (決めの受け渡しを 1 か所にする)

## L2 / L3 展望 (未実装 — 設計メモ)

- **L2 残量監視**: 子 JSONL の usage (input+cache 合計) を tail して消費を実測 →
  閾値 (例: 700k) で母艦が `spawn --handoff-from-session <claude_session_id>` により後継を起動
  (crsm handoff = 履歴から引継ぎ書を自動生成)。子の claude_session_id は SessionStart hook で
  台帳へ自己申告させる (sessionId 非露出ギャップの回避)
- **L3 push 管制塔**: mycmux の status feed push (reference_jcode_mycmux_knowledge) で
  完了・STALL を push 受信 → ポーリング全廃。並列エージェント管制塔 (project_mobile_buddy_fork) と合流

## 根拠データ (2026-07-30 実測・816 セッション)

- >200k 消費 30% / >400k 11% / 最大 998k。compact 4% (1M 運用が吸収)
- 素材投入型 (パス束開始) は >200k 率 44% で分散効果が最大
- 引継ぎ書コピペ起動 49 本 = 手動分散の既存実績。本 skill はその自動化
- 分析レポート: `<調べの作業先>`

## 監視 (dispatch_guard.py)

- `~/.claude/dispatch/guard/DISABLED` がない PC では、子を立てなくても、mycmux で Claude Code・claude-codex・Codex・Grok を開くたびにランチャーが `ensure` を呼び、止まっている監視を起動する。
- `MYCMUX_DISPATCH_GUARD=off` で防げるのはランチャーからの起動だけ。子の起動前の確認 (`dispatch_preflight.py`)、本文や Enter の送信後 (`dispatch_send.py`)、子の作業が止まったとき (`dispatch_watch.py`) にも監視が始まることがある。
- `stop` だけでは次に AI を開いたときなどに監視が再起動する。停止を続けるには、先に `DISABLED` を置き、`doctor` で `alive` が true なら `stop` で止める。`DISPATCH_GUARD_DIR` を指定した場合は、そのフォルダに `DISABLED` を置く。
- ファイルがある PC では `dispatch_guard.py` の `ensure`・`run`・`once` は監視を始めず、`disabled: true` を返して終了する (exit 0)。ファイルの有無を確かめるのは起動時だけ。
- 依頼元と依頼先は別のタブに登録する。両方の依頼が同じタブで進行中なら、監視は質問に自動回答せず、人に確認を求める。依頼元の記録が残るタブは、その依頼が終わった後も子の依頼からは閉じられないことがある。閉じてよいタブか確かめてから手で閉じる。
- spawn 前に `python -X utf8 ~/.claude/skills/session-dispatch/scripts/dispatch_preflight.py run --cwd <cwd> --spec <spec.md> --json` を実行する。exit 3 は必要な認証経路の不通で spawn を止める。settings.json は変更しない。
- 人が書いた本文は送らない。
- dispatch_send の追加フィールド `delivered_confirmed` は、空の入力欄と状態遷移または子ログ増分の観測結果。`guard_pending: true` は監視への引き渡しの印。監視が動いていない間は、親が入力欄と会話を確認する。配送が不明なまま本文を送り直さない。
- lost は非 active だが CLOSED_STATUSES には含めない。blocked は人待ちとして active に残す。
- 実機試験は mycmux の委譲元ペイン内で `python -X utf8 ~/.claude/skills/session-dispatch/scripts/dispatch_canary.py --scenario startup,askuser,draft` を実行する。結果は JSON と一時 cwd の result.json。--keep 以外は子ペインを閉じる。試験は最初の失敗で停止する。
