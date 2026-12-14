import { create } from "zustand";
import type { EditableArtifactSource } from "../lib/ipc";
import { artifactPathKey } from "../lib/artifactSourceKind";
import { confirm } from "../lib/appConfirmation";

// One JS realm per window. Neither the layout nor the persisted workspace
// contains the editable document. A dashboard has one tabless preview slot.
export const unsavedArtifactDraftError = "unsaved_artifact_draft: 保存していない資料の変更があるため、閉じませんでした";
export const unsavedMoveNotice = "保存していない資料があるため、移動しませんでした。保存してからもう一度お試しください。";
export const dashboardDraftOwner = "__mycmux_preview__";

export interface ArtifactDraft {
  owner: string;
  sourcePath: string;
  sourceMtimeMs: number | null;
  content: string;
  dirty: boolean;
  revision: number;
  editId?: symbol;
  markdownFormat?: { crlf: boolean; bom: boolean };
  warning?: string;
  saving?: symbol;
  error?: string;
}

export function artifactDraftKey(owner: string, path: string): string {
  return JSON.stringify([owner, artifactPathKey(path)]);
}

const useDrafts = create<ReadonlyMap<string, ArtifactDraft>>(() => new Map());

export function observeArtifactDirty(listener: (dirty: boolean) => void) {
  let previous = hasDirtyArtifactDrafts();
  listener(previous);
  return useDrafts.subscribe(() => {
    const dirty = hasDirtyArtifactDrafts();
    if (dirty === previous) return;
    previous = dirty;
    listener(dirty);
  });
}

export function useArtifactDraft(key: string) {
  return useDrafts(state => state.get(key));
}

export function getArtifactDraft(key: string) {
  return useDrafts.getState().get(key);
}

function preventDraftLoss(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

function publish(next: Map<string, ArtifactDraft>) {
  if (typeof window !== "undefined") {
    if ([...next.values()].some(draft => draft.dirty)) {
      window.addEventListener("beforeunload", preventDraftLoss);
    } else {
      window.removeEventListener("beforeunload", preventDraftLoss);
    }
  }
  useDrafts.setState(next, true);
}

export function putArtifactDraft(key: string, draft: ArtifactDraft) {
  publish(new Map(useDrafts.getState()).set(key, draft));
}

export function beginArtifactEdit(key: string, owner: string, source: EditableArtifactSource) {
  const raw = source.sourceKind === "markdown" ? source.rawContent ?? "" : undefined;
  putArtifactDraft(key, {
    owner, sourcePath: source.sourcePath, sourceMtimeMs: source.sourceMtimeMs ?? null,
    content: raw === undefined ? source.content : raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"),
    markdownFormat: raw === undefined ? undefined : { crlf: raw.includes("\r\n"), bom: raw.startsWith("\uFEFF") },
    dirty: false, revision: 0,
  });
}

export function discardArtifactDraft(key: string) {
  const next = new Map(useDrafts.getState());
  if (next.delete(key)) publish(next);
}

export function discardArtifactDrafts(owners: readonly string[]) {
  const current = useDrafts.getState();
  if (!current.size) return;
  const next = new Map(current);
  for (const [key, draft] of current) {
    if (owners.includes(draft.owner)) next.delete(key);
  }
  if (next.size !== current.size) publish(next);
}

// A snapshot can replace the draft object without changing the edit. An
// approval belongs to one gesture and covers only the revisions it named.
export type ArtifactDiscardConsent = Set<symbol | ArtifactDraft>;

function needsApproval(draft: ArtifactDraft, owners?: readonly string[], approved?: ArtifactDiscardConsent) {
  return draft.dirty && (!owners || owners.includes(draft.owner)) && !approved?.has(draft.editId ?? draft);
}

export function hasDirtyArtifactDrafts(owners?: readonly string[], approved?: ArtifactDiscardConsent) {
  return [...useDrafts.getState().values()].some(draft => needsApproval(draft, owners, approved));
}

export function pendingArtifactDiscard(owners?: readonly string[], approved?: ArtifactDiscardConsent) {
  const pending = [...useDrafts.getState().values()].filter(draft => needsApproval(draft, owners, approved));
  const files = pending.map(draft => draft.sourcePath.split(/[\\/]/).pop()).join("、");
  const revisions = new Set(pending.map(draft => draft.editId ?? draft));
  return {
    files,
    accept: () => {
      for (const draft of useDrafts.getState().values()) {
        if (needsApproval(draft, owners, approved) && !revisions.has(draft.editId ?? draft)) return false;
      }
      for (const revision of revisions) approved?.add(revision);
      return true;
    },
  };
}

export async function confirmArtifactDiscard(owners?: readonly string[], approved?: ArtifactDiscardConsent): Promise<boolean> {
  const pending = pendingArtifactDiscard(owners, approved);
  if (!pending.files) return true;
  const accepted = await confirm("「" + pending.files + "」の未保存の変更を破棄しますか？", {
    title: "資料の編集", okLabel: "破棄する", cancelLabel: "キャンセル", kind: "warning",
  });
  return accepted && pending.accept();
}
