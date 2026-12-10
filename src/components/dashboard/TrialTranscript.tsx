import { useEffect, useMemo, useRef, useState } from "react";
import { findTrialItems, type TrialItem } from "../../lib/agentWireConversation";
import type { WireHistoryBoundary } from "../../lib/agentWireTypes";
import { combineTrialHistory, projectTrialHistory, type TrialHistoryPage } from "../../lib/trialHistory";
import { MarkdownView } from "./MarkdownView";

export interface TrialTranscriptProps {
  items: readonly TrialItem[];
  omitted: boolean;
  history: readonly TrialHistoryPage[];
  boundary?: WireHistoryBoundary;
  subscriptionId?: string;
}

export function TrialTranscript({ items, omitted, history, boundary, subscriptionId }: TrialTranscriptProps) {
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const saved = useMemo(() => projectTrialHistory(history), [history]);
  const rows = useMemo(() => combineTrialHistory(saved, items, boundary, subscriptionId, omitted), [boundary, items, omitted, saved, subscriptionId]);
  const matches = useMemo(() => findTrialItems(rows, query), [rows, query]);
  const hit = matches[Math.min(position, matches.length - 1)];
  useEffect(() => {
    if (!hit) return;
    for (const row of list.current?.querySelectorAll<HTMLElement>("[data-trial-item]") ?? []) {
      if (row.dataset.trialItem !== hit) continue;
      const details = row.querySelector("details");
      if (details) details.open = true;
      row.scrollIntoView?.({ block: "nearest" });
      break;
    }
  }, [hit]);
  return <>
    <div className="trial-conversation__search">
      <input type="search" value={query} placeholder="会話を検索" aria-label="会話を検索"
        onChange={event => { setPosition(0); setQuery(event.target.value); }} />
      {query && <span aria-live="polite">{matches.length ? `${Math.min(position + 1, matches.length)} / ${matches.length}` : "該当なし"}</span>}
      {matches.length > 1 && <>
        <button type="button" onClick={() => setPosition((position + matches.length - 1) % matches.length)}>前へ</button>
        <button type="button" onClick={() => setPosition((position + 1) % matches.length)}>次へ</button>
      </>}
    </div>
    <div className="trial-conversation__scroll" ref={list} tabIndex={0} aria-label="会話の本文">
      {omitted && <p role="status">会話の一部を取得できませんでした。保存された履歴がある場合は、ここに表示します。</p>}
      {saved.length > 0 && <h4>保存された履歴</h4>}
      {rows.map(row => <article key={row.id} data-trial-item={row.id} data-search-hit={row.id === hit}>
        {row.role === "detail" ? <details>
          <summary>{row.title || "処理"} {row.complete ? "完了" : ""}</summary>
          {row.details.length > 0 && <pre>{row.details.join("\n")}</pre>}
          {row.text && <pre>{row.text}</pre>}
        </details> : <>
          <strong>{row.role === "user" ? "あなた" : "Codex"}</strong>
          <MarkdownView text={row.text} />
        </>}
        {row.truncated && <p>項目の途中まで表示しています。</p>}
      </article>)}
    </div>
  </>;
}
