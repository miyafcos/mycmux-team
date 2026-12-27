import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { isSharedHtmlPreview } from "../../lib/sharedDocumentPath";
import { folderAwareAssetUrl } from "../../lib/localAssetUrl";
import type { ArtifactSourceKind } from "../../types";
import {
  openWithDefault,
  readEditableArtifact,
  revealInExplorer,
  saveEditableArtifact,
  type SaveEditableArtifactResult,
} from "../../lib/ipc";
import { confirm } from "../../lib/appConfirmation";
import { sameArtifactPath, sourceKindFromPath } from "../../lib/artifactSourceKind";
import {
  artifactDraftKey, beginArtifactEdit, dashboardDraftOwner, discardArtifactDraft,
  getArtifactDraft, putArtifactDraft, useArtifactDraft,
} from "../../stores/artifactDraftStore";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { useThemeStore } from "../../stores/themeStore";
import {
  applyMarkdownPreviewAppearance,
  buildMarkdownPreviewSrcDoc,
  type MarkdownPreviewAppearance,
} from "../../lib/markdownPreviewDocument";
import { markdownPreviewMonoFont, markdownPreviewPalette } from "../../lib/markdownPreviewTheme";
import {
  rendersThemedSrcDoc,
  resolveBrowserIframeSources,
} from "../../lib/browserPanePreview";
import { installPreviewLinkHandler } from "../../lib/previewLinks";
import { holdDockedFrame } from "../../lib/settingsDock";
import { isChildWebviewPreview } from "./WebPaneController";
import { displayedPaneShortcutSource } from "./webPaneShortcuts";
import { useUiStore } from "../../stores/uiStore";
import { capturePaneFocusReturn } from "../../lib/focusController";
import HtmlReviewDraftBar from "./HtmlReviewDraftBar";
import { supportsHtmlReviewDraft } from "../../lib/htmlReviewDraft";
import ArtifactEditorToolbar, {
  displaySourcePath,
  type ArtifactEditorCommand,
  type ArtifactEditorCommandValue,
} from "./ArtifactEditorToolbar";

interface BrowserPaneProps {
  /** Local absolute path (no file:// prefix). Already normalized by the caller. */
  htmlPath: string;
  sourcePath?: string;
  sourceKind?: ArtifactSourceKind;
  previewPath?: string;
  /**
   * The tab this pane belongs to, when it has one. A read-only HTML preview
   * is drawn by a child webview that the controller places over this pane's
   * host rectangle, and the tab id is how the two find each other. Without
   * it -- the dashboard's preview column -- the document stays in a frame.
   */
  tabId?: string;
  /** A dashboard column forwards only dashboard actions and never selects a pane. */
  isDashboardPreview?: boolean;
  /** Bump to force iframe remount when the same htmlPath is re-emitted. */
  reloadKey: number;
  isDirty: boolean;
  onDirtyChange: (isDirty: boolean) => void;
  onSaved: (result: SaveEditableArtifactResult) => void;
  onZoomToggle?: () => void;
  /**
   * A local file a link inside a Markdown preview points at. Without this the
   * pane opens the file's location instead - a document must never be able to
   * start a program, so opening it with its default application is not offered
   * here.
   */
  onOpenLocalPath?: (path: string) => void;
}

const EDITOR_STYLE_ID = "mycmux-artifact-editor-style";
const DASHBOARD_PREVIEW_ACTIONS = new Set([
  "dashboard.open", "dashboard.column.prev", "dashboard.column.next", "dashboard.column.close", "dashboard.column.pin",
]);
const OFFICE_PAGE_CLASS = "mycmux-doc-page";

function removeScripts(doc: Document): void {
  doc.querySelectorAll("script").forEach((script) => script.remove());
}

function parentHrefFor(sourcePath: string | undefined): string | null {
  if (!sourcePath) return null;
  const normalized = sourcePath.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  if (index < 0) return null;
  return folderAwareAssetUrl(normalized.slice(0, index + 1));
}

function isOfficeEditorSource(sourceKind: ArtifactSourceKind | undefined): boolean {
  return sourceKind === "office";
}

function getOfficePage(body: HTMLElement): HTMLElement | null {
  return body.querySelector<HTMLElement>(`:scope > main.${OFFICE_PAGE_CLASS}`);
}

function wrapOfficeBody(doc: Document, isEditing: boolean): HTMLElement {
  doc.body.classList.add("mycmux-office-surface");
  doc.body.classList.toggle("mycmux-office-editing", isEditing);
  doc.body.classList.toggle("mycmux-office-previewing", !isEditing);
  const existing = getOfficePage(doc.body);
  if (existing) return existing;
  const page = doc.createElement("main");
  page.className = OFFICE_PAGE_CLASS;
  while (doc.body.firstChild) {
    page.appendChild(doc.body.firstChild);
  }
  doc.body.appendChild(page);
  return page;
}

function editorCss(sourceKind: ArtifactSourceKind | undefined): string {
  if (sourceKind === "pdf") return "";
  const editable = isOfficeEditorSource(sourceKind) ? 'main[contenteditable="true"]' : 'body[contenteditable="true"]';
  const officeCss = isOfficeEditorSource(sourceKind)
    ? `
    html {
      background: #dfe4eb;
    }
    body.mycmux-office-surface {
      min-height: 100vh;
      margin: 0;
      padding: 28px;
      box-sizing: border-box;
      background: #dfe4eb;
      color: #1f2937;
      /* Word's own stack first, so a document looks like itself where those
         fonts exist. None of the four is on a Mac without Office installed
         — checked on 2026-09-10, only Times New Roman was there — and the
         bare sans-serif that followed dropped Japanese onto whatever the
         system picked. Hiragino is what Word for Mac uses for Japanese, so
         it is the honest stand-in rather than a guess. */
      font-family: Aptos, "Yu Gothic", Meiryo, "Segoe UI", "Hiragino Sans", "Helvetica Neue", sans-serif;
      font-size: 12pt;
      line-height: 1.55;
    }
    body.mycmux-office-surface .${OFFICE_PAGE_CLASS} {
      width: min(820px, calc(100vw - 56px));
      min-height: calc(100vh - 56px);
      margin: 0 auto;
      padding: 72px 76px;
      box-sizing: border-box;
      background: #ffffff;
      box-shadow: 0 18px 48px rgba(15, 23, 42, 0.16);
      border: 1px solid #d7dde6;
    }
    body.mycmux-office-surface p,
    body.mycmux-office-surface h1,
    body.mycmux-office-surface h2,
    body.mycmux-office-surface h3,
    body.mycmux-office-surface blockquote {
      margin-top: 0;
      margin-bottom: 0.72em;
      overflow-wrap: anywhere;
    }
    body.mycmux-office-surface h1 {
      font-size: 22pt;
      line-height: 1.22;
      margin-bottom: 0.58em;
    }
    body.mycmux-office-surface h2 {
      font-size: 18pt;
      line-height: 1.26;
      margin-bottom: 0.62em;
    }
    body.mycmux-office-surface h3 {
      font-size: 15pt;
      line-height: 1.3;
    }
    body.mycmux-office-surface blockquote {
      margin-left: 0.5in;
      padding-left: 0.16in;
      border-left: 3px solid #cbd5e1;
      color: #334155;
    }
    body.mycmux-office-surface table {
      width: 100%;
      margin: 0 0 1em;
      border-collapse: collapse;
    }
    body.mycmux-office-surface th,
    body.mycmux-office-surface td {
      border: 1px solid #c9d2df;
      min-width: 54px;
      min-height: 24px;
      padding: 7px 9px;
      vertical-align: top;
    }
    body.mycmux-office-surface th {
      background: #f8fafc;
    }
    body.mycmux-office-surface .mycmux-equation,
    body.mycmux-office-surface [data-mycmux-equation] {
      display: inline-block;
      margin: 0 0.12em;
      padding: 0.06em 0.34em;
      border: 1px solid #bfdbfe;
      border-radius: 4px;
      background: #eff6ff;
      color: #1d4ed8;
      /* Cambria Math is Windows-only; Times New Roman ships with macOS, so
         the fallback already lands somewhere reasonable. Hiragino Mincho
         catches any Japanese inside an equation, which neither of the
         first two covers. */
      font-family: "Cambria Math", "Times New Roman", "Hiragino Mincho ProN", serif;
      font-style: italic;
      white-space: pre-wrap;
    }
    @media (max-width: 700px) {
      body.mycmux-office-surface {
        padding: 14px;
      }
      body.mycmux-office-surface .${OFFICE_PAGE_CLASS} {
        width: calc(100vw - 28px);
        min-height: calc(100vh - 28px);
        padding: 38px 28px;
      }
    }
  `
    : "";
  return `
    ${editable} {
      outline: none;
      min-height: calc(100vh - 64px);
      caret-color: #0a84ff;
    }
    ${editable} table {
      border-collapse: collapse;
      min-width: 160px;
    }
    ${editable} th,
    ${editable} td {
      border: 1px solid #cbd5e1;
      min-width: 48px;
      min-height: 24px;
      padding: 6px 8px;
    }
    ${editable} th {
      background: #f8fafc;
    }
    ${editable} :focus {
      outline: 2px solid rgba(10, 132, 255, 0.28);
      outline-offset: 2px;
    }
    ${officeCss}
  `;
}

function buildEditableSrcDoc(
  content: string,
  sourcePath: string | undefined,
  sourceKind: ArtifactSourceKind | undefined,
): string {
  const doc = new DOMParser().parseFromString(content, "text/html");
  // The sandboxed frame runs no scripts. Keep an HTML file's own scripts and
  // data so saving an edit does not remove them.
  if (sourceKind !== "html") removeScripts(doc);

  const href = parentHrefFor(sourcePath);
  if (href && !doc.head.querySelector("base[data-mycmux-editor-base]")) {
    const base = doc.createElement("base");
    base.href = href;
    base.setAttribute("data-mycmux-editor-base", "true");
    doc.head.prepend(base);
  }

  const style = doc.createElement("style");
  style.id = EDITOR_STYLE_ID;
  style.textContent = editorCss(sourceKind);
  doc.head.appendChild(style);
  // Indenting a paragraph can split the page wrapper if the entire body is editable.
  const editor = isOfficeEditorSource(sourceKind) ? wrapOfficeBody(doc, true) : doc.body;
  editor.setAttribute("contenteditable", "true");
  editor.setAttribute("spellcheck", "true");
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

function buildReadOnlySrcDoc(
  content: string,
  sourcePath: string | undefined,
  sourceKind: ArtifactSourceKind | undefined,
): string {
  const doc = new DOMParser().parseFromString(content, "text/html");
  removeScripts(doc);

  const href = parentHrefFor(sourcePath);
  if (href && !doc.head.querySelector("base[data-mycmux-editor-base]")) {
    const base = doc.createElement("base");
    base.href = href;
    base.setAttribute("data-mycmux-editor-base", "true");
    doc.head.prepend(base);
  }

  if (isOfficeEditorSource(sourceKind)) {
    wrapOfficeBody(doc, false);
    const style = doc.createElement("style");
    style.id = EDITOR_STYLE_ID;
    style.textContent = editorCss(sourceKind);
    doc.head.appendChild(style);
  }

  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

function serializeEditableHtml(doc: Document): string {
  const clone = doc.documentElement.cloneNode(true) as HTMLElement;
  clone.querySelector(`style#${EDITOR_STYLE_ID}`)?.remove();
  clone.querySelector('base[data-mycmux-editor-base="true"]')?.remove();
  const body = clone.querySelector("body");
  body?.removeAttribute("contenteditable");
  body?.removeAttribute("spellcheck");
  return `<!doctype html>\n${clone.outerHTML}\n`;
}

function htmlFontSizeForPointSize(value: string): string {
  const size = Number(value);
  if (!Number.isFinite(size)) return "3";
  if (size <= 10) return "2";
  if (size <= 13) return "3";
  if (size <= 16) return "4";
  if (size <= 20) return "5";
  if (size <= 28) return "6";
  return "7";
}

function fontTagSizeToPointSize(value: string): string | null {
  switch (value.trim()) {
    case "1":
      return "8";
    case "2":
      return "10";
    case "3":
      return "12";
    case "4":
      return "14";
    case "5":
      return "18";
    case "6":
      return "24";
    case "7":
      return "32";
    default:
      return null;
  }
}

function normalizeGeneratedFontTags(root: ParentNode, forcedFontSizePt?: string): void {
  root.querySelectorAll("font").forEach((font) => {
    const span = font.ownerDocument.createElement("span");
    const face = font.getAttribute("face");
    const size = forcedFontSizePt ?? fontTagSizeToPointSize(font.getAttribute("size") ?? "");
    if (face) span.style.fontFamily = face;
    if (size) span.style.fontSize = `${size}pt`;
    while (font.firstChild) {
      span.appendChild(font.firstChild);
    }
    font.replaceWith(span);
  });
}

function serializeEditableBodyHtml(doc: Document): string {
  const clone = doc.body.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("script").forEach((script) => script.remove());
  normalizeGeneratedFontTags(clone);
  // Leave the usual single page intact. Commands can also leave siblings or a page inside a blockquote.
  const root = clone.childNodes.length === 1 ? getOfficePage(clone) ?? clone : clone;
  for (const page of root.querySelectorAll(`main.${OFFICE_PAGE_CLASS}`)) {
    while (page.firstChild) page.before(page.firstChild);
    page.remove();
  }
  // Browsers can put a list inside a p, but parsing that HTML adds two empty paragraphs.
  for (const list of root.querySelectorAll("p > ul, p > ol")) {
    const paragraph = list.parentElement!;
    for (const attr of ["data-mycmux-line", "style"]) {
      const value = paragraph.getAttribute(attr);
      if (value !== null && !list.hasAttribute(attr)) list.setAttribute(attr, value);
    }
    if (list.previousSibling) {
      const before = paragraph.cloneNode(false) as HTMLElement;
      while (list.previousSibling) before.prepend(list.previousSibling);
      paragraph.before(before);
    }
    paragraph.before(list);
    if (!paragraph.hasChildNodes()) paragraph.remove();
  }
  return root.innerHTML;
}

function isEditableWordSource(sourceKind: ArtifactSourceKind | undefined, sourcePath: string | undefined): boolean {
  return sourceKind === "office" && /\.(?:docx|docm|dotx|dotm)$/i.test(sourcePath ?? "");
}

function closestElement(node: Node | null, selector: string): HTMLElement | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.matches(selector)) return current;
    current = current.parentNode;
  }
  return null;
}

function insertStarterTable(doc: Document): void {
  doc.execCommand(
    "insertHTML",
    false,
    "<table><tbody><tr><td><br></td><td><br></td></tr><tr><td><br></td><td><br></td></tr></tbody></table><p><br></p>",
  );
}

function editorHost(doc: Document): HTMLElement | null {
  return doc.body.getAttribute("contenteditable") === "true" ? doc.body : getOfficePage(doc.body);
}

function restoreEditorSelection(doc: Document, range: Range | null): void {
  const editor = editorHost(doc);
  editor?.focus();
  if (!range || !editor?.contains(range.commonAncestorContainer)) return;
  const selection = doc.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
}

function insertEquation(doc: Document, expression: string): boolean {
  const span = doc.createElement("span");
  span.className = "mycmux-equation";
  span.dataset.mycmuxEquation = expression;
  span.textContent = expression;
  return doc.execCommand("insertHTML", false, `${span.outerHTML}&nbsp;`);
}

function runTableCommand(doc: Document, command: ArtifactEditorCommand): boolean {
  const selection = doc.getSelection();
  const cell = closestElement(selection?.anchorNode ?? null, "td,th") as HTMLTableCellElement | null;
  if (!cell) {
    if (command === "addRow" || command === "addColumn") {
      insertStarterTable(doc);
      return true;
    }
    return false;
  }

  const row = cell.parentElement as HTMLTableRowElement | null;
  const table = closestElement(cell, "table") as HTMLTableElement | null;
  if (!row || !table) return false;

  if (command === "addRow") {
    const nextRow = doc.createElement("tr");
    const width = Math.max(row.cells.length, 1);
    for (let index = 0; index < width; index += 1) {
      const nextCell = doc.createElement("td");
      nextCell.innerHTML = "<br>";
      nextRow.appendChild(nextCell);
    }
    row.after(nextRow);
    return true;
  }

  if (command === "addColumn") {
    const cellIndex = Math.max(cell.cellIndex, 0);
    Array.from(table.rows).forEach((tableRow) => {
      const tag = tableRow.parentElement?.tagName.toLowerCase() === "thead" ? "th" : "td";
      const nextCell = doc.createElement(tag);
      nextCell.innerHTML = "<br>";
      const anchor = tableRow.cells[Math.min(cellIndex, tableRow.cells.length - 1)];
      if (anchor) {
        anchor.after(nextCell);
      } else {
        tableRow.appendChild(nextCell);
      }
    });
    return true;
  }

  if (command === "deleteRow") {
    const section = row.parentElement;
    row.remove();
    if (section && section.children.length === 0) section.remove();
    if (table.rows.length === 0) table.remove();
    return true;
  }

  if (command === "deleteColumn") {
    const cellIndex = Math.max(cell.cellIndex, 0);
    Array.from(table.rows).forEach((tableRow) => {
      tableRow.cells[cellIndex]?.remove();
    });
    if (!Array.from(table.rows).some((tableRow) => tableRow.cells.length > 0)) {
      table.remove();
    }
    return true;
  }

  return false;
}

function BrowserPane(props: BrowserPaneProps) {
  const owner = props.tabId ?? (props.isDashboardPreview ? dashboardDraftOwner : "tabless");
  const draftKey = artifactDraftKey(owner, props.sourcePath ?? props.htmlPath);
  return <BrowserPaneImpl key={draftKey} {...props} owner={owner} draftKey={draftKey} />;
}

function BrowserPaneImpl({
  owner,
  draftKey,
  tabId,
  isDashboardPreview = false,
  htmlPath,
  sourcePath,
  sourceKind,
  previewPath,
  reloadKey,
  isDirty,
  onDirtyChange,
  onSaved,
  onZoomToggle,
  onOpenLocalPath,
}: BrowserPaneProps & { owner: string; draftKey: string }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const markdownEditorRef = useRef<HTMLTextAreaElement | null>(null);
  const inputCleanupRef = useRef<(() => void) | null>(null);
  const selectionRangeRef = useRef<Range | null>(null);
  const saveCurrentArtifactRef = useRef<() => void>(() => {});
  const editLoadRequestRef = useRef(0);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const draft = useArtifactDraft(draftKey);
  const isEditing = !!draft;
  const browserRootRef = useRef<HTMLDivElement>(null);
  const dirty = draft?.dirty ?? isDirty;
  const [loading, setLoading] = useState(false);
  const busy = loading || !!draft?.saving;
  const [localError, setError] = useState<string | null>(null);
  const error = localError ?? draft?.error;
  // Seed the frame only on entry. Feeding each keystroke back into srcDoc
  // would reload the live DOM and lose selection and undo history.
  const [editableSrcDoc, setEditableSrcDoc] = useState(() =>
    draft && sourceKind !== "markdown" ? buildEditableSrcDoc(draft.content, draft.sourcePath, sourceKind) : "");
  const [readOnlySrcDoc, setReadOnlySrcDoc] = useState<string>("");
  const [readOnlyLoadFailed, setReadOnlyLoadFailed] = useState(false);
  const [localReloadKey, setLocalReloadKey] = useState(0);
  const resolvedPreviewPath = previewPath ?? htmlPath;
  const previewKind = sourceKind ?? sourceKindFromPath(sourcePath ?? resolvedPreviewPath);
  const htmlPreview = previewKind === "html" ? displaySourcePath(resolvedPreviewPath) : "";
  const [sharedHtmlPath, setSharedHtmlPath] = useState<string>();
  useEffect(() => {
    if (!htmlPreview) return;
    let cancelled = false;
    isSharedHtmlPreview(htmlPreview).then(shared => {
      if (!cancelled) setSharedHtmlPath(shared ? htmlPreview : undefined);
    });
    return () => { cancelled = true; };
  }, [htmlPreview, reloadKey, localReloadKey]);
  // The asset handler enforces the policy before loading. This only explains it.
  const scriptsDisabled = sharedHtmlPath === htmlPreview;
  const src = useMemo(() => folderAwareAssetUrl(resolvedPreviewPath), [resolvedPreviewPath]);
  const canUseInAppEditor =
    sourceKind === "html" || sourceKind === "markdown" || isEditableWordSource(sourceKind, sourcePath);
  const canEdit = Boolean(sourcePath && canUseInAppEditor);
  // Markdown, text and Word arrive as a document the app builds, so the
  // frame is fed a srcDoc. HTML deliberately does not: reading a 13 MB
  // report into a string copies it through the IPC channel and again into
  // the frame, and that detour is most of what made heavy pages slow. The
  // file on disk is handed to the frame as it is.
  // A read-only HTML preview is shown by a child webview, which the controller
  // places over this rectangle. Local scripts run, relative pictures resolve,
  // and laying the file out no longer blocks the thread that paints the
  // terminal. Editing goes back to the frame: the editor works by reaching
  // into the document, and a child webview is a different process.
  const showsChildWebview = isChildWebviewPreview({
    type: "browser",
    sourceKind,
    previewPath: resolvedPreviewPath,
  }) && !isEditing && Boolean(tabId);
  const loadsRenderedDocument =
    sourceKind === "markdown"
    || sourceKind === "text"
    || isEditableWordSource(sourceKind, sourcePath);
  const getActionsForEvent = useKeybindingStore((s) => s.getActionsForEvent);
  const theme = useThemeStore((s) => s.theme);
  const terminalFontFamily = useThemeStore((s) => s.fontFamily);
  const markdownAppearance = useMemo<MarkdownPreviewAppearance>(() => ({
    palette: markdownPreviewPalette(theme),
    monoFont: markdownPreviewMonoFont(terminalFontFamily),
  }), [theme, terminalFontFamily]);
  // The load and the frame's own listeners must not re-run when the theme
  // changes - the document is re-painted in place instead - so they read the
  // appearance from a ref rather than closing over it.
  const appearanceRef = useRef(markdownAppearance);
  appearanceRef.current = markdownAppearance;
  const onOpenLocalPathRef = useRef(onOpenLocalPath);

  useEffect(() => {
    onOpenLocalPathRef.current = onOpenLocalPath;
  }, [onOpenLocalPath]);

  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);

  const updateContent = useCallback((content?: string) => {
    const current = getArtifactDraft(draftKey);
    if (!current) return;
    putArtifactDraft(draftKey, {
      ...current, content: content ?? current.content, revision: current.revision + 1,
      editId: Symbol(), dirty: true, warning: undefined,
    });
    if (!current.dirty) onDirtyChangeRef.current(true);
  }, [draftKey]);

  // Capture while the iframe is still attached. Serializing a large document
  // on every input (including IME composition) would stall the terminal.
  const editedFrame = useRef<Document | null>(null);
  const snapshotTimer = useRef<number | undefined>(undefined);
  const captureFrame = useCallback(() => {
    window.clearTimeout(snapshotTimer.current);
    snapshotTimer.current = undefined;
    const doc = editedFrame.current;
    const current = getArtifactDraft(draftKey);
    if (!doc || !current?.dirty) return;
    const content = sourceKind === "office" ? serializeEditableBodyHtml(doc) : serializeEditableHtml(doc);
    putArtifactDraft(draftKey, { ...current, content });
  }, [draftKey, sourceKind]);

  const recordFrameChange = useCallback((doc: Document) => {
    editedFrame.current = doc;
    updateContent();
    window.clearTimeout(snapshotTimer.current);
    snapshotTimer.current = window.setTimeout(captureFrame, 300);
  }, [captureFrame, updateContent]);

  useLayoutEffect(() => () => {
    captureFrame();
    editedFrame.current = null;
  }, [captureFrame, isEditing]);

  useEffect(() => {
    if (draft && draft.dirty !== isDirty) onDirtyChangeRef.current(draft.dirty);
  }, [draft?.dirty, isDirty]);

  useEffect(() => {
    editLoadRequestRef.current += 1;
    setLoading(false);
    setError(null);
    setReadOnlySrcDoc("");
  }, [reloadKey, resolvedPreviewPath]);

  useEffect(() => () => {
    editLoadRequestRef.current += 1;
    inputCleanupRef.current?.();
  }, [isEditing]);

  const startEdit = useCallback(async () => {
    if (!sourcePath || !canUseInAppEditor) return;
    const requestId = editLoadRequestRef.current + 1;
    editLoadRequestRef.current = requestId;
    const previous = getArtifactDraft(draftKey);
    setLoading(true);
    setError(null);
    try {
      const source = await readEditableArtifact(sourcePath);
      if (editLoadRequestRef.current !== requestId || getArtifactDraft(draftKey) !== previous) return;
      setEditableSrcDoc(source.sourceKind === "markdown" ? ""
        : buildEditableSrcDoc(source.content, source.sourcePath, source.sourceKind));
      window.clearTimeout(snapshotTimer.current);
      editedFrame.current = null;
      beginArtifactEdit(draftKey, owner, source);
      if (previous) setLocalReloadKey(value => value + 1);
      selectionRangeRef.current = null;
      onDirtyChangeRef.current(false);
    } catch (caught) {
      if (editLoadRequestRef.current !== requestId) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (editLoadRequestRef.current === requestId) setLoading(false);
    }
  }, [canUseInAppEditor, draftKey, owner, sourcePath]);

  useEffect(() => {
    if (isEditing || !sourcePath || !loadsRenderedDocument) {
      return;
    }

    let cancelled = false;
    setReadOnlyLoadFailed(false);
    readEditableArtifact(sourcePath)
      .then((source) => {
        if (cancelled) return;
        setReadOnlySrcDoc(
          rendersThemedSrcDoc(source.sourceKind)
            ? buildMarkdownPreviewSrcDoc(source.content, appearanceRef.current, convertFileSrc)
            : buildReadOnlySrcDoc(source.content, source.sourcePath, source.sourceKind),
        );
      })
      .catch((caught) => {
        if (cancelled) return;
        setReadOnlySrcDoc("");
        // Stop waiting for a document that is not coming: the frame falls back
        // to the preview file on disk.
        setReadOnlyLoadFailed(true);
        console.warn("[artifactEditor] read-only srcdoc load failed", caught);
      });

    return () => {
      cancelled = true;
    };
  }, [
    loadsRenderedDocument,
    isEditing,
    localReloadKey,
    reloadKey,
    resolvedPreviewPath,
    sourceKind,
    sourcePath,
  ]);

  // Re-paint the document that is already on screen when the theme or the
  // terminal font changes. Rebuilding the srcDoc would reload the frame and
  // throw away where the reader had scrolled to.
  useEffect(() => {
    if (isEditing || !rendersThemedSrcDoc(sourceKind)) return;
    let doc: Document | null = null;
    try {
      doc = iframeRef.current?.contentDocument ?? null;
    } catch {
      doc = null;
    }
    if (!doc) return;
    applyMarkdownPreviewAppearance(doc, markdownAppearance);
  }, [isEditing, markdownAppearance, sourceKind]);

  const handleFrameLoad = useCallback(() => {
    inputCleanupRef.current?.();
    inputCleanupRef.current = null;
    let doc: Document | null = null;
    try {
      doc = iframeRef.current?.contentDocument ?? null;
    } catch {
      doc = null;
    }
    if (!doc) return;
    const detachDockGuard = holdDockedFrame(doc);

    const activateSource = (): boolean => {
      if (isDashboardPreview) return false;
      const tab = tabId ? displayedPaneShortcutSource(tabId) : undefined;
      if (!tab || tab.type !== "browser") return false;
      if (useUiStore.getState().activePaneId === tab.sessionId) useUiStore.getState().bumpFocusRevision();
      useUiStore.getState().setActivePaneId(tab.sessionId);
      return true;
    };
    const ignoredPointerTarget = (target: EventTarget | null): boolean => {
      const element = target as Element | null;
      return Boolean(element?.closest?.("button,a,input,textarea,select,iframe,[contenteditable='true']"));
    };
    const modified = (event: PointerEvent): boolean => event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    let pendingClick: { pointerId: number; x: number; y: number; selection: string } | null = null;
    const pointerDown = (event: PointerEvent): void => {
      pendingClick = null;
      if (event.button !== 0 || modified(event) || ignoredPointerTarget(event.target)) return;
      pendingClick = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        selection: doc.getSelection()?.toString().trim() ?? "" };
    };
    const pointerUp = (event: PointerEvent): void => {
      const pending = pendingClick;
      pendingClick = null;
      if (!pending || pending.pointerId !== event.pointerId || event.button !== 0
        || modified(event) || ignoredPointerTarget(event.target)
        || Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > 5) return;
      const selection = doc.getSelection()?.toString().trim() ?? "";
      if (selection && selection !== pending.selection) return;
      activateSource();
    };
    const pointerCancel = (): void => { pendingClick = null; };
    doc.addEventListener("pointerdown", pointerDown, true);
    doc.addEventListener("pointerup", pointerUp, true);
    doc.addEventListener("pointercancel", pointerCancel, true);
    const detachPointerActivation = (): void => {
      pendingClick = null;
      doc.removeEventListener("pointerdown", pointerDown, true);
      doc.removeEventListener("pointerup", pointerUp, true);
      doc.removeEventListener("pointercancel", pointerCancel, true);
    };

    const forwardShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (
        isEditing &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        event.stopPropagation();
        saveCurrentArtifactRef.current();
        return;
      }

      if (
        isEditing &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "b"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (doc.execCommand("bold")) recordFrameChange(doc);
        return;
      }

      if (
        isEditing &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "i"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (doc.execCommand("italic")) recordFrameChange(doc);
        return;
      }

      const actions = getActionsForEvent(event);
      if (actions.length === 0) return;
      // Hidden or closing documents can leave queued events behind. Never send
      // their routing keys to whichever terminal happened to be active before.
      if (isDashboardPreview) {
        if (!actions.every(action => DASHBOARD_PREVIEW_ACTIONS.has(action))) return;
      } else if (!activateSource()) return;

      if (actions.includes("pane.zoom.toggle")) {
        event.preventDefault();
        event.stopPropagation();
        onZoomToggle?.();
        return;
      }

      const forwarded = new KeyboardEvent("keydown", {
        key: event.key,
        code: event.code,
        location: event.location,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        repeat: event.repeat,
        bubbles: true,
        cancelable: true,
      });

      // Dashboard column actions are handled by the parent document's capture
      // listener; its toggle then bubbles to AppShell's window listener.
      const target = isDashboardPreview ? (iframeRef.current?.ownerDocument ?? document) : window;
      const handled = !target.dispatchEvent(forwarded) || forwarded.defaultPrevented;
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    doc.addEventListener("keydown", forwardShortcut, true);
    const detachPreviewLinks = installPreviewLinkHandler(doc, {
      allowLocalDocuments: !isEditing && rendersThemedSrcDoc(sourceKind),
      openLocal: (path) => {
        const openLocalPath = onOpenLocalPathRef.current;
        if (openLocalPath) openLocalPath(path);
        else revealInExplorer(path).catch((caught) => {
          setError(caught instanceof Error ? caught.message : String(caught));
        });
      },
      onError: (caught) => setError(caught instanceof Error ? caught.message : String(caught)),
    });

    if (!isEditing) {
      const previewDoc = doc;
      const cleanups: Array<() => void> = [
        () => previewDoc.removeEventListener("keydown", forwardShortcut, true),
        detachPointerActivation,
        detachPreviewLinks,
        detachDockGuard,
      ];

      if (rendersThemedSrcDoc(sourceKind)) {
        applyMarkdownPreviewAppearance(previewDoc, appearanceRef.current);
      }

      inputCleanupRef.current = () => {
        for (const cleanup of cleanups) cleanup();
      };
      return;
    }

    editedFrame.current = doc;
    const markDirty = () => recordFrameChange(doc);
    const editor = editorHost(doc);
    const rememberSelection = () => {
      const selection = doc?.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (editor?.contains(range.commonAncestorContainer)) {
        selectionRangeRef.current = range.cloneRange();
      }
    };
    doc.addEventListener("selectionchange", rememberSelection);
    doc.addEventListener("keyup", rememberSelection);
    doc.addEventListener("mouseup", rememberSelection);
    doc.addEventListener("input", markDirty);
    doc.addEventListener("cut", markDirty);
    doc.addEventListener("paste", markDirty);
    inputCleanupRef.current = () => {
      detachPreviewLinks();
      detachPointerActivation();
      detachDockGuard();
      doc.removeEventListener("keydown", forwardShortcut, true);
      doc.removeEventListener("selectionchange", rememberSelection);
      doc.removeEventListener("keyup", rememberSelection);
      doc.removeEventListener("mouseup", rememberSelection);
      doc.removeEventListener("input", markDirty);
      doc.removeEventListener("cut", markDirty);
      doc.removeEventListener("paste", markDirty);
    };
    editor?.focus();
  }, [getActionsForEvent, isDashboardPreview, isEditing, onZoomToggle, sourceKind, tabId, recordFrameChange]);

  const getEditableDocument = useCallback((): Document | null => {
    return iframeRef.current?.contentDocument ?? null;
  }, []);

  const handleCommand = useCallback((command: ArtifactEditorCommand, value?: ArtifactEditorCommandValue) => {
    const doc = getEditableDocument();
    if (!doc) return;
    restoreEditorSelection(doc, selectionRangeRef.current);
    let changed = false;

    switch (command) {
      case "bold":
        changed = doc.execCommand("bold");
        break;
      case "italic":
        changed = doc.execCommand("italic");
        break;
      case "alignLeft":
        changed = doc.execCommand("justifyLeft");
        break;
      case "alignCenter":
        changed = doc.execCommand("justifyCenter");
        break;
      case "alignRight":
        changed = doc.execCommand("justifyRight");
        break;
      case "indent":
        changed = doc.execCommand("indent");
        break;
      case "outdent":
        changed = doc.execCommand("outdent");
        break;
      case "fontFamily":
        if (value) {
          changed = doc.execCommand("fontName", false, value);
          normalizeGeneratedFontTags(doc);
        }
        break;
      case "fontSize":
        if (value) {
          changed = doc.execCommand("fontSize", false, htmlFontSizeForPointSize(value));
          normalizeGeneratedFontTags(doc, value);
        }
        break;
      case "heading":
        changed = doc.execCommand("formatBlock", false, "h2");
        break;
      case "bulletList":
        changed = doc.execCommand("insertUnorderedList");
        break;
      case "numberedList":
        changed = doc.execCommand("insertOrderedList");
        break;
      case "link": {
        const href = window.prompt("URL");
        if (href) {
          restoreEditorSelection(doc, selectionRangeRef.current);
          changed = doc.execCommand("createLink", false, href);
        }
        break;
      }
      case "equation": {
        const expression = window.prompt("Equation");
        if (expression?.trim()) {
          restoreEditorSelection(doc, selectionRangeRef.current);
          changed = insertEquation(doc, expression.trim());
        }
        break;
      }
      case "addRow":
      case "addColumn":
      case "deleteRow":
      case "deleteColumn":
        changed = runTableCommand(doc, command);
        break;
    }

    if (changed) recordFrameChange(doc);
  }, [getEditableDocument, recordFrameChange]);

  const handleSave = useCallback(async () => {
    captureFrame();
    const sent = getArtifactDraft(draftKey);
    if (!sourcePath || !sourceKind || !canUseInAppEditor || loading || !sent?.dirty || sent.saving) return;
    const saving = Symbol();
    putArtifactDraft(draftKey, { ...sent, saving, error: undefined, warning: undefined });
    setError(null);
    try {
      const format = sent.markdownFormat;
      const content = (format?.bom ? "\uFEFF" : "")
        + (format?.crlf ? sent.content.replace(/\r?\n/g, "\r\n") : sent.content);
      let result: SaveEditableArtifactResult;
      try {
        result = await saveEditableArtifact(
          sourcePath, sourceKind, content, resolvedPreviewPath, sent.sourceMtimeMs ?? undefined, sent.sourceRevision,
          sent.sourceIdentity,
        );
      } catch (error) {
        if ((error instanceof Error ? error.message : String(error)) !== "原本が変わった") throw error;
        if (getArtifactDraft(draftKey)?.saving !== saving) return;
        const overwrite = await confirm("原本がほかで変更されています。上書きしますか？", {
          kind: "warning", okLabel: "上書きする", cancelLabel: "やめる",
        });
        const latest = getArtifactDraft(draftKey);
        if (latest?.saving !== saving) return;
        if (!overwrite) {
          putArtifactDraft(draftKey, { ...latest, saving: undefined });
          return;
        }
        result = await saveEditableArtifact(
          sourcePath, sourceKind, content, resolvedPreviewPath, undefined, undefined, sent.sourceIdentity,
        );
      }
      const current = getArtifactDraft(draftKey);
      if (current?.saving !== saving) return;
      if (!sameArtifactPath(result.sourcePath, sent.sourcePath)) {
        throw new Error("保存先が元の資料と異なるため、未保存の変更を残しました。");
      }
      const stillDirty = current.revision !== sent.revision;
      putArtifactDraft(draftKey, {
        ...current, saving: undefined, dirty: stillDirty, sourceMtimeMs: result.sourceMtimeMs ?? null,
        sourceRevision: result.sourceRevision,
        warning: result.previewWarning ? "保存しました。プレビューを作れませんでした。" : undefined,
      });
      // Capture this tab's callbacks, even when another tab is now displayed.
      if (!result.previewWarning) onSaved(result);
      onDirtyChange(stillDirty);
    } catch (caught) {
      const current = getArtifactDraft(draftKey);
      if (current?.saving === saving) {
        putArtifactDraft(draftKey, { ...current, saving: undefined, error: String(caught) });
      }
    }
  }, [canUseInAppEditor, captureFrame, draftKey, loading, onDirtyChange, onSaved, resolvedPreviewPath, sourceKind, sourcePath]);

  useEffect(() => {
    saveCurrentArtifactRef.current = () => {
      void handleSave();
    };
  }, [handleSave]);

  const discardPending = useRef(false);
  const handleDiscard = useCallback(async (reload: boolean) => {
    if (discardPending.current) return;
    const before = getArtifactDraft(draftKey);
    if (before?.dirty ?? isDirty) {
      const request = editLoadRequestRef.current;
      discardPending.current = true;
      try {
        const accepted = await confirm(reload ? "未保存の変更を破棄して読み直しますか？" : "未保存の変更を破棄しますか？", {
          title: "資料の編集", kind: "warning", okLabel: reload ? "読み直す" : "破棄する", cancelLabel: "キャンセル",
        });
        const current = getArtifactDraft(draftKey);
        // A frame snapshot can replace the draft without changing the edit.
        if (!accepted || !browserRootRef.current || request !== editLoadRequestRef.current
          || current?.saving || current?.dirty !== before?.dirty
          || (current?.editId ?? current) !== (before?.editId ?? before)) return;
      } finally {
        discardPending.current = false;
      }
    }
    if (reload) {
      if (before) {
        if (snapshotTimer.current !== undefined) captureFrame();
        void startEdit();
      } else {
        setLocalReloadKey((value) => value + 1);
      }
      return;
    }
    const root = browserRootRef.current;
    // Toolbar mousedown deliberately keeps focus in the editor. Cancel removes
    // Markdown's textarea and replaces the edit iframe (its React key changes).
    // Only edit content/tools disappear; surviving tools and outside focus stay.
    const active = root?.ownerDocument.activeElement;
    if (root && active instanceof HTMLElement && root.contains(active)
      && (active === markdownEditorRef.current || active === iframeRef.current
        || active.closest("[data-artifact-edit-controls]"))) {
      capturePaneFocusReturn(root, null)(active);
    }
    inputCleanupRef.current?.();
    inputCleanupRef.current = null;
    discardArtifactDraft(draftKey);
    setEditableSrcDoc("");
    selectionRangeRef.current = null;
    setError(null);
    onDirtyChangeRef.current(false);
  }, [captureFrame, draftKey, isDirty, startEdit]);

  const handleRevealSource = useCallback(() => {
    const targetPath = sourcePath ?? resolvedPreviewPath;
    if (!targetPath) return;
    revealInExplorer(targetPath).catch((caught: unknown) => {
      console.warn("[artifactEditor] reveal source location failed", caught);
      setError(caught instanceof Error ? caught.message : String(caught));
    });
  }, [resolvedPreviewPath, sourcePath]);

  const handleOpenSource = useCallback(() => {
    const targetPath = sourcePath ?? resolvedPreviewPath;
    if (!targetPath) return;
    openWithDefault(targetPath).catch((caught: unknown) => {
      console.warn("[artifactEditor] open source failed", caught);
      setError(caught instanceof Error ? caught.message : String(caught));
    });
  }, [resolvedPreviewPath, sourcePath]);

  const iframeSources = resolveBrowserIframeSources({
    isEditing,
    editableSrcDoc,
    readOnlySrcDoc,
    assetSrc: src,
    // The preview written to disk is painted in the stylesheet's own light
    // colours; showing it first would flash a white page in a dark workspace.
    awaitReadOnlySrcDoc:
      rendersThemedSrcDoc(sourceKind)
      && loadsRenderedDocument
      && Boolean(sourcePath)
      && !readOnlyLoadFailed,
  });

  return (
    <div
      ref={browserRootRef}
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--cmux-popover, #1e1e1e)",
        overflow: "hidden",
      }}
    >
      <ArtifactEditorToolbar
        canEdit={canEdit}
        isEditing={isEditing}
        isDirty={dirty}
        isBusy={busy}
        isSourceMode={isEditing && sourceKind === "markdown"}
        sourcePath={sourcePath ?? (scriptsDisabled ? resolvedPreviewPath : undefined)}
        sourceKind={sourceKind}
        scriptsDisabled={scriptsDisabled}
        onStartEdit={startEdit}
        onSave={handleSave}
        onCancel={() => void handleDiscard(false)}
        onReload={() => void handleDiscard(true)}
        onRevealSource={handleRevealSource}
        onOpenSource={handleOpenSource}
        onCommand={handleCommand}
      />
      {showsChildWebview && tabId && supportsHtmlReviewDraft() && (
        <HtmlReviewDraftBar
          key={`${tabId}:${resolvedPreviewPath}`}
          tabId={tabId}
          sourcePath={sourcePath ?? resolvedPreviewPath}
          previewPath={resolvedPreviewPath}
          reloadKey={`${reloadKey}:${localReloadKey}`}
        />
      )}
      {(error || draft?.warning) && (
        <div
          style={{
            flex: "0 0 auto",
            padding: "6px 10px",
            fontSize: "var(--cmux-text-12)",
            // Mixed from the theme's error colour rather than pinned to one
            // palette's idea of red, so the strip stays legible on a light theme
            // instead of putting pale pink on dark maroon wherever it lands.
            color: "var(--status-error)",
            background: "color-mix(in srgb, var(--status-error) 18%, var(--cmux-surface))",
            borderBottom: "1px solid color-mix(in srgb, var(--status-error) 35%, transparent)",
          }}
        >
          {error ?? draft?.warning}
        </div>
      )}
      {/* PDFs use the native viewer. A read-only HTML preview is a child
          webview placed over the host below. Everything else is a document the
          app rendered, in a frame that runs no scripts. */}
      {showsChildWebview ? (
        <div
          data-web-pane-host-tab-id={tabId}
          data-html-preview-host="true"
          style={{
            flex: 1,
            minHeight: 0,
            width: "100%",
            // What shows through until the webview has painted, and behind it
            // if the rectangle is ever a fraction larger than the view.
            background: "white",
          }}
        />
      ) : sourceKind === "pdf" ? (
        <embed
          data-browser-pane-tab-id={tabId}
          key={`${resolvedPreviewPath}#${reloadKey}#${localReloadKey}`}
          src={src}
          type="application/pdf"
          title={sourcePath ?? htmlPath}
          style={{
            flex: 1,
            minHeight: 0,
            width: "100%",
            border: "none",
            display: "block",
            background: "white",
          }}
        />
      ) : isEditing && sourceKind === "markdown" ? (
        <textarea
          ref={markdownEditorRef}
          value={draft.content}
          spellCheck
          title={sourcePath ?? htmlPath}
          onChange={(event) => updateContent(event.currentTarget.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
              event.preventDefault();
              event.stopPropagation();
              saveCurrentArtifactRef.current();
            }
          }}
          style={{
            flex: 1,
            minHeight: 0,
            width: "100%",
            boxSizing: "border-box",
            border: "none",
            outline: "none",
            resize: "none",
            padding: "18px 22px",
            // Consolas, Cascadia Mono and Yu Gothic UI are all Windows fonts.
            // None exists on macOS, so this editor fell through to the generic
            // monospace — the same failure the terminal had, still sitting here
            // after that one was fixed. --cmux-font-mono leads with the face
            // bundled with the app, so it resolves identically everywhere.
            background: "var(--cmux-bg-solid)",
            color: "var(--cmux-text)",
            caretColor: "var(--cmux-accent)",
            fontFamily: "var(--cmux-font-mono)",
            fontSize: "var(--cmux-text-14)",
            lineHeight: 1.65,
            tabSize: 2,
            whiteSpace: "pre-wrap",
          }}
        />
      ) : (
      <iframe
        ref={iframeRef}
        data-browser-pane-tab-id={tabId}
        key={
          isEditing
            ? "edit-" + localReloadKey
            : `${resolvedPreviewPath}#${reloadKey}#${localReloadKey}`
        }
        src={iframeSources.src}
        srcDoc={iframeSources.srcDoc}
        sandbox={isEditing ? "allow-popups allow-same-origin" : "allow-popups allow-same-origin"}
        title={sourcePath ?? htmlPath}
        onLoad={handleFrameLoad}
        style={{
          flex: 1,
          minHeight: 0,
          width: "100%",
          border: "none",
          display: "block",
          // The frame's own colour shows while the document loads, so for a
          // Markdown preview it is the page colour the theme is about to paint.
          background: rendersThemedSrcDoc(sourceKind)
            ? markdownAppearance.palette.vars["--md-bg"]
            : "white",
        }}
      />
      )}
    </div>
  );
}

export default memo(BrowserPane);
