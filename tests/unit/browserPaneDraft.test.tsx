// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dialogs from "../../src/lib/appConfirmation";
import BrowserPane from "../../src/components/workspace/BrowserPane";
import { artifactEditorStrings as labels } from "../../src/components/workspace/artifactEditorStrings";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { browserTabNeedsReload } from "../../src/stores/workspaceLayoutStore";
import { readEditableArtifact, saveEditableArtifact, type SaveEditableArtifactResult } from "../../src/lib/ipc";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => "http://asset.localhost/" + encodeURIComponent(path),
  isTauri: () => false, invoke: vi.fn(), Channel: class {},
}));
vi.mock("../../src/lib/ipc", async original => ({
  ...await original<object>(), readEditableArtifact: vi.fn(), saveEditableArtifact: vi.fn(),
}));

const originalDashboard = useDashboardViewStore.getState();
const dashboard = useDashboardViewStore.getState;
const path = "C:/docs/plan.md";
const saved = { sourcePath: "c:\\docs\\plan.md", previewPath: "C:\\cache\\edited.html", backupPath: "C:\\docs\\plan.md.bak" };
const dirty = vi.fn();
const onSaved = vi.fn();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  vi.mocked(readEditableArtifact).mockReset().mockImplementation(async sourcePath => ({
    sourcePath, sourceKind: sourcePath.endsWith(".md") ? "markdown" : sourcePath.endsWith(".html") ? "html" : "office",
    rawContent: "# First", content: "<p>First</p>", sourceMtimeMs: 17,
  }));
  vi.mocked(saveEditableArtifact).mockReset().mockResolvedValue(saved);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

async function hide() {
  await act(async () => root.render(null));
}

afterEach(async () => {
  vi.spyOn(dialogs, "confirm").mockResolvedValue(true);
  await act(async () => host.querySelector<HTMLButtonElement>('button[title="' + labels.discardEdits + '"]')?.click());
  await act(async () => root.unmount());
  host.remove();
  useDashboardViewStore.setState(originalDashboard, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(tabId: string, sourcePath = path, reloadKey = 0, isDirty = false) {
  await act(async () => root.render(<BrowserPane tabId={tabId} sourcePath={sourcePath}
    sourceKind={sourcePath.endsWith(".md") ? "markdown" : sourcePath.endsWith(".html") ? "html" : "office"}
    htmlPath={reloadKey ? "C:/cache/edited.html" : "C:/cache/original.html"} reloadKey={reloadKey}
    isDirty={isDirty} onDirtyChange={v => dirty(tabId, v)} onSaved={result => onSaved(tabId, result)} />));
}

async function showDashboard() {
  const column = dashboard().previewColumn!;
  await act(async () => root.render(<BrowserPane {...column} isDashboardPreview
    onDirtyChange={dashboard().setPreviewDirty} onSaved={dashboard().applyPreviewSaved} />));
}

async function click(title: string) {
  const button = host.querySelector<HTMLButtonElement>('button[title="' + title + '"]')!;
  expect(button?.disabled).toBe(false);
  await act(async () => button.click());
}

async function loadEditorFrame() {
  const frame = host.querySelector("iframe")!;
  const source = frame.srcdoc;
  await act(async () => { frame.removeAttribute("srcdoc"); frame.src = "about:blank"; });
  const doc = frame.contentDocument!;
  doc.open(); doc.write(source); doc.close();
  await act(async () => frame.dispatchEvent(new Event("load")));
  return doc;
}

const editor = () => host.querySelector("textarea");
async function type(text: string) {
  const field = editor()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("BrowserPane in-memory edits", () => {
  it("keeps distinct tabs on one source across tab switches and workspace eviction", async () => {
    await show("A");
    await click(labels.startEdit);
    await type("only A");
    await show("B");
    expect(editor()).toBeNull();
    await click(labels.startEdit);
    await type("only B");
    await hide();
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await show("A", path, 0, true);
    expect(editor()?.value).toBe("only A");
    expect(host.textContent).toContain(labels.statusDirtyPill);
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls[0].slice(0, 3)).toEqual([path, "markdown", "only A"]);
    await show("B", path, 0, true);
    expect(editor()?.value).toBe("only B");
  });

  it.each(["close", "toggle"] as const)("restores the dashboard draft after %s and forgets a confirmed replacement", async action => {
    dashboard().openView();
    const info = { sourcePath: path, sourceKind: "markdown" as const, previewPath: "C:/cache/plan.html" };
    await act(async () => dashboard().openOrReloadPreviewColumn(info));
    await showDashboard();
    await click(labels.startEdit);
    await type("dashboard notes");
    dashboard()[action]();
    await hide();
    dashboard().openView();
    await showDashboard();
    expect(editor()?.value).toBe("dashboard notes");
    expect(dashboard().previewColumn?.isDirty).toBe(true);
    vi.spyOn(dialogs, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => dashboard().openOrReloadPreviewColumn(info));
    await showDashboard();
    expect(editor()?.value).toBe("dashboard notes");
    await act(async () => dashboard().openOrReloadPreviewColumn(info));
    await showDashboard();
    expect(editor()).toBeNull();
    expect(dashboard().previewColumn?.isDirty).toBe(false);
  });

  it("retains the source version and draft through a failed save and an intervening disk change", async () => {
    const { artifactDraftKey, getArtifactDraft } = await import("../../src/stores/artifactDraftStore");
    await show("retry");
    await click(labels.startEdit);
    await type("still mine");
    vi.mocked(saveEditableArtifact).mockRejectedValueOnce(new Error("write failed"));
    await click("元のファイルに保存");
    await hide();
    vi.mocked(readEditableArtifact).mockResolvedValueOnce({
      sourcePath: path, sourceKind: "markdown", rawContent: "new on disk", content: "<p>new on disk</p>", sourceMtimeMs: 18,
    });
    await show("retry", path, 0, true);
    expect(editor()?.value).toBe("still mine");
    expect(host.textContent).toContain("write failed");
    const key = artifactDraftKey("retry", path);
    expect(getArtifactDraft(key)).toMatchObject({ sourceMtimeMs: 17, dirty: true });
    vi.mocked(saveEditableArtifact).mockResolvedValueOnce({ ...saved, sourceMtimeMs: 19 });
    await click("元のファイルに保存");
    expect(getArtifactDraft(key)).toMatchObject({ sourceMtimeMs: 19, dirty: false });
  });

  it("keeps editing after a Windows save with different separators and drive case", async () => {
    await show("win");
    await click(labels.startEdit);
    await type("<!-- keep -->\n\n# New");
    await click("元のファイルに保存");
    await show("win", path, 1);
    expect(editor()?.value).toBe("<!-- keep -->\n\n# New");
    expect(host.textContent).toContain(labels.statusEditingPill);
    expect(dirty).toHaveBeenLastCalledWith("win", false);
  });

  it("recognizes Windows preview and source aliases without folding file names", () => {
    const tab = { id: "windows", sessionId: "s", agentId: "agent", sourcePath: path,
      previewPath: "C:/cache/edited.html", sourceMtimeMs: 1 };
    const info = { ...saved, sourceKind: "markdown" as const, sourceMtimeMs: 1 };
    expect(browserTabNeedsReload(tab, info)).toBe(false);
    expect(browserTabNeedsReload(tab, { ...info, sourcePath: "C:/docs/Plan.md" })).toBe(true);
  });

  it("keeps newer text dirty when the previous save lands on a different tab", async () => {
    let resolve!: (result: SaveEditableArtifactResult) => void;
    vi.mocked(saveEditableArtifact).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await show("slow");
    await click(labels.startEdit);
    await type("sent");
    await click("元のファイルに保存");
    await type("sent and newer");
    await show("other", "C:/docs/other.md");
    await act(async () => resolve(saved));
    expect(onSaved).not.toHaveBeenCalledWith("other", saved);
    expect(dirty).not.toHaveBeenCalledWith("other", false);
    await show("slow", path, 1, true);
    expect(editor()?.value).toBe("sent and newer");
    expect(host.textContent).toContain(labels.statusDirtyPill);
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls[1][2]).toBe("sent and newer");
  });

  it.each([labels.discardEdits, labels.reloadFromDisk])("waits once for %s and protects later edits", async action => {
    let answer!: (accepted: boolean) => void;
    const ask = vi.spyOn(dialogs, "confirm").mockImplementation(() => new Promise<boolean>(resolve => { answer = resolve; }));
    await show("editing");
    await click(labels.startEdit);
    await type("notes");
    await click(action);
    await click(action);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(editor()?.value).toBe("notes");
    await act(async () => answer(false));
    expect(editor()?.value).toBe("notes");

    await click(action);
    await type("newer notes");
    await act(async () => answer(true));
    expect(editor()?.value).toBe("newer notes");

    await click(action);
    await act(async () => answer(true));
    expect(ask).toHaveBeenCalledTimes(3);
    if (action === labels.reloadFromDisk) expect(editor()?.value).toBe("# First");
    else expect(editor()).toBeNull();
  });

  it.each([false, true])("keeps all Word lines after indenting a middle line (split page=%s)", async split => {
    const file = "C:/docs/indent.docx";
    const before = '<p data-mycmux-line="0">一行目の文です。</p><h2 data-mycmux-line="1">第1章　はじめに</h2>'
      + '<p data-mycmux-line="2"><br></p><p data-mycmux-line="3" style="text-align:center">'
      + '三行目に<a href="https://example.com/">リンク</a>があります<sup>1</sup>。</p>';
    const middle = '<p data-mycmux-line="4"><strong>太字</strong>の四行目です。</p>';
    const after = '<table data-mycmux-line="5"><tbody><tr><td>甲</td><td>乙</td></tr></tbody></table>'
      + '<p data-mycmux-line="6">最後の行です。</p>';
    const indent = '<blockquote style="margin: 0 0 0 40px; border: none; padding: 0px;">';
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: file, sourceKind: "office", content: before + middle + after, sourceRevision: 0,
    });
    vi.mocked(saveEditableArtifact).mockResolvedValue({ ...saved, sourcePath: file, sourceRevision: 1 });
    await show("indent-" + split, file);
    await click(labels.startEdit);
    const doc = await loadEditorFrame();
    const page = doc.querySelector<HTMLElement>("main.mycmux-doc-page")!;
    const focus = vi.spyOn(page, "focus");
    const selection = doc.getSelection()!;
    selection.selectAllChildren(page.querySelector('[data-mycmux-line="4"]')!);
    doc.dispatchEvent(new Event("selectionchange"));
    selection.selectAllChildren(doc.body);
    doc.dispatchEvent(new Event("selectionchange"));
    let selected = "";
    // Replay the two browser results. jsdom has no editing commands.
    doc.execCommand = vi.fn((command: string) => {
      if (command !== "indent") return false;
      selected = selection.toString();
      if (split) {
        const sheet = (html: string) => '<main class="mycmux-doc-page" contenteditable="true">' + html + "</main>";
        doc.body.innerHTML = sheet(before) + indent + sheet(middle) + "</blockquote>" + sheet(after);
      } else {
        page.innerHTML = before + indent + middle + "</blockquote>" + after;
      }
      return true;
    });
    await click(labels.indent);
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls[0][2]).toBe(before + indent + middle + "</blockquote>" + after);
    expect(doc.body.hasAttribute("contenteditable")).toBe(false);
    expect(page.getAttribute("contenteditable")).toBe("true");
    expect(page.getAttribute("spellcheck")).toBe("true");
    expect(focus).toHaveBeenCalled();
    expect(selected).toBe("太字の四行目です。");
    if (!split) expect(doc.querySelectorAll("main")).toHaveLength(1);
  });

  it.each(["ul", "ol"])("keeps the original Word line on a %s without creating empty paragraphs", async tag => {
    const file = "C:/docs/list.docx";
    const first = '三行目に<a href="https://example.com/">リンク</a>があります<sup>1</sup>。';
    const second = "<strong>太字</strong>の四行目です。";
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: file, sourceKind: "office", content: '<p data-mycmux-line="3" style="text-align:center">'
        + first + '</p><p data-mycmux-line="4">' + second + "</p>",
    });
    vi.mocked(saveEditableArtifact).mockResolvedValue({ ...saved, sourcePath: file });
    await show("list-" + tag, file);
    await click(labels.startEdit);
    const doc = await loadEditorFrame();
    const paragraph = doc.querySelector("p")!;
    const list = doc.createElement(tag);
    list.innerHTML = "<li>" + first + "</li><li>" + second + "</li>";
    paragraph.nextElementSibling!.remove();
    paragraph.replaceChildren(list);
    await act(async () => doc.dispatchEvent(new Event("input")));
    await click("元のファイルに保存");
    const body = new DOMParser().parseFromString(vi.mocked(saveEditableArtifact).mock.calls[0][2], "text/html").body;
    expect(body.children).toHaveLength(1);
    expect(body.querySelector(tag + '[data-mycmux-line="3"]')?.innerHTML).toBe(list.innerHTML);
    expect(body.firstElementChild?.getAttribute("style")).toBe("text-align:center");
    expect(paragraph.firstChild).toBe(list);
  });

  it("keeps HTML editing on the body even with a page-shaped element", async () => {
    const file = "C:/docs/edit.html";
    const content = '<main class="mycmux-doc-page"><p>First</p></main><p>Last</p>';
    vi.mocked(readEditableArtifact).mockResolvedValue({ sourcePath: file, sourceKind: "html", content });
    vi.mocked(saveEditableArtifact).mockResolvedValue({ ...saved, sourcePath: file });
    await show("html-body", file);
    await click(labels.startEdit);
    const doc = await loadEditorFrame();
    expect(doc.body.getAttribute("contenteditable")).toBe("true");
    expect(doc.querySelector("main")?.hasAttribute("contenteditable")).toBe(false);
    await act(async () => doc.dispatchEvent(new Event("input")));
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls[0][2]).toContain("<body>" + content + "</body>");
  });

  it("saves an HTML edit with the file's own scripts and embedded data", async () => {
    const file = "X:/team/chart.html";
    const head = '<script src="chart.js" defer=""></script>';
    const data = '<script id="data" type="application/json">{"rows": ["a < b", 2]}</script><script>window.sample = "&amp;";</script>';
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: file, sourceKind: "html", content: `<!doctype html><html><head>${head}</head><body><h1>Before</h1>${data}</body></html>`,
    });
    vi.mocked(saveEditableArtifact).mockResolvedValue({ ...saved, sourcePath: file });
    await show("html-script", file);
    await click(labels.startEdit);
    expect(host.querySelector("iframe")!.getAttribute("sandbox")).not.toContain("allow-scripts");
    const doc = await loadEditorFrame();
    await act(async () => {
      doc.querySelector("h1")!.textContent = "After";
      doc.dispatchEvent(new Event("input"));
    });
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls[0][2])
      .toBe(`<!doctype html>\n<html><head>${head}</head><body><h1>After</h1>${data}</body></html>\n`);
  });

  it("keeps Word edits after a refused save and retries once the equation is restored", async () => {
    const file = "C:/docs/equation.docx";
    const reason = "変更した段落や表に数式があるため、保存できません。上の「既定のアプリで開く」を押してください。";
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: file, sourceKind: "office", content: '<p>First</p><p><span class="mycmux-equation">1</span></p>',
    });
    vi.mocked(saveEditableArtifact).mockRejectedValueOnce(reason).mockResolvedValueOnce({ ...saved, sourcePath: file });
    await show("word-retry", file);
    await click(labels.startEdit);
    const doc = await loadEditorFrame();
    const equation = doc.querySelector(".mycmux-equation")!;
    await act(async () => {
      doc.querySelector("p")!.textContent = "Keep this edit";
      equation.textContent = "2";
      doc.dispatchEvent(new Event("input"));
    });
    await click("元のファイルに保存");
    expect(host.textContent).toContain(reason);
    expect(host.textContent).toContain(labels.statusDirtyPill);
    expect(doc.body.textContent).toContain("Keep this edit");
    expect(equation.textContent).toBe("2");
    expect(onSaved).not.toHaveBeenCalled();

    await act(async () => {
      equation.textContent = "1";
      doc.dispatchEvent(new Event("input"));
    });
    await click("元のファイルに保存");
    const retry = vi.mocked(saveEditableArtifact).mock.calls[1][2];
    expect(retry).toContain("Keep this edit");
    expect(retry).toContain('<span class="mycmux-equation">1</span>');
    expect(onSaved).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain(reason);
    expect(dirty).toHaveBeenLastCalledWith("word-retry", false);
  });

  it.each(["docx", "html"])("restores the edited %s frame and discards only on confirmation", async ext => {
    const file = "C:/docs/plan." + ext;
    await show(ext, file);
    await click(labels.startEdit);
    const doc = await loadEditorFrame();
    await act(async () => {
      doc.querySelector("p")!.textContent = "unsaved frame";
      doc.dispatchEvent(new Event("input"));
    });
    await hide();
    await show(ext, file, 0, true);
    expect(host.querySelector("iframe")?.srcdoc ?? "").toContain("unsaved frame");
    vi.spyOn(dialogs, "confirm").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await click(labels.discardEdits);
    expect(host.querySelector("iframe")?.srcdoc ?? "").toContain("unsaved frame");
    await click(labels.discardEdits);
    await hide();
    await show(ext, file);
    expect(host.querySelector("iframe")?.srcdoc ?? "").not.toContain("unsaved frame");
  });
});

describe("editor R2 frame snapshots and source saves", () => {
  it.each(["html", "docx"])("serializes %s only after 300 ms idle and before unmount", async ext => {
    const file = "C:/docs/large." + ext;
    await show("many-" + ext, file);
    await click(labels.startEdit);
    const doc = await loadEditorFrame();
    const clone = vi.spyOn(ext === "docx" ? doc.body : doc.documentElement, "cloneNode");
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 20; ++i) {
        await act(async () => {
          doc.querySelector("p")!.textContent = "typing " + i;
          doc.dispatchEvent(new Event("input"));
          vi.advanceTimersByTime(20);
        });
      }
      expect(clone).not.toHaveBeenCalled();
      expect(host.textContent).toContain(labels.statusDirtyPill);
      await act(async () => { vi.advanceTimersByTime(280); });
      expect(clone).toHaveBeenCalledTimes(1);
      doc.querySelector("p")!.textContent = "latest before hiding";
      await hide();
      expect(clone).toHaveBeenCalledTimes(2);
      await show("many-" + ext, file, 0, true);
      expect(host.querySelector("iframe")?.srcdoc).toContain("latest before hiding");
    } finally { vi.useRealTimers(); }
  });

  it.each([17, null])("keeps each tab's revision for one source with unchanged mtime %s", async mtime => {
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: path, sourceKind: "markdown", rawContent: "original", content: "",
      sourceMtimeMs: mtime, sourceRevision: 0,
    });
    for (const tab of ["first", "second"]) {
      await show(`${tab}-${mtime}`);
      await click(labels.startEdit);
      await type(tab);
    }
    vi.mocked(saveEditableArtifact).mockResolvedValueOnce({ ...saved, sourceMtimeMs: mtime, sourceRevision: 1 });
    await click("元のファイルに保存");
    await type("second again");
    await click("元のファイルに保存");
    await show(`first-${mtime}`, path, 0, true);
    await click("元のファイルに保存");
    const observed = mtime ?? undefined;
    expect(vi.mocked(saveEditableArtifact).mock.calls.map(call => [call[2], call[4], call[5]])).toEqual([
      ["second", observed, 0], ["second again", observed, 1], ["first", observed, 0],
    ]);
  });

  it.each([false, true])("asks before overwriting a changed source (overwrite=%s)", async overwrite => {
    const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(overwrite);
    const id = "conflict-" + overwrite;
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: path, sourceKind: "markdown", rawContent: "original", content: "",
      sourceMtimeMs: 17, sourceRevision: 4,
    });
    await show(id);
    await click(labels.startEdit);
    await type("local edit");
    vi.mocked(saveEditableArtifact).mockRejectedValueOnce("原本が変わった");
    await click("元のファイルに保存");
    expect(answer).toHaveBeenCalledExactlyOnceWith("原本がほかで変更されています。上書きしますか？",
      expect.objectContaining({ okLabel: "上書きする", cancelLabel: "やめる" }));
    const calls = vi.mocked(saveEditableArtifact).mock.calls;
    expect(calls[0][4]).toBe(17);
    expect(calls[0][5]).toBe(4);
    expect(calls).toHaveLength(overwrite ? 2 : 1);
    if (overwrite) {
      expect(calls[1][4]).toBeUndefined();
      expect(calls[1][5]).toBeUndefined();
      expect(calls[1][2]).toBe("local edit");
    }
    await hide();
    await show(id, path, 0, !overwrite);
    expect(editor()?.value).toBe("local edit");
    expect(host.textContent).toContain(overwrite ? labels.statusEditingPill : labels.statusDirtyPill);
  });

  it("keeps the edit when the drive leads to another share, even after agreeing to overwrite", async () => {
    const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(true);
    const identity = "\\\\server\\docs\\plan.md";
    const moved = "ドライブの割り当て先が、編集を始めたときと違うため、保存しませんでした。";
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: path, sourceKind: "markdown", rawContent: "original", content: "",
      sourceMtimeMs: 17, sourceRevision: 4, sourceIdentity: identity,
    });
    await show("moved-share");
    await click(labels.startEdit);
    await type("local edit");
    vi.mocked(saveEditableArtifact).mockRejectedValueOnce("原本が変わった").mockRejectedValueOnce(moved);
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls.map(call => call.slice(4))).toEqual([
      [17, 4, identity], [undefined, undefined, identity],
    ]);
    expect(answer).toHaveBeenCalledOnce();
    // Asked again, the save stops before the question.
    vi.mocked(saveEditableArtifact).mockRejectedValueOnce(moved);
    await click("元のファイルに保存");
    expect(answer).toHaveBeenCalledOnce();
    expect(editor()?.value).toBe("local edit");
    expect(host.textContent).toContain(moved);
    expect(host.textContent).toContain(labels.statusDirtyPill);
  });

  it.each(["a\r\nb\r\n", "\uFEFFa\nb\n", "\uFEFFa\r\nb\r\n"])("preserves the original newline and BOM after typing in %j", async raw => {
    vi.mocked(readEditableArtifact).mockResolvedValue({
      sourcePath: path, sourceKind: "markdown", rawContent: raw, content: "", sourceMtimeMs: 37,
    });
    await show("format-" + raw.length);
    await click(labels.startEdit);
    expect(editor()?.value).toBe("a\nb\n");
    await type(editor()!.value + "c");
    await click("元のファイルに保存");
    expect(vi.mocked(saveEditableArtifact).mock.calls[0][2]).toBe(raw + "c");
  });

  it("clears dirty state and shows a warning when only preview generation failed", async () => {
    vi.mocked(saveEditableArtifact).mockResolvedValueOnce({ ...saved, previewPath: "", previewWarning: true });
    await show("warning");
    await click(labels.startEdit);
    await type("already written");
    await click("元のファイルに保存");
    expect(host.textContent).toContain("保存しました。プレビューを作れませんでした。");
    expect(dirty).toHaveBeenLastCalledWith("warning", false);
    expect(editor()?.value).toBe("already written");
    expect(host.querySelector<HTMLButtonElement>('button[title="保存する変更はありません"]')?.disabled).toBe(true);
  });
});
