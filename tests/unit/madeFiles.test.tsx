// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  metadata: {} as Record<string, { cwd: string }>,
  workspaces: [] as never[],
  disk: new Map<string, { createdAt: number | null; modifiedAt: number }>(),
  times: vi.fn(),
  resolve: vi.fn(),
  reveal: vi.fn(),
  openPath: vi.fn(),
  preview: vi.fn(),
  openPreviewPane: vi.fn(),
}));

vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "C:/Users/test" }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("../../src/lib/ipc", () => ({
  localFileTimes: mocks.times,
  resolveLocalPathLinks: mocks.resolve,
  localLinkDrives: async () => "C",
  isDirectory: async () => false,
  revealPathInExplorer: mocks.reveal,
  openPathWithDefaultApp: mocks.openPath,
  previewArtifactUriForSessionV2: mocks.preview,
}));
vi.mock("../../src/components/terminal/terminalCache", () => ({
  getTerminalWriteCounter: () => 0,
  registerTerminalCacheEvictionCleanup: () => {},
}));
vi.mock("../../src/stores/workspaceStore", () => ({
  usePaneMetadataStore: (select: (state: typeof mocks) => unknown) => select(mocks),
  useWorkspaceListStore: (select: (state: typeof mocks) => unknown) => select(mocks),
  useWorkspaceLayoutStore: (select: (state: { openOrReloadHtmlPreviewPane: typeof mocks.openPreviewPane }) => unknown) => select({ openOrReloadHtmlPreviewPane: mocks.openPreviewPane }),
}));

import { clearMadeFilesCache, MadeFiles, type MadeFilesProps } from "../../src/components/dashboard/MadeFiles";
import { clearLocalPathResolutionCache } from "../../src/components/terminal/terminalLinkProvider";

const CWD = "C:\\work";
const SINCE = 1_000_000;

let container: HTMLDivElement;
let root: Root;

/** The text resolver finds what is on the disk, as the longest prefix of each candidate. */
function resolveFromDisk(candidates: string[]) {
  const flat = (path: string) => path.replace(/\\/g, "/");
  return candidates.map((candidate) => {
    const found = [...mocks.disk.keys()]
      .filter((path) => flat(candidate).startsWith(flat(path)))
      .sort((left, right) => right.length - left.length)[0];
    return found ? { existingPrefix: candidate.slice(0, found.length), isDir: false } : null;
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  clearMadeFilesCache();
  clearLocalPathResolutionCache();
  mocks.disk.clear();
  mocks.resolve.mockReset().mockImplementation(async (candidates: string[]) => resolveFromDisk(candidates));
  mocks.times.mockReset().mockImplementation(async (paths: string[]) => paths.flatMap((path) => {
    const times = mocks.disk.get(path.replace(/\//g, "\\"));
    return times ? [{ path, ...times, changedAt: Math.max(times.createdAt ?? 0, times.modifiedAt) }] : [];
  }));
  mocks.reveal.mockReset().mockResolvedValue(undefined);
  mocks.openPath.mockReset().mockResolvedValue(undefined);
  mocks.preview.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function made(name: string, modifiedAt = SINCE + 1, createdAt: number | null = null): string {
  const path = `${CWD}\\${name}`;
  mocks.disk.set(path, { createdAt, modifiedAt });
  return path;
}

async function render(props: Partial<MadeFilesProps>): Promise<void> {
  await act(async () => {
    root.render(<MadeFiles text="" written={[]} cwd={CWD} since={SINCE} {...props} />);
  });
  await act(async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  });
}

const names = () => [...container.querySelectorAll("li a")].map((link) => link.textContent);
const title = () => container.querySelector(".cmux-made-files-title")?.textContent;

describe("MadeFiles", () => {
  it("lists full paths and bare names in the order the reply mentions them", async () => {
    const full = made("out\\answers_v3.docx");
    const list = made("changes.xlsx");

    await render({ text: `changes.xlsx にまとめた。本体は \`${full}\` にある。`, written: [list] });

    expect(names()).toEqual(["changes.xlsx", "answers_v3.docx"]);
    expect(title()).toBe("できた物 2 件");
    expect(container.querySelector("li a")?.getAttribute("title")).toBe(list);
  });

  it("adds a written file when only its name is in the reply", async () => {
    const deep = made("out\\直した一覧.xlsx");
    const unnamed = made("out\\notes.md");

    await render({ text: "直した一覧.xlsxを作った。", written: [deep, unnamed] });

    expect(names()).toEqual(["直した一覧.xlsx"]);
  });

  it("takes a relative written path from the working folder", async () => {
    made("out\\slides.pptx");

    await render({ text: "slides.pptx を作った", written: ["out/slides.pptx"] });

    expect(names()).toEqual(["slides.pptx"]);
  });

  it("does not read a name inside a longer file name", async () => {
    const short = made("out\\port.docx");

    await render({ text: "report.docx を直した", written: [short] });

    expect(container.querySelector(".cmux-made-files")).toBeNull();
  });

  it("does not use a full path to name a file in another folder", async () => {
    const shown = made("first\\報告.pdf");
    const other = made("second\\報告.pdf");

    await render({ text: shown, written: [other, shown] });

    expect(mocks.times).toHaveBeenCalledWith([shown]);
    expect(names()).toEqual(["報告.pdf"]);
    expect(container.querySelector("li a")?.getAttribute("title")).toBe(shown);
  });

  it.each([
    ["its full path", "案内文は `/Users/edu/hikari/mock_1212/案内.md` に置きました。"],
    ["its full path right after prose", "案内文は/Users/edu/hikari/mock_1212/案内.mdに置きました。"],
    ["the last folder of its path", "案内文は（hikari/mock_1212/案内.md）です。"],
  ])("finds a written file by %s where the link resolver does not know the path", async (_, text) => {
    // On a Mac only /Volumes starts a link, and nothing answers for the folder of the terminal here.
    mocks.resolve.mockImplementation(async (candidates: string[]) => candidates.map(() => null));
    mocks.disk.set("\\Users\\edu\\hikari\\mock_1212\\案内.md", { createdAt: null, modifiedAt: SINCE + 1 });

    await render({ text, written: ["/Users/edu/hikari/mock_1212/案内.md"], cwd: "/Users/edu/hikari" });

    expect(names()).toEqual(["案内.md"]);
  });

  it("leaves out a written file when the reply names the same file name in another folder", async () => {
    mocks.resolve.mockImplementation(async (candidates: string[]) => candidates.map(() => null));

    await render({
      text: "前の版は /Users/edu/other/案内.md と old/mock_1212/案内.md と /Volumes/mock_1212/案内.md と //server/hikari/mock_1212/案内.md です。",
      written: ["/Users/edu/hikari/mock_1212/案内.md"], cwd: "/Users/edu/hikari",
    });

    expect(names()).toEqual([]);
  });

  it("counts a separate mention after a name inside a path", async () => {
    const full = made("out\\最終 報告.pdf");
    const separate = made("other\\報告.pdf");
    const index = made("other\\目次.md");

    await render({ text: `${full}、目次.md、報告.pdf`, written: [separate, index] });

    expect(names()).toEqual(["最終 報告.pdf", "目次.md", "報告.pdf"]);
  });

  it("rejects parts of longer Japanese names and compound extensions", async () => {
    const short = made("out\\報告.pdf");

    await render({ text: "最終報告.pdf、報告.pdf.bak、報告.pdf控え.zip", written: [short] });

    expect(names()).toEqual([]);
    expect(mocks.times).not.toHaveBeenCalled();
  });

  it("shows one row for one file, however it is spelled", async () => {
    const full = made("report.docx");

    await render({ text: `report.docx を直した。場所は C:/work/report.docx と **${full}**`, written: [full] });

    expect(names()).toEqual(["report.docx"]);
  });

  it("finds a path wrapped in Markdown emphasis", async () => {
    const full = made("out\\bold.pdf");

    await render({ text: `できた: **${full}**` });

    expect(names()).toEqual(["bold.pdf"]);
  });

  it("leaves out program code, settings files and folders", async () => {
    const written = [made("app.ts"), made("config.json"), made("run.py"), made("assets.zip"), `${CWD}\\missing.pdf`];

    await render({ text: "app.ts config.json run.py assets.zip missing.pdf C:\\work\\out\\", written });

    expect(names()).toEqual(["assets.zip"]);
  });

  it("drops files that are older than the turn", async () => {
    const written = [made("old.docx", SINCE - 1), made("now.docx", SINCE)];

    await render({ text: "old.docx と now.docx", written });

    expect(names()).toEqual(["now.docx"]);
  });

  it("accepts either file time from the start through ten seconds after the reply", async () => {
    const until = SINCE + 5_000;
    const late = until + 10_001;
    const written = [
      made("created.pdf", late, SINCE),
      made("edited.pdf", until + 10_000, SINCE - 1),
      made("copied.pdf", SINCE + 1, late),
      made("later.pdf", late, SINCE - 1),
      made("older.pdf", SINCE - 1),
    ];

    await render({ text: "created.pdf edited.pdf copied.pdf later.pdf older.pdf", written, until });

    expect(names()).toEqual(["created.pdf", "edited.pdf", "copied.pdf"]);
  });

  it("checks the reply time again when only the end changes", async () => {
    const props = { text: "later.pdf", written: [made("later.pdf", SINCE + 30_000)] };

    await render({ ...props, until: null });
    expect(names()).toEqual(["later.pdf"]);
    await render({ ...props, until: SINCE + 1_000 });
    expect(names()).toEqual([]);
    await render({ ...props, until: SINCE + 20_000 });
    expect(names()).toEqual(["later.pdf"]);
    expect(mocks.times).toHaveBeenCalledTimes(3);
  });

  it("draws nothing without a file or without a start time", async () => {
    const full = made("report.docx", SINCE - 1);
    await render({ text: `${full} を読んだ` });
    expect(container.innerHTML).toBe("");

    made("report.docx");
    mocks.times.mockClear();
    await render({ text: `${full} を直した`, since: null });
    expect(container.innerHTML).toBe("");
    expect(mocks.times).not.toHaveBeenCalled();
  });

  it("shows five files and opens the rest from one button", async () => {
    const written = Array.from({ length: 7 }, (_, index) => made(`sheet${index}.xlsx`));
    const text = written.map((path) => path.split("\\").pop()).join("、");

    await render({ text, written });
    expect(names()).toHaveLength(5);
    expect(title()).toBe("できた物 7 件");

    const more = container.querySelector<HTMLButtonElement>(".cmux-made-files-more")!;
    expect(more.textContent).toBe("ほか 2 件");
    act(() => more.click());
    expect(names()).toHaveLength(7);
    expect(container.querySelector(".cmux-made-files-more")).toBeNull();
    // A click without a pointer count is a keyboard press.
    expect(document.activeElement?.textContent).toBe("sheet5.xlsx");

    act(() => root.unmount());
    root = createRoot(container);
    await render({ text, written });
    expect(names()).toHaveLength(7);
  });

  it("opens a file the way a link in the reply does, and reveals it in its folder", async () => {
    const full = made("report.docx");
    await render({ text: `${full} を直した` });

    await act(async () => container.querySelector<HTMLAnchorElement>("li a")!.click());
    expect(mocks.openPath).toHaveBeenCalledWith(full);

    const reveal = container.querySelector<HTMLButtonElement>(".cmux-made-files-reveal")!;
    expect(reveal.getAttribute("aria-label")).toBe("フォルダを開く");
    await act(async () => reveal.click());
    expect(mocks.reveal).toHaveBeenCalledWith(full);
  });

  it("previews inside the app when the conversation can", async () => {
    const full = made("page.html");
    const info = { sourcePath: full };
    mocks.preview.mockResolvedValue(info);
    const openInDashboardPreview = vi.fn();
    await render({
      text: `${full} を作った`,
      context: { workspaceId: "w", paneId: "p", sessionId: "s", canPreviewInternally: true, openInDashboardPreview },
    });

    await act(async () => container.querySelector<HTMLAnchorElement>("li a")!.click());

    expect(mocks.preview).toHaveBeenCalledWith("s", full);
    expect(openInDashboardPreview).toHaveBeenCalledWith(info);
  });

  it("says why a file or folder could not be opened", async () => {
    const full = made("report.docx");
    mocks.openPath.mockRejectedValue("missing");
    mocks.reveal.mockRejectedValue("denied");
    await render({ text: `${full} を直した` });

    await act(async () => container.querySelector<HTMLAnchorElement>("li a")!.click());
    expect(container.querySelector("[role=alert]")?.textContent).toBe("開けませんでした: missing");

    await act(async () => container.querySelector<HTMLButtonElement>(".cmux-made-files-reveal")!.click());
    expect(container.querySelector("[role=alert]")?.textContent).toBe("開けませんでした: denied");
  });

  it("asks once for the same reply and again when the reply or the start changes", async () => {
    const full = made("report.docx");
    const text = `${full} を直した`;
    await render({ text });
    await render({ text, written: [] });
    expect(mocks.times).toHaveBeenCalledTimes(1);

    await render({ text: `${text}。` });
    expect(mocks.times).toHaveBeenCalledTimes(2);

    await render({ text, since: SINCE + 2 });
    expect(mocks.times).toHaveBeenCalledTimes(3);
    expect(container.innerHTML).toBe("");
  });

  it("drops deleted and out-of-turn files when the reply is reopened", async () => {
    const gone = made("gone.pdf");
    const edited = made("edited.pdf");
    const kept = made("kept.pdf");
    const props = { text: "gone.pdf edited.pdf kept.pdf", written: [gone, edited, kept], until: SINCE + 1_000 };
    await render(props);
    expect(names()).toEqual(["gone.pdf", "edited.pdf", "kept.pdf"]);

    act(() => root.unmount());
    mocks.disk.delete(gone);
    made("edited.pdf", SINCE + 20_000);
    root = createRoot(container);
    await render(props);

    expect(mocks.times).toHaveBeenCalledTimes(2);
    expect(names()).toEqual(["kept.pdf"]);
    expect(title()).toBe("できた物 1 件");

    act(() => root.unmount());
    mocks.disk.delete(kept);
    root = createRoot(container);
    await render(props);
    expect(mocks.times).toHaveBeenCalledTimes(3);
    expect(container.querySelector(".cmux-made-files")).toBeNull();
  });

  it("asks again later when nothing was found, and at once after a failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const full = made("report.docx", SINCE - 1);
    const text = `${full} を直した`;
    const remount = async () => {
      act(() => root.unmount());
      root = createRoot(container);
      await render({ text });
    };
    await render({ text });
    await remount();
    expect(mocks.times).toHaveBeenCalledTimes(1);

    made("report.docx");
    vi.setSystemTime(Date.now() + 61_000);
    mocks.times.mockRejectedValueOnce("busy");
    await remount();
    expect(names()).toEqual([]);
    await remount();
    expect(names()).toEqual(["report.docx"]);
  });

  it("turns the folder button into an icon below 360px", () => {
    const css = readFileSync("src/components/dashboard/MadeFiles.css", "utf8");
    expect(css).toMatch(/@container cmux-made-files \(max-width: 359px\)[\s\S]*span \{ display: none; \}[\s\S]*svg \{ display: block; \}/);
  });
});

describe("MadeFiles after a second file is chosen", () => {
  it("drops the failure of an open that finishes after another file's folder button", async () => {
    let fail!: (reason: unknown) => void;
    mocks.openPath.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    made("one.pdf");
    made("two.pdf");
    await act(async () => root.render(<MadeFiles text="one.pdf two.pdf" written={[]} cwd={CWD} since={SINCE} />));
    await vi.waitFor(() => expect(container.querySelectorAll("li")).toHaveLength(2));
    await act(async () => container.querySelectorAll("a")[0].click());
    expect(mocks.openPath).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelectorAll<HTMLButtonElement>(".cmux-made-files-reveal")[1].click());
    await act(async () => fail("access denied"));
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(container.querySelector(".cmux-dashboard-path-actions")).toBeNull();
  });
});
