import { useEffect, useRef, useSyncExternalStore } from "react";
import { ChevronDown, ChevronUp, RotateCcw, X } from "lucide-react";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { TranscriptSearch, TRANSCRIPT_SEARCH_QUERY_LIMIT, type TranscriptSearchState } from "../../stores/transcriptSearchStore";

function reasonText(reason: string | null): string {
  if (reason === "readerBusy") return "読み取りが混み合っているため、途中で止まりました";
  if (reason === "readTimeout") return "読み取りに時間がかかり、検索が途中で止まりました";
  if (reason === "incompleteRecord") return "書き込み途中の記録はまだ検索できません";
  if (reason === "sourceChanged" || reason === "bindingChanged") return "会話の記録が変わったため、途中で止まりました";
  return "読み取れない記録があり、途中で止まりました";
}
export function transcriptSearchStatusText(state: TranscriptSearchState): string {
  const count = state.matches.length.toLocaleString("ja-JP");
  if (state.status === "idle") return "この会話の過去の発言を検索";
  if (state.status === "composing") return "日本語の入力を確定すると検索します";
  if (state.status === "unavailable") return "このタブの会話記録を確認できると検索できます";
  if (state.status === "limited") return `${count} 件以上 · 件数の上限で止めました`;
  if (state.status === "complete") return state.matches.length ? `全 ${count} 件 · 表示できる本文を最初まで検索` : "0 件 · 表示できる本文を最初まで検索";
  if (state.status === "stopped") return `ここまでで ${count} 件 · 途中で止めました`;
  if (state.status === "partial") return `ここまでで ${count} 件 · ${reasonText(state.reason)}`;
  return `ここまでで ${count} 件 · ${state.status === "waiting" ? "検索を準備中" : "さかのぼって検索中"}`;
}

export function TranscriptHistorySearchBar({ search, onClose, newTail = false, visible = true, autoFocus = true, preserveAppShortcuts = false, inline = false }: { search: TranscriptSearch; onClose: () => void; newTail?: boolean; visible?: boolean; autoFocus?: boolean; preserveAppShortcuts?: boolean; inline?: boolean }) {
  const state = useSyncExternalStore(search.subscribe, search.getSnapshot, search.getSnapshot);
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const compositionEndedAt = useRef(-Infinity);
  const actions = useRef({ onClose }); actions.current = { onClose };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!bar.current?.contains(event.target as Node)) return;
      if (preserveAppShortcuts && (useKeybindingStore.getState().getActionsForEvent(event).length || (event.ctrlKey || event.metaKey) && event.altKey)) return;
      // Native capture precedes the terminal/global shortcut bubble handlers.
      // Leave default text/IME editing intact, including the confirming Enter.
      event.stopPropagation(); event.stopImmediatePropagation();
      if (composing.current || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") { event.preventDefault(); actions.current.onClose(); }
      else if (event.key === "Enter" && event.target === input.current) {
        event.preventDefault();
        if (Date.now() - compositionEndedAt.current > 50) search.move(event.shiftKey ? -1 : 1);
      }
    };
    document.addEventListener("keydown", keydown, true);
    return () => document.removeEventListener("keydown", keydown, true);
  }, [search, preserveAppShortcuts]);
  const running = state.status === "waiting" || state.status === "searching" || state.navigating;
  return <div ref={bar} className={`terminal-transcript-search${inline ? " terminal-transcript-search--inline" : ""}`} data-transcript-search="true" data-transcript-search-generation={state.generation} data-transcript-search-state={state.status}
    data-transcript-search-identity={state.identity ?? undefined} data-transcript-search-snapshot-end={state.snapshotEnd ?? undefined} data-transcript-search-source-generation={state.sourceGeneration ?? undefined}
    onKeyUp={event => event.stopPropagation()} onKeyPress={event => event.stopPropagation()}
    onMouseDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
    <input ref={input} type="search" autoFocus={visible && autoFocus} data-transcript-search-input="true" aria-label="会話履歴を検索"
      placeholder="この会話を検索" maxLength={TRANSCRIPT_SEARCH_QUERY_LIMIT} value={state.query}
      onChange={event => search.setQuery(event.target.value, composing.current)}
      onCompositionStart={() => { composing.current = true; search.setQuery(input.current?.value ?? "", true); }}
      onCompositionEnd={event => { composing.current = false; compositionEndedAt.current = Date.now(); search.setQuery(event.currentTarget.value); }} />
    {!inline || state.query.trim() ? <div className="terminal-transcript-search__controls">
      <button type="button" aria-label={inline ? "前へ" : undefined} title={inline ? "前へ" : undefined} disabled={state.selected <= 0 || state.status === "composing"} onClick={() => search.move(-1)}>{inline ? <ChevronUp aria-hidden="true" /> : "前へ"}</button>
      <button type="button" aria-label={inline ? "次へ" : undefined} title={inline ? "次へ" : undefined} disabled={!state.matches.length || state.selected >= state.matches.length - 1 || state.status === "composing"} onClick={() => search.move(1)}>{inline ? <ChevronDown aria-hidden="true" /> : "次へ"}</button>
      {running ? <button type="button" aria-label={inline ? "止める" : undefined} title={inline ? "止める" : undefined} onClick={() => search.stop()}>{inline ? <X aria-hidden="true" /> : "止める"}</button> : <button type="button" aria-label={inline ? "もう一度検索" : undefined} title={inline ? "もう一度検索" : undefined} disabled={!state.normalizedQuery || state.status === "composing"} onClick={() => search.restart()}>{inline ? <RotateCcw aria-hidden="true" /> : "もう一度検索"}</button>}
      {state.selected >= 0 ? <span>{state.selected + 1}/{state.matches.length.toLocaleString("ja-JP")} 件目</span> : null}
    </div> : null}
    {!inline || state.query.trim() ? <div role="status" aria-live="polite" title={inline ? transcriptSearchStatusText(state) : undefined} data-transcript-search-status="true">{transcriptSearchStatusText(state)}</div> : null}
    {state.navigating ? <div role="status">一致した発言へ移動中</div> : state.navigationReason ? <div role="status">一致した発言を表示できません。もう一度検索して試してください。</div> : null}
    {!inline ? <div className="terminal-transcript-search__scope">検索を始めた時点の記録から、一致する発言を数えます。長い発言は表示できる部分だけを検索します。{newTail ? "その後の記録も探すには「もう一度検索」を押してください。" : ""}</div> : null}
  </div>;
}
