import { useState } from "react";
import type { AgentRestoreChoice } from "../../lib/agentRestoreChoice";
import type { AgentResumeOwnerLocation } from "../../lib/agentResumeOwner";

export const resumeRecoveryStrings = {
  conflictAt: "\u3053\u306e\u4f1a\u8a71\u306f\u300c{workspace} / {pane}\u300d\u3067\u52d5\u3044\u3066\u3044\u307e\u3059",
  otherWindow: "\u3053\u306e\u4f1a\u8a71\u306f\u5225\u306e\u30a6\u30a3\u30f3\u30c9\u30a6\u306b\u3042\u308a\u307e\u3059\u3002",
  confirmNamed: "\u300c{pane}\u300d\u306e\u4f1a\u8a71\u3092\u6b62\u3081\u3066\u3001\u3053\u3053\u3067\u958b\u304d\u76f4\u3057\u307e\u3059\u304b\uff1f",
  candidateFallback: "\u5143\u306e\u4f1a\u8a71",
  dateUnknown: "\u66f4\u65b0\u65e5\u6642\u4e0d\u660e",
  conflictTitle: "\u3053\u306e\u4f1a\u8a71\u306f\u5225\u306e\u30bf\u30d6\u3067\u52d5\u3044\u3066\u3044\u307e\u3059",
  conflictBody: "\u5225\u306e\u30bf\u30d6\u3067\u4f1a\u8a71\u304c\u7d42\u308f\u308b\u3068\u3001\u3053\u3053\u3067\u4e00\u5ea6\u3060\u3051\u81ea\u52d5\u3067\u518d\u958b\u3092\u8a66\u307f\u307e\u3059\u3002\u4eca\u3059\u3050\u3053\u3053\u3067\u958b\u304d\u76f4\u3059\u3053\u3068\u3082\u3067\u304d\u307e\u3059\u3002",
  hiddenOwner: "\u4f1a\u8a71\u306f\u88cf\u3067\u52d5\u3044\u3066\u3044\u307e\u3059\u304c\u3001\u3069\u306e\u30a6\u30a3\u30f3\u30c9\u30a6\u306b\u3082\u8868\u793a\u3055\u308c\u3066\u3044\u307e\u305b\u3093\u3002\u300c\u3053\u3061\u3089\u3067\u958b\u304d\u76f4\u3059\u300d\u3067\u4f1a\u8a71\u3092\u6b62\u3081\u3001\u3053\u306e\u30bf\u30d6\u3067\u518d\u958b\u3067\u304d\u307e\u3059\u3002",
  openOwner: "\u5225\u306e\u30bf\u30d6\u3092\u8868\u793a",
  takeover: "\u3053\u3061\u3089\u3067\u958b\u304d\u76f4\u3059",
  fresh: "\u65b0\u3057\u3044\u4f1a\u8a71\u3067\u59cb\u3081\u308b",
  confirmTitle: "\u52d5\u3044\u3066\u3044\u308b\u4f1a\u8a71\u3092\u6b62\u3081\u3066\u3001\u3053\u306e\u30bf\u30d6\u3067\u958b\u304d\u76f4\u3057\u307e\u3059\u304b\uff1f",
  confirmWorking: "\u4f1a\u8a71\u306f\u4f5c\u696d\u4e2d\u3067\u3059\u3002\u6b62\u3081\u308b\u3068\u9032\u884c\u4e2d\u306e\u51e6\u7406\u304c\u4e2d\u65ad\u3055\u308c\u307e\u3059\u3002",
  confirmHidden: "\u30a6\u30a3\u30f3\u30c9\u30a6\u306b\u8868\u793a\u3055\u308c\u3066\u3044\u306a\u3044\u4f1a\u8a71\u3092\u6b62\u3081\u307e\u3059\u3002",
  confirmStop: "\u6b62\u3081\u3066\u958b\u304d\u76f4\u3059",
  missingTitle: "この会話の番号が分かりません",
  declined: "起動しませんでした。このタブを開き直すと、もう一度選べます。",
  cancel: "\u3084\u3081\u308b",
  restoreTitle: "\u4fdd\u5b58\u3055\u308c\u305f\u4f1a\u8a71\u3092\u78ba\u304b\u3081\u3066\u304f\u3060\u3055\u3044",
  restoreBody: "\u3053\u306e\u4f1a\u8a71\u306f\u81ea\u52d5\u3067\u59cb\u307e\u308a\u3001\u624b\u5165\u529b\u306e\u30e1\u30c3\u30bb\u30fc\u30b8\u306f\u8a18\u9332\u3055\u308c\u3066\u3044\u307e\u305b\u3093\u3002\u958b\u304f\u4f1a\u8a71\u3092\u9078\u3093\u3067\u304f\u3060\u3055\u3044\u3002",
  original: "\u5143\u306e\u4f1a\u8a71\u3092\u958b\u304f",
  saved: "\u3053\u306e\u307e\u307e\u958b\u304f",
  noOriginal: "\u5143\u306e\u5bfe\u8a71\u306e\u8a18\u9332\u304c\u898b\u3064\u304b\u308a\u307e\u305b\u3093\u3067\u3057\u305f\u3002",
  candidateLabel: "\u5143\u306e\u4f1a\u8a71\u306e\u5019\u88dc",
  busy: "\u958b\u304d\u76f4\u3057\u3066\u3044\u307e\u3059\u2026",
  failed: "\u958b\u304d\u76f4\u305b\u307e\u305b\u3093\u3067\u3057\u305f\u3002\u3082\u3046\u4e00\u5ea6\u64cd\u4f5c\u3092\u9078\u3093\u3067\u304f\u3060\u3055\u3044\u3002",
  reopened: "\u5225\u306e\u30bf\u30d6\u3067\u4f1a\u8a71\u304c\u7d42\u4e86\u3057\u305f\u306e\u3067\u3001\u3053\u306e\u30bf\u30d6\u3067\u518d\u958b\u3057\u307e\u3057\u305f\u3002",
};

export type ResumeRecoveryModel = { type: "conflict"; hiddenOwner: boolean; owner?: AgentResumeOwnerLocation | null } | { type: "restore"; choice: AgentRestoreChoice } | { type: "missing" };
export interface AgentResumeRecoveryPanelProps {
  model: ResumeRecoveryModel;
  confirmation: { working: boolean; hidden: boolean } | null;
  busy: boolean;
  error: boolean;
  onOpenOwner(): void;
  onTakeover(): void;
  onFresh(): void;
  onOriginal(id: string): void;
  onSaved(): void;
  onConfirm(yes: boolean): void;
  onCancel?(): void;
}

export function AgentResumeRecoveryPanel(props: AgentResumeRecoveryPanelProps) {
  const candidates = props.model.type === "restore" ? props.model.choice.candidates : [];
  const [selected, setSelected] = useState(candidates[0] ?? "");
  const original = candidates.includes(selected) ? selected : candidates[0];
  const s = resumeRecoveryStrings;
  const location = props.model.type === "conflict" ? props.model.owner : null;
  const conflictTitle = location ? s.conflictAt.replace("{workspace}", location.workspaceName).replace("{pane}", location.paneName) : s.conflictTitle;
  const confirmTitle = location ? s.confirmNamed.replace("{pane}", location.paneName) : s.confirmTitle;
  const missing = props.model.type === "missing";
  const title = props.model.type === "conflict" ? conflictTitle : missing ? s.missingTitle : s.restoreTitle;
  const candidateLabel = (id: string): string => {
    const candidate = props.model.type === "restore" ? props.model.choice.candidateDetails?.find(candidate => candidate.agentSessionId === id) : undefined;
    const date = candidate?.lastWrittenAt ? new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(candidate.lastWrittenAt)) : s.dateUnknown;
    return `${candidate?.title ?? s.candidateFallback} (${date})`;
  };
  const buttonStyle = { padding: "7px 10px", border: "1px solid var(--cmux-border, #555)", borderRadius: 5, background: "var(--cmux-surface, #222)", color: "inherit", cursor: "pointer" };
  return <div data-agent-resume-recovery={props.model.type} style={{ position: "absolute", inset: 0, zIndex: 60, overflow: "auto", display: "grid", placeItems: "center", padding: 16, background: "var(--cmux-bg, #181818)", color: "var(--cmux-text, #ededed)", fontFamily: "var(--cmux-font-ui)", fontSize: "var(--cmux-text-13)" }}>
    <div role={props.confirmation ? "alertdialog" : "region"} aria-label={props.confirmation ? confirmTitle : title} style={{ maxWidth: 520, width: "100%" }}>
      {props.confirmation ? <>
        <strong>{confirmTitle}</strong>
        {props.confirmation.working && <p>{s.confirmWorking}</p>}
        {props.confirmation.hidden && <p>{s.confirmHidden}</p>}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
          <button style={buttonStyle} onClick={() => props.onConfirm(true)}>{s.confirmStop}</button>
          <button style={buttonStyle} onClick={() => props.onConfirm(false)}>{s.cancel}</button>
        </div>
      </> : <>
        <strong>{title}</strong>
        {!missing && <p>{props.model.type === "conflict" ? s.conflictBody : s.restoreBody}</p>}
        {props.model.type === "conflict" && props.model.hiddenOwner && <p>{s.hiddenOwner}</p>}
        {location?.otherWindow && <p>{s.otherWindow}</p>}
        {props.model.type === "restore" && candidates.length === 0 && <p>{s.noOriginal}</p>}
        {props.model.type === "restore" && candidates.length > 0 && <select aria-label={s.candidateLabel} value={original} onChange={event => setSelected(event.target.value)} style={{ maxWidth: "100%", marginBottom: 8 }}>{candidates.map(id => <option key={id} value={id}>{candidateLabel(id)}</option>)}</select>}
        {props.error && <p role="alert">{s.failed}</p>}
        {props.busy && <p role="status">{s.busy}</p>}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
          {props.model.type === "conflict" ? <>
            <button style={buttonStyle} disabled={props.busy || props.model.hiddenOwner} onClick={props.onOpenOwner}>{s.openOwner}</button>
            <button style={buttonStyle} disabled={props.busy} onClick={props.onTakeover}>{s.takeover}</button>
          </> : !missing && <>
            <button style={buttonStyle} disabled={props.busy || !original} onClick={() => original && props.onOriginal(original)}>{s.original}</button>
            <button style={buttonStyle} disabled={props.busy} onClick={props.onSaved}>{s.saved}</button>
          </>}
          <button style={buttonStyle} disabled={props.busy} onClick={props.onFresh}>{s.fresh}</button>
          {missing && <button style={buttonStyle} disabled={props.busy} onClick={props.onCancel}>{s.cancel}</button>}
        </div>
      </>}
    </div>
  </div>;
}
