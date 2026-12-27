import type { ILink, Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homeDir } from "@tauri-apps/api/path";
import { clickedFileExists, isDirectory, isLocalDocumentPath, localLinkDrives, resolveLocalPathLinks } from "../../src/lib/ipc";
import { getTerminalWriteCounter } from "../../src/components/terminal/terminalCache";

vi.mock("@tauri-apps/api/path", () => ({
  homeDir: vi.fn(),
}));

vi.mock("../../src/lib/ipc", () => ({
  clickedFileExists: vi.fn(),
  isDirectory: vi.fn(),
  isLocalDocumentPath: vi.fn(),
  localLinkDrives: vi.fn(),
  resolveLocalPathLinks: vi.fn(),
}));

vi.mock("../../src/components/terminal/terminalCache", () => ({
  getTerminalWriteCounter: vi.fn(() => 0),
  registerTerminalCacheEvictionCleanup: vi.fn(),
}));

import {
  HTTP_LINK_REGEX,
  clearLocalPathResolutionCache,
  findBareLocalPathCandidates,
  findLocalFilePathLinks,
  isArtifactPreviewUri,
  isDirectoryLikeUri,
  mergeResolvedPathLinkMatches,
  registerArtifactLinkProvider,
  resolveDirectoryOnClick,
  resolveTextLocalPathLinks,
} from "../../src/components/terminal/terminalLinkProvider";

const mockedResolveLocalPathLinks = vi.mocked(resolveLocalPathLinks);
const mockedIsDirectory = vi.mocked(isDirectory);
const mockedLocalLinkDrives = vi.mocked(localLinkDrives);
const mockedHomeDir = vi.mocked(homeDir);
const mockedGetTerminalWriteCounter = vi.mocked(getTerminalWriteCounter);
let nextSessionId = 0;

type HarnessLine = {
  text: string;
  isWrapped?: boolean;
  columns?: number;
};

type HarnessCell = { chars: string; width: number };

/// Display width, matching how xterm lays wide glyphs across two cells.
function harnessCharWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  const isWide = (code >= 0x1100 && code <= 0x115f)
    || code === 0x2329
    || code === 0x232a
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6);
  return isWide ? 2 : 1;
}

/// Build the cell row xterm would hold for `text`: wide glyphs occupy a cell
/// plus a zero-width spacer, and every column past the written text stays
/// unwritten (`NULL_CELL_CHAR`), which is what distinguishes a row the TUI
/// ended early from one that filled the terminal.
function buildHarnessCells(text: string, columns?: number): { cells: HarnessCell[]; columns: number } {
  const cells: HarnessCell[] = [];
  for (const char of text) {
    const width = harnessCharWidth(char);
    cells.push({ chars: char, width });
    if (width === 2) {
      cells.push({ chars: "", width: 0 });
    }
  }
  const totalColumns = Math.max(columns ?? cells.length, cells.length);
  while (cells.length < totalColumns) {
    cells.push({ chars: "", width: 1 });
  }
  return { cells, columns: totalColumns };
}

function createLinkProviderHarness(
  input: string | HarnessLine[],
  getCwd?: () => string | undefined,
  sessionId = `terminal-link-test-${nextSessionId++}`,
) {
  let provider: Parameters<Terminal["registerLinkProvider"]>[0] | undefined;
  let renderListener: Parameters<Terminal["onRender"]>[0] | undefined;
  const sourceLines = typeof input === "string" ? [{ text: input }] : input;
  const lines = sourceLines.map(({ text, isWrapped = false, columns }) => {
    const { cells, columns: totalColumns } = buildHarnessCells(text, columns);
    // xterm renders unwritten cells as spaces when asked for the untrimmed row.
    const rawText = cells.map((cell) => (cell.width === 0 ? "" : cell.chars || " ")).join("");
    return {
      isWrapped,
      length: totalColumns,
      translateToString: (trimRight?: boolean) => (trimRight ? rawText.trimEnd() : rawText),
      getCell: (index: number) => {
        const cell = cells[index];
        if (!cell) return undefined;
        return { getWidth: () => cell.width, getChars: () => cell.chars };
      },
    };
  });
  const term = {
    rows: lines.length,
    buffer: {
      active: {
        length: lines.length,
        viewportY: 0,
        baseY: 0,
        getLine: (index: number) => lines[index],
      },
    },
    registerLinkProvider: (registered: Parameters<Terminal["registerLinkProvider"]>[0]) => {
      provider = registered;
      return { dispose: vi.fn() };
    },
    onRender: (listener: Parameters<Terminal["onRender"]>[0]) => {
      renderListener = listener;
      return { dispose: vi.fn() };
    },
  } as unknown as Terminal;
  const onActivate = vi.fn();
  const registration = registerArtifactLinkProvider(term, sessionId, onActivate, getCwd);

  return {
    dispose: registration.dispose,
    onActivate,
    provideLinks: (bufferLineNumber = 1) =>
      new Promise<ILink[] | undefined>((resolve) => {
        provider!.provideLinks(bufferLineNumber, resolve);
      }),
    requestLinks: (callback: (links: ILink[] | undefined) => void, bufferLineNumber = 1) => {
      provider!.provideLinks(bufferLineNumber, callback);
    },
    scroll: () => {
      Object.assign(term.buffer.active, { viewportY: term.buffer.active.viewportY + 1 });
      renderListener?.({ start: 0, end: Math.max(0, lines.length - 1) });
    },
    render: () => renderListener?.({ start: 0, end: Math.max(0, lines.length - 1) }),
  };
}

describe("C1b-B19 HTTP link truncation", () => {
  it.each(["https://example.test/a", "http://example.test", "https://example.test/a?b=c"])(
    "ends the link before a display ellipsis: %s", url => {
      expect(`${url}…`.match(HTTP_LINK_REGEX)?.[0]).toBe(url);
      expect(`${url}…continued`.match(HTTP_LINK_REGEX)?.[0]).toBe(url);
    },
  );
});

describe("terminal local file path links", () => {
  it("limits a long wrapped paragraph to 4096 nearby characters without changing the local link", async () => {
    const rows: HarnessLine[] = Array.from({ length: 80 }, () => ({ text: "noise ".repeat(20), isWrapped: true }));
    rows[10] = { text: "C:/far/report.txt " + "noise ".repeat(16), isWrapped: true };
    rows[40] = { text: "C:/near/report.txt " + "noise ".repeat(16), isWrapped: true };
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map((candidate) =>
      candidate.startsWith("C:/near/report.txt") ? { existingPrefix: "C:/near/report.txt", isDir: false } : null));
    const harness = createLinkProviderHarness(rows);
    try {
      const links = await harness.provideLinks(41);
      expect(links?.map((link) => link.text)).toContain("C:/near/report.txt");
      expect(mockedResolveLocalPathLinks.mock.calls.flatMap(([candidates]) => candidates)
        .some((candidate) => candidate.includes("C:/far/"))).toBe(false);
      expect(links?.find((link) => link.text === "C:/near/report.txt")?.range).toEqual({
        start: { x: 1, y: 41 }, end: { x: 18, y: 41 },
      });
    } finally { harness.dispose(); }
  });
  beforeEach(() => {
    vi.mocked(clickedFileExists).mockReset();
    mockedIsDirectory.mockReset().mockResolvedValue(false);
    mockedLocalLinkDrives.mockReset().mockResolvedValue("CDX");
    mockedResolveLocalPathLinks.mockReset();
    mockedHomeDir.mockReset();
    mockedGetTerminalWriteCounter.mockReset();
    mockedGetTerminalWriteCounter.mockReturnValue(0);
    clearLocalPathResolutionCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    "X:\\team docs\\report 2026.html",
    "y:/team/report.md",
    "\\\\?\\X:\\docs\\manual.pdf",
    "file:///X:/docs/notes.docx",
    "file:///X%3A/docs/notes.docx",
    "/x/team/report.xlsx",
    "/Volumes/team docs/配布資料.pdf",
    "/Volumes/External Disk/chart.html",
    "file:///Volumes/team/report.md",
    "\\\\server\\team docs\\report 2026.html",
    "//server/team/report.html",
  ])("does not look up %s on render, scroll, hover or dashboard display", async (path) => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { platform: path.includes("/Volumes/") ? "MacIntel" : "Win32" });
    mockedLocalLinkDrives.mockResolvedValue("CD");
    const line = 'open "' + path + '"';
    const harness = createLinkProviderHarness(line, () => "C:\\work");
    try {
      harness.render();
      await vi.advanceTimersByTimeAsync(250);
      harness.scroll();
      await vi.advanceTimersByTimeAsync(250);
      const links = await harness.provideLinks();
      expect(links?.map(link => link.text)).toEqual([path]);
      expect(isArtifactPreviewUri(path)).toBe(true);
      expect(await resolveTextLocalPathLinks(line, "C:\\work")).toEqual([
        { text: path, index: 6, endIndex: 6 + path.length, activationUri: path },
      ]);
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(isLocalDocumentPath).not.toHaveBeenCalled();
      expect(harness.onActivate).not.toHaveBeenCalled();
      const click = {} as MouseEvent;
      links![0].activate(click, path);
      expect(harness.onActivate).toHaveBeenCalledWith(path, click);
    } finally { harness.dispose(); }
  });

  it.each([
    ["X:\\work", "X:\\work\\"],
    ["\\\\server\\share", "\\\\server\\share\\"],
    ["/Volumes/share", "/Volumes/share/"],
  ])("keeps relative links under %s clickable without checking the share", async (cwd, base) => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    mockedLocalLinkDrives.mockResolvedValue("C");
    const text = "docs/report.md notes.pdf を確認";
    const links = await resolveTextLocalPathLinks(text, cwd);
    expect(links.map(link => link.activationUri)).toEqual([base + "docs/report.md", base + "notes.pdf"]);
    expect(links.map(link => link.text)).toEqual(["docs/report.md", "notes.pdf"]);
    expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
  });

  it.each([
    ["X:\\team\\docs", "X:\\team\\docs", "X:\\team\\docs\\"],
    ["X:\\team\\docs に置いた", "X:\\team\\docs", "X:\\team\\docs\\"],
    ["X:\\案件\\docs。", "X:\\案件\\docs", "X:\\案件\\docs\\"],
    ["/Volumes/team/docs", "/Volumes/team/docs", "/Volumes/team/docs/"],
    ["X:\\team\\Makefile", "X:\\team\\Makefile", "X:\\team\\Makefile"],
  ])("waits for a click to identify the shared path in %s", async (line, path, target) => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { platform: path.startsWith("/Volumes/") ? "MacIntel" : "Win32" });
    mockedLocalLinkDrives.mockResolvedValue("CD");
    mockedIsDirectory.mockResolvedValue(!path.endsWith("Makefile"));
    const harness = createLinkProviderHarness(line, () => "C:\\work");
    try {
      harness.render();
      await vi.advanceTimersByTimeAsync(250);
      harness.scroll();
      await vi.advanceTimersByTimeAsync(250);
      const links = await harness.provideLinks();
      expect(links?.map(link => link.text)).toEqual([path]);
      expect(await resolveTextLocalPathLinks(line, "C:\\work")).toEqual([
        { text: path, index: 0, endIndex: path.length, activationUri: path, checkDirectoryOnClick: true },
      ]);
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(mockedIsDirectory).not.toHaveBeenCalled();
      const click = {} as MouseEvent;
      links![0].activate(click, path);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockedIsDirectory).toHaveBeenCalledTimes(1);
      expect(mockedIsDirectory).toHaveBeenCalledWith(path);
      expect(harness.onActivate).toHaveBeenCalledWith(target, click);
    } finally { harness.dispose(); }
  });

  it.each(["X:\\team", "/Volumes/team", "\\\\server\\share"])(
    "does not assume versions, decimals or domains are files in %s", async cwd => {
      vi.stubGlobal("navigator", { platform: "Win32" });
      mockedLocalLinkDrives.mockResolvedValue("C");
      const text = "0.91.5 は 3.5 秒、example.com を見る";
      expect(await resolveTextLocalPathLinks(text, cwd)).toEqual([]);
      const harness = createLinkProviderHarness(text, () => cwd);
      try {
        expect(await harness.provideLinks()).toBeUndefined();
        const links = await resolveTextLocalPathLinks("docs/report.csv docs/build.123 notes.md", cwd);
        expect(links.map(link => link.text)).toEqual(["docs/report.csv", "notes.md"]);
        expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
        expect(mockedIsDirectory).not.toHaveBeenCalled();
      } finally { harness.dispose(); }
    },
  );

  it.each(["X:\\資料\\", "\\\\server\\share\\", "/Volumes/team/"])(
    "keeps the document suffix after a spaced version in %s", async base => {
      vi.stubGlobal("navigator", { platform: base.startsWith("/") ? "MacIntel" : "Win32" });
      mockedLocalLinkDrives.mockResolvedValue("C");
      for (const [name, left, right] of [
        ["報告.v2 最終.pdf", '"', '"'],
        ["報告.v2 最終.docx", "「", "」"],
        ["report.v3 final copy.xlsx", "", ""],
        ["report.2 final.pdf", "", ""],
        ["見積.ver2 修正.xlsx", "", ""],
        ["図版.rev3 差し替え.pptx", "", ""],
        ["plan.r2 final.docx", "", ""],
      ]) {
        const path = base + name;
        const line = left + path + right + " を開く";
        const harness = createLinkProviderHarness(line, () => "C:\\work");
        try {
          const links = await harness.provideLinks();
          expect(links?.map(link => link.text)).toEqual([path]);
          expect(isArtifactPreviewUri(links![0].text)).toBe(true);
          const click = {} as MouseEvent;
          links![0].activate(click, path);
          expect(harness.onActivate).toHaveBeenCalledWith(path, click);
          expect(await resolveTextLocalPathLinks(line, "C:\\work")).toEqual([
            { text: path, index: left.length, endIndex: left.length + path.length, activationUri: path },
          ]);
        } finally { harness.dispose(); }
      }
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(mockedIsDirectory).not.toHaveBeenCalled();
    },
  );

  it.each(["X:\\team\\", "\\\\server\\share\\", "/Volumes/team/"])(
    "keeps bare non-preview files clickable in a shared dashboard folder %s", async base => {
      vi.stubGlobal("navigator", { platform: base.startsWith("/") ? "MacIntel" : "Win32" });
      mockedLocalLinkDrives.mockResolvedValue("C");
      const names = ["report.csv", "figure.png", "archive.zip", "data.json"];
      const links = await resolveTextLocalPathLinks(names.join(" "), base.slice(0, -1));
      expect(links.map(link => link.text)).toEqual(names);
      expect(links.map(link => link.activationUri)).toEqual(names.map(name => base + name));
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(mockedIsDirectory).not.toHaveBeenCalled();
    },
  );

  it.each(["X:\\案件\\", "\\\\server\\share\\", "/Volumes/team/"])(
    "keeps dotted names and spaced parent folders intact without probing %s", async base => {
      vi.stubGlobal("navigator", { platform: base.startsWith("/") ? "MacIntel" : "Win32" });
      mockedLocalLinkDrives.mockResolvedValue("C");
      for (const name of [
        "No.1数学.pdf", "第1.5版/報告.xlsx", "2026.12.25納品/報告.xlsx", "報告.v2最終.docx",
        "v1.2 draft/a.md", "資料.pdf改訂版.docx", "資料.xlsx旧版/報告.pdf",
      ]) {
        const path = base + name.replace("/", base.endsWith("/") ? "/" : "\\");
        const harness = createLinkProviderHarness(path, () => "C:\\work");
        try {
          expect((await harness.provideLinks())?.map(link => link.text)).toEqual([path]);
          expect(await resolveTextLocalPathLinks(path, "C:\\work")).toEqual([
            { text: path, index: 0, endIndex: path.length, activationUri: path },
          ]);
        } finally { harness.dispose(); }
      }
      const bare = "No.1数学.pdf";
      expect(await resolveTextLocalPathLinks(bare, base)).toEqual([
        { text: bare, index: 0, endIndex: bare.length, activationUri: base + bare },
      ]);
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(mockedIsDirectory).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["X:\\案件\\docs に 2026/12/25 の版を置きました", ["X:\\案件\\docs"]],
    ["X:\\案件\\docs を 12/25 に開く", ["X:\\案件\\docs"]],
    ["X:/team 2026/12.pdf を見る", ["X:/team 2026/12.pdf"]],
    ["X:/動画/解説.mp4 と 台本.docx を置きました", ["X:/動画/解説.mp4"]],
    ["X:/a/01.mp3 02.mp3 script.pdf", ["X:/a/01.mp3"]],
    ["X:\\案件\\docs と X:\\案件\\img を見る", ["X:\\案件\\docs", "X:\\案件\\img"]],
    ["X:\\案件\\docs と https://example.com/x を見る", ["X:\\案件\\docs"]],
    ["X:\\案件\\docs と X:\\案件\\a.md を見る", ["X:\\案件\\docs", "X:\\案件\\a.md"]],
    ["X:\\team docs\\a と /Volumes/team/b を見る", ["X:\\team docs\\a", "/Volumes/team/b"]],
    ["X:\\案件\\docs と \\\\server\\share\\b.md", ["X:\\案件\\docs", "\\\\server\\share\\b.md"]],
  ] as const)("separates shared paths from later references in %s", async (line, expected) => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    mockedLocalLinkDrives.mockResolvedValue("C");
    const harness = createLinkProviderHarness(line, () => "C:\\work");
    try {
      expect((await harness.provideLinks())?.map(link => link.text)).toEqual(expected);
      const links = await resolveTextLocalPathLinks(line, "C:\\work");
      expect(links.map(link => link.activationUri)).toEqual(expected);
      expect(links.map(link => line.slice(link.index, link.endIndex))).toEqual(expected);
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(mockedIsDirectory).not.toHaveBeenCalled();
    } finally { harness.dispose(); }
  });

  it.each(["X:\\案件\\report.xlsx", "/Volumes/team/report.xlsx", "\\\\server\\share\\report.xlsx"])(
    "ends %s before Japanese prose and a later filename", async path => {
      vi.stubGlobal("navigator", { platform: "Win32" });
      mockedLocalLinkDrives.mockResolvedValue("C");
      const line = path + "を作り、docs を a.md に書きました";
      const harness = createLinkProviderHarness(line);
      try {
        expect((await harness.provideLinks())?.map(link => link.text)).toEqual([path]);
        expect((await resolveTextLocalPathLinks(line)).map(link => link.activationUri)).toEqual([path]);
        expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
        expect(mockedIsDirectory).not.toHaveBeenCalled();
      } finally { harness.dispose(); }
    },
  );

  it.each([
    ["file:///X%3A/team%20docs/notes", "X:/team docs/notes"],
    ["/x/team/docs", "x:/team/docs"],
    ["file:///Volumes/team/docs", "/Volumes/team/docs"],
  ])("checks the OS path for %s only on activation", async (uri, path) => {
    vi.stubGlobal("navigator", { platform: uri.includes("/Volumes/") ? "MacIntel" : "Win32" });
    mockedIsDirectory.mockResolvedValue(true);
    expect(await resolveDirectoryOnClick(uri)).toBe(uri + "/");
    expect(mockedIsDirectory).toHaveBeenCalledWith(path);
  });

  it.each(["file://server/share/docs", "file:///%2Fserver/share/docs"])(
    "does not turn %s into a filesystem lookup of another host", async uri => {
      expect(await resolveDirectoryOnClick(uri)).toBe(uri);
      expect(mockedIsDirectory).not.toHaveBeenCalled();
    },
  );

  it("keeps an unsupported shared file available to the dashboard without probing it", async () => {
    const file = "\\\\server\\team docs\\table.csv";
    const links = await resolveTextLocalPathLinks(file, "C:\\work");
    expect(links.map(link => link.activationUri)).toEqual([file]);
    expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
  });

  it("stops a bare file at Japanese punctuation on a mounted volume", async () => {
    const links = await resolveTextLocalPathLinks("資料.pdf。", "/Volumes/share");
    expect(links.map(link => link.activationUri)).toEqual(["/Volumes/share/資料.pdf"]);
    expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
  });

  it("only probes known local drives in a mixed batch", async () => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    mockedLocalLinkDrives.mockResolvedValue("CD");
    mockedResolveLocalPathLinks.mockImplementation(async candidates => candidates.map(
      existingPrefix => ({ existingPrefix, isDir: false }),
    ));
    const local = "d:/local/file.md";
    const other = "K:/team files/talk.docx";
    const links = await resolveTextLocalPathLinks('"' + local + '" "' + other + '"');
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledWith([local]);
    expect(links.map(link => link.activationUri)).toEqual([local, other]);
  });

  it("does not probe an unknown drive even if drive detection fails", async () => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    mockedLocalLinkDrives.mockRejectedValue(new Error("no drive table"));
    const links = await resolveTextLocalPathLinks("T:/offline/report.xlsx");
    expect(links.map(link => link.text)).toEqual(["T:/offline/report.xlsx"]);
    expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
  });

  it.each(["X:\\work\\", "\\\\server\\share\\", "/Volumes/team/"])(
    "resolves a product version and filename in %s only after the click", async base => {
      vi.useFakeTimers();
      vi.stubGlobal("navigator", { platform: base.startsWith("/") ? "MacIntel" : "Win32" });
      mockedLocalLinkDrives.mockResolvedValue("CD");
      const text = "mycmux-0.91.5 CHANGELOG.md";
      const harness = createLinkProviderHarness(text, () => base);
      try {
        harness.render();
        await vi.advanceTimersByTimeAsync(250);
        harness.scroll();
        await vi.advanceTimersByTimeAsync(250);
        const links = await harness.provideLinks();
        expect(links?.map(link => link.text)).toEqual([text]);
        expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
        expect(clickedFileExists).not.toHaveBeenCalled();
        const click = {} as MouseEvent;
        vi.mocked(clickedFileExists).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        links![0].activate(click, text);
        await vi.advanceTimersByTimeAsync(0);
        expect(clickedFileExists).toHaveBeenCalledWith(base + text);
        expect(harness.onActivate).toHaveBeenCalledWith(base + "CHANGELOG.md", click);
        links![0].activate(click, text);
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.onActivate).toHaveBeenLastCalledWith(base + text, click);
        vi.mocked(clickedFileExists).mockRejectedValueOnce(new Error("access denied"));
        links![0].activate(click, text);
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.onActivate).toHaveBeenNthCalledWith(3, base + text, click);
      } finally { harness.dispose(); }
    },
  );

  it("links a bare versioned document by its full name where it exists and keeps later links separate", async () => {
    const cwd = "D:\\work";
    const name = "見積.ver2 修正.xlsx";
    const csv = "集計.v3 最終.csv";
    const files = [name, "見積.ver2", "修正.xlsx", "A.docx", "B.xlsx", csv, "最終.csv"].map(file => cwd + "\\" + file);
    mockedResolveLocalPathLinks.mockImplementation(async candidates => candidates.map(candidate => {
      const existingPrefix = files.find(file => candidate.startsWith(file));
      return existingPrefix ? { existingPrefix, isDir: false } : null;
    }));

    expect(await resolveTextLocalPathLinks(name, cwd)).toEqual([
      { text: name, index: 0, endIndex: name.length, activationUri: files[0] },
    ]);
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledWith([files[0], files[2]]);
    const links = await resolveTextLocalPathLinks(name + " と A.docx と B.xlsx と " + csv, cwd);
    expect(links.map(link => link.text)).toEqual([name, "A.docx", "B.xlsx", csv]);

    files.shift();
    clearLocalPathResolutionCache();
    const last = "修正.xlsx";
    expect(await resolveTextLocalPathLinks(name, cwd)).toEqual([
      { text: last, index: name.indexOf(last), endIndex: name.length, activationUri: cwd + "\\" + last },
    ]);
  });

  it.each([
    ["0.91.5 の CHANGELOG.md を更新した", "CHANGELOG.md"],
    ["Python 3.12 main.py", "main.py"],
    ["12.5 KB  report.md", "report.md"],
    ["mycmux-0.91.5 の CHANGELOG.md を開く", "CHANGELOG.md"],
    ["v0.91.5 (released) notes.md", "notes.md"],
  ])("keeps the file after a version or a size clickable in %s", async (text, name) => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    mockedLocalLinkDrives.mockResolvedValue("CD");
    mockedResolveLocalPathLinks.mockImplementation(async candidates => candidates.map(candidate => (
      candidate.startsWith("D:\\work\\" + name) ? { existingPrefix: "D:\\work\\" + name, isDir: false } : null)));
    const index = text.indexOf(name);
    const range = { text: name, index, endIndex: index + name.length };
    expect(await resolveTextLocalPathLinks(text, "D:\\work")).toEqual([{ ...range, activationUri: "D:\\work\\" + name }]);
    const harness = createLinkProviderHarness(text, () => "D:\\work");
    try {
      expect((await harness.provideLinks())?.map(link => link.text)).toEqual([name]);
    } finally { harness.dispose(); }

    // No one can ask a shared drive which of the two names exists.
    mockedResolveLocalPathLinks.mockClear();
    expect(await resolveTextLocalPathLinks(text, "X:\\work")).toEqual([{ ...range, activationUri: "X:\\work\\" + name }]);
    expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
  });

  it("resolves bare and relative dashboard files against the supplied folder", async () => {
    mockedResolveLocalPathLinks.mockImplementation(async candidates => candidates.map(
      existingPrefix => ({ existingPrefix, isDir: false }),
    ));
    const links = await resolveTextLocalPathLinks("docs/file.md report.csv", "/Users/test");
    expect(links.map(link => link.activationUri)).toEqual(["/Users/test/docs/file.md", "/Users/test/report.csv"]);
  });

  it("offers a shared HTML document without probing the share on render or hover", async () => {
    vi.useFakeTimers();
    mockedResolveLocalPathLinks.mockResolvedValue([]);
    const path = "\\\\fileserver.example.test\\share\\report 2026.html";
    const harness = createLinkProviderHarness('open "' + path + '"', () => "C:\\work");
    try {
      harness.render();
      await vi.advanceTimersByTimeAsync(250);
      const links = await harness.provideLinks();
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(links?.map(link => link.text)).toEqual([path]);
      expect(isArtifactPreviewUri(path)).toBe(true);
      expect(harness.onActivate).not.toHaveBeenCalled();
      const click = {} as MouseEvent;
      links![0].activate(click, path);
      expect(harness.onActivate).toHaveBeenCalledWith(path, click);
    } finally { harness.dispose(); }
  });

  it.each([
    String.raw`\\a\docs\logo.png`,
    String.raw`\\a\docs`,
  ])("links only the shared document after %s without probing either path", async (first) => {
    const second = String.raw`\\b\docs\report 2026.html`;
    const line = `${first} ${second}`;
    const harness = createLinkProviderHarness(line, () => "C:\\work");
    try {
      const links = await harness.provideLinks();
      expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
      expect(links?.map(link => link.text)).toEqual([second]);
      expect(links![0].range).toEqual({
        start: { x: first.length + 2, y: 1 }, end: { x: line.length, y: 1 },
      });
      const click = {} as MouseEvent;
      links![0].activate(click, links![0].text);
      expect(harness.onActivate).toHaveBeenCalledWith(second, click);
    } finally { harness.dispose(); }
  });

  it("keeps spaces in unquoted share and file names for one or two documents", async () => {
    const first = String.raw`\\a\team docs\first draft.md`;
    const second = String.raw`\\b\other docs\report 2026.html`;
    for (const paths of [[first], [first, second]]) {
      const harness = createLinkProviderHarness(paths.join(" "), () => "C:\\work");
      try {
        const links = await harness.provideLinks();
        expect(mockedResolveLocalPathLinks).not.toHaveBeenCalled();
        expect(links?.map(link => link.text)).toEqual(paths);
      } finally { harness.dispose(); }
    }
  });

  it("does not offer a UNC document link for device paths or unrelated extensions", async () => {
    for (const text of [
      "\\\\?\\UNC\\fileserver.example.test\\share\\doc.html",
      "\\\\.\\pipe\\doc.html",
      "\\\\fileserver.example.test\\share\\doc.html.exe",
      "file://fileserver.example.test/share/doc.html",
    ]) {
      const harness = createLinkProviderHarness(text);
      try {
        expect(await harness.provideLinks()).toBeUndefined();
      } finally { harness.dispose(); }
    }
  });

  it("matches drive-letter paths with arbitrary extensions", () => {
    const links = findLocalFilePathLinks(
      String.raw`files: C:\Users\example\AppData\Local\report.pdf C:/Users/example/data.csv C:\tmp\note.txt C:\tmp\image.png`,
    );

    expect(links.map((link) => link.text)).toEqual([
      String.raw`C:\Users\example\AppData\Local\report.pdf`,
      "C:/Users/example/data.csv",
      String.raw`C:\tmp\note.txt`,
      String.raw`C:\tmp\image.png`,
    ]);
  });

  it("matches file URI and MSYS drive paths with arbitrary extensions", () => {
    const links = findLocalFilePathLinks(
      "see file:///C:/Users/example/report.pdf and /c/Users/example/data.csv",
    );

    expect(links.map((link) => link.text)).toEqual([
      "file:///C:/Users/example/report.pdf",
      "/c/Users/example/data.csv",
    ]);
  });

  it("matches a backtick-wrapped drive file", () => {
    const driveFile = "C:\\tmp\\report.md";
    expect(findLocalFilePathLinks(`open \`${driveFile}\``)[0].text).toBe(driveFile);
  });

  it("matches a backtick-wrapped drive directory", () => {
    const driveDirectory = "C:\\tmp\\reports\\";
    expect(findLocalFilePathLinks(`open \`${driveDirectory}\``)[0].text).toBe(driveDirectory);
  });

  it("matches a backtick-wrapped extension-less MSYS path", () => {
    const msysDirectory = "/c/tmp/reports";
    expect(findBareLocalPathCandidates(`open \`${msysDirectory}\``)[0].text).toBe(msysDirectory);
  });

  it("keeps intermediate dots in directory and file names", () => {
    const links = findLocalFilePathLinks(String.raw`open C:\x\v1.2\final.report.v3.txt`);

    expect(links.map((link) => link.text)).toEqual([
      String.raw`C:\x\v1.2\final.report.v3.txt`,
    ]);
  });

  it("matches drive-letter directories with Japanese characters, spaces, and trailing backslash", () => {
    const directory =
      "C:\\Users\\example\\サンプル株式会社 Dropbox\\サンプル出版\\数学\\2026年\\11月号\\3_サンプル原稿\\";
    const links = findLocalFilePathLinks(`folder: ${directory}`);

    expect(links.map((link) => link.text)).toEqual([directory]);
  });

  it("matches MSYS, file URI, and drive-root directories", () => {
    const links = findLocalFilePathLinks(
      "dirs: /c/Users/example/work/ file:///C:/Users/example/work/ C:\\",
    );

    expect(links.map((link) => link.text)).toEqual([
      "/c/Users/example/work/",
      "file:///C:/Users/example/work/",
      "C:\\",
    ]);
  });

  it("stops directory matches at the trailing separator before prose", () => {
    const links = findLocalFilePathLinks("納品物: C:\\Users\\x\\3_サンプル原稿\\ です");

    expect(links.map((link) => link.text)).toEqual([
      "C:\\Users\\x\\3_サンプル原稿\\",
    ]);
  });

  it("keeps file paths preferential over the directory alternative", () => {
    const links = findLocalFilePathLinks("open C:\\Users\\x\\folder.name\\report.final.txt ");

    expect(links.map((link) => link.text)).toEqual([
      "C:\\Users\\x\\folder.name\\report.final.txt",
    ]);
  });

  it("excludes trailing punctuation from matches", () => {
    expect(findLocalFilePathLinks(String.raw`open C:\tmp\report.pdf.`)[0].text).toBe(
      String.raw`C:\tmp\report.pdf`,
    );
    expect(findLocalFilePathLinks(String.raw`(C:\tmp\data.csv)`)[0].text).toBe(
      String.raw`C:\tmp\data.csv`,
    );
    expect(findLocalFilePathLinks(String.raw`path=C:\tmp\note.txt。`)[0].text).toBe(
      String.raw`C:\tmp\note.txt`,
    );
  });

  it("classifies existing artifact whitelist paths as previewable", () => {
    expect(isArtifactPreviewUri(String.raw`C:\tmp\index.html`)).toBe(true);
    expect(isArtifactPreviewUri(String.raw`C:\tmp\notes.md`)).toBe(true);
    expect(isArtifactPreviewUri(String.raw`C:\tmp\book.xlsx`)).toBe(true);
    expect(isArtifactPreviewUri("file:///C:/tmp/deck.pptx")).toBe(true);
    expect(isArtifactPreviewUri(String.raw`C:\tmp\note.txt`)).toBe(true);
    expect(isArtifactPreviewUri("/c/Users/example/run.log")).toBe(true);
  });

  it("classifies other detected file extensions as non-preview paths", () => {
    expect(isArtifactPreviewUri(String.raw`C:\tmp\archive.zip`)).toBe(false);
    expect(isArtifactPreviewUri("/c/Users/example/data.csv")).toBe(false);
    expect(isArtifactPreviewUri(String.raw`C:\tmp\image.png`)).toBe(false);
  });

  it("classifies directory-like URIs by trailing separator", () => {
    expect(isDirectoryLikeUri("C:\\Users\\example\\work\\")).toBe(true);
    expect(isDirectoryLikeUri("/c/Users/example/work/")).toBe(true);
    expect(isDirectoryLikeUri("file:///C:/Users/example/work/")).toBe(true);
    expect(isDirectoryLikeUri(" C:\\ ")).toBe(true);
    expect(isDirectoryLikeUri("C:\\Users\\example\\report.pdf")).toBe(false);
    expect(isDirectoryLikeUri("file:///C:/Users/example/report.pdf")).toBe(false);
  });

  it("resolves Japanese Dropbox paths through the provider cache for dashboard text", async () => {
    const path = "C:\\Users\\example\\サンプル企画合同会社 Dropbox\\算数\\下書き_260814.md";
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map((candidate) =>
      candidate === path ? { existingPrefix: path, isDir: false } : null,
    ));

    const first = await resolveTextLocalPathLinks(`確認: ${path}`);
    const second = await resolveTextLocalPathLinks(`再確認: ${path}`);

    expect(first).toEqual([expect.objectContaining({ text: path, activationUri: path })]);
    expect(second).toEqual([expect.objectContaining({ text: path, activationUri: path })]);
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
  });

  it("keeps resolved directory and file activation branches distinct", async () => {
    const directory = "C:\\Users\\example\\Dropbox\\成果物\\";
    const file = "C:\\Users\\example\\Dropbox\\成果物\\report.pdf";
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map((candidate) => {
      if (candidate.startsWith(file)) return { existingPrefix: file, isDir: false };
      if (candidate.startsWith(directory)) return { existingPrefix: directory, isDir: true };
      return null;
    }));

    const directoryLinks = await resolveTextLocalPathLinks(directory);
    const fileLinks = await resolveTextLocalPathLinks(file);

    expect(directoryLinks).toEqual([expect.objectContaining({ text: directory, activationUri: directory })]);
    expect(fileLinks).toEqual([expect.objectContaining({ text: file, activationUri: file })]);
    expect(isDirectoryLikeUri(directoryLinks[0].activationUri)).toBe(true);
    expect(isDirectoryLikeUri(fileLinks[0].activationUri)).toBe(false);
  });

  it("does not link paths that the shared resolver cannot find", async () => {
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map(() => null));

    await expect(resolveTextLocalPathLinks("C:\\missing\\not-real.pdf")).resolves.toEqual([]);
  });


  it.each(["\\\\?\\X:\\fixture\\report.txt", "\\\\?\\X:\\fixture\\folder"])(
    "L6 resolves a verbatim drive path as one absolute terminal link", async path => {
      mockedResolveLocalPathLinks.mockImplementation(async candidates =>
        candidates.map(candidate => candidate === path ? { existingPrefix: path, isDir: !path.endsWith(".txt") } : null),
      );
      const line = 'open "' + path + '"';
      const activationUri = path.endsWith(".txt") ? path : `${path}\\`;
      await expect(resolveTextLocalPathLinks(line)).resolves.toEqual([
        { text: path, index: line.indexOf(path), endIndex: line.indexOf(path) + path.length, activationUri },
      ]);
      expect(mockedResolveLocalPathLinks).toHaveBeenCalledWith([path]);
    },
  );

  it("extracts bare extension-less candidates with original spans", () => {
    const text = String.raw`open C:\Users\example\3_サンプル原稿 を参照`;
    const candidates = findBareLocalPathCandidates(text);

    expect(candidates).toEqual([
      {
        text: String.raw`C:\Users\example\3_サンプル原稿 を参照`,
        index: text.indexOf(String.raw`C:\Users`),
        endIndex: text.length,
      },
    ]);
  });

  it("dedupes bare candidates that overlap existing file and directory matches", () => {
    const text = String.raw`open C:\tmp\report.final.txt and C:\tmp\folder\ and C:\tmp\extensionless`;
    const candidates = findBareLocalPathCandidates(text);

    expect(candidates.map((candidate) => candidate.text)).toEqual([
      String.raw`C:\tmp\extensionless`,
    ]);
  });

  it("keeps a spaced absolute folder path intact instead of cutting at the space", () => {
    // "…合同会社 Dropbox\…" — the component after the space looks like a fresh
    // relative candidate, but it belongs to the absolute path that precedes it.
    const folder =
      "C:\\Users\\example\\サンプル株式会社 Dropbox\\サンプル出版　編集部\\事務関係\\03_演習サンプル";
    const candidates = findBareLocalPathCandidates(`  ${folder}`);

    expect(candidates.map((candidate) => candidate.text)).toEqual([folder]);
  });

  it("stops bare candidates at hard terminal delimiters", () => {
    const text = String.raw`open "C:\tmp\my folder" and <file:///C:/tmp/3_サンプル原稿> and /c/tmp/noext+suffix`;
    const candidates = findBareLocalPathCandidates(text);

    expect(candidates.map((candidate) => candidate.text)).toEqual([
      String.raw`C:\tmp\my folder`,
      "file:///C:/tmp/3_サンプル原稿",
      "/c/tmp/noext",
    ]);
  });

  it("shrinks a prose-swallowing regex match to the resolver's existing prefix", async () => {
    const existingPrefix = String.raw`C:\Users\example`;
    const text = `${existingPrefix} \u306e\u30d5\u30a1\u30a4\u30eb abc.md \u3092\u78ba\u8a8d`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) =>
        candidate.startsWith(existingPrefix) ? { existingPrefix, isDir: true } : null,
      ),
    );

    const harness = createLinkProviderHarness(text);
    const links = await harness.provideLinks();

    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toHaveLength(2);
    expect(links?.map((link) => link.text)).toEqual([existingPrefix]);
  });

  it("emits an overlapping regex and bare candidate exactly once after resolution", () => {
    const existingPrefix = String.raw`C:\Users\example`;
    const text = `${existingPrefix} \u306e\u30d5\u30a1\u30a4\u30eb abc.md \u3092\u78ba\u8a8d`;
    const regexMatches = findLocalFilePathLinks(text);
    const bareCandidates = findBareLocalPathCandidates(text, []);
    const candidates = [...regexMatches, ...bareCandidates];

    expect(regexMatches).toHaveLength(1);
    expect(bareCandidates.some((candidate) => candidate.index === 0)).toBe(true);
    expect(
      mergeResolvedPathLinkMatches(
        candidates,
        candidates.map(() => ({ existingPrefix, isDir: true })),
      ),
    ).toEqual([
      {
        text: existingPrefix,
        index: 0,
        endIndex: existingPrefix.length,
        activationUri: `${existingPrefix}\\`,
      },
    ]);
  });

  it("does not emit a link when no candidate exists on disk", async () => {
    const text = String.raw`C:\mycmux-missing\report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map(() => null));

    const links = await createLinkProviderHarness(text).provideLinks();

    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
    expect(links).toBeUndefined();
  });

  it("falls back to unverified regex links when path resolution fails", async () => {
    const text = String.raw`C:\mycmux-missing\report.md`;
    mockedResolveLocalPathLinks.mockRejectedValueOnce(new Error("resolver unavailable"));

    const links = await createLinkProviderHarness(text).provideLinks();

    expect(links?.map((link) => link.text)).toEqual([text]);
  });

  it("joins a path across two hard-wrapped lines with a multi-line range", async () => {
    const first = String.raw`open C:\work\very-`;
    const second = String.raw`long\report.md`;
    const existingPrefix = String.raw`C:\work\very-long\report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate.startsWith(existingPrefix)
        ? { existingPrefix, isDir: false }
        : null),
    );

    const harness = createLinkProviderHarness([{ text: first }, { text: second }]);
    const links = await harness.provideLinks(2);

    expect(links?.map((link) => link.text)).toEqual([existingPrefix]);
    expect(links?.[0].range).toEqual({
      start: { x: first.indexOf("C:") + 1, y: 1 },
      end: { x: second.length, y: 2 },
    });
  });

  it("joins three hard lines and strips common TUI continuation prefixes", async () => {
    const first = String.raw`C:\work\very-`;
    const second = "  \u23BFlong\\nested\\";
    const third = "  \u2502report.md";
    const existingPrefix = String.raw`C:\work\very-long\nested\report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate.startsWith(existingPrefix)
        ? { existingPrefix, isDir: false }
        : null),
    );

    const harness = createLinkProviderHarness([
      { text: first },
      { text: second },
      { text: third },
    ]);
    const links = await harness.provideLinks(3);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toContain(existingPrefix);
    expect(links?.[0].range).toEqual({
      start: { x: 1, y: 1 },
      end: { x: third.length, y: 3 },
    });
  });

  it("keeps existing soft-wrap joining behavior", async () => {
    const first = String.raw`C:\work\very-`;
    const second = String.raw`long\report.md`;
    const existingPrefix = String.raw`C:\work\very-long\report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate.startsWith(existingPrefix)
        ? { existingPrefix, isDir: false }
        : null),
    );

    const links = await createLinkProviderHarness([
      { text: first },
      { text: second, isWrapped: true },
    ]).provideLinks(2);

    expect(links?.map((link) => link.text)).toEqual([existingPrefix]);
  });

  it("joins a path an agent TUI wrapped inside its right margin", async () => {
    // Verbatim from Claude Code at 80 columns: the row stops at 74 cells because
    // the TUI reserves a right margin, then indents the continuation by two.
    // The old edge-wrap test required the leftover (6) to be narrower than the
    // continuation's leading glyph (2), so this path never linked.
    const first = String.raw`● FB整理が完了しました。レポート: C:\Users\example\reports\_quick\2026-07\サ`;
    const second = "  ンプル接続ドリル_先方FB整理_726_0726-1326.html";
    const existingPrefix =
      String.raw`C:\Users\example\reports\_quick\2026-07\サンプル接続ドリル_先方FB整理_726_0726-1326.html`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate.startsWith(existingPrefix)
        ? { existingPrefix, isDir: false }
        : null),
    );

    const links = await createLinkProviderHarness([
      { text: first, columns: 80 },
      { text: second, columns: 80 },
    ]).provideLinks(2);

    expect(links?.map((link) => link.text)).toEqual([existingPrefix]);
  });

  it("preserves a path space at a hard-wrap boundary", async () => {
    const existingPrefix = String.raw`C:\Users\example\Sample Company Dropbox\reports\wrapped.md`;
    const first = "\u25CF `C:\\Users\\example\\Sample Company ";
    const second = "  \u23BF Dropbox\\reports\\wrapped.md`";
    const columns = Math.max(displayColumns(first), displayColumns(second));
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate === existingPrefix
        ? { existingPrefix, isDir: false }
        : null),
    );

    const links = await createLinkProviderHarness([
      { text: first, columns },
      { text: second, columns },
    ]).provideLinks(2);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toContain(existingPrefix);
    expect(links?.map((link) => link.text)).toEqual([existingPrefix]);
  });

  it("recovers a path space omitted by a TUI at a hard-wrap boundary", async () => {
    const first = "C:\\Users\\example\\\u30b5\u30f3\u30d7\u30eb\u4f01\u753b\u5408\u540c\u4f1a\u793e";
    const second = "Dropbox\\\u30b5\u30f3\u30d7\u30eb\u4f01\u753b\u5c71\u7530\u3000\u592a\u90ce\\\u4e8b\u52d9\u95a2\u4fc2\\\u5317\u6597\u5b66\u9662\\\u3072\u304b\u308a\u30b9\u30bf\\\u6570\u5b66\\27_";
    const third = "\u30b5\u30f3\u30d7\u30eb\u8cc7\u6599\u306e\u78ba\u8a8d_260804\\43_\u539f\u7a3fQA\u70b9\u691c_321003\\21_\u8868\u7d19\u8cc7\u6599\u6821\u6b63\u5de5_634";
    const fourth = "-4\\30_\u77ed\u7de8\u6559\u6750\u8a66\u4f5c_354-4_v6.15_320312.html";
    const joinedWithoutSpace = `${first}${second}${third}${fourth}`;
    const existingPrefix = `${first} ${second}${third}${fourth}`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate === existingPrefix
        ? { existingPrefix, isDir: false }
        : null),
    );
    const harness = createLinkProviderHarness([
      { text: first, columns: 70 },
      { text: second, columns: 70 },
      { text: third, columns: 70 },
      { text: fourth, columns: 70 },
    ]);

    const links = await harness.provideLinks(4);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toContain(joinedWithoutSpace);
    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toContain(existingPrefix);
    expect(links?.map((link) => link.text)).toEqual([joinedWithoutSpace]);
    expect(links?.[0].range).toEqual({
      start: { x: 1, y: 1 },
      end: { x: displayColumns(fourth), y: 4 },
    });
    links?.[0].activate({} as MouseEvent, joinedWithoutSpace);
    expect(harness.onActivate).toHaveBeenCalledWith(existingPrefix, expect.anything());
  });

  it("prefers the direct join when word-split variants also resolve", async () => {
    const first = String.raw`C:\work\very-`;
    const second = "long\\nested\\";
    const third = "report-";
    const fourth = "final.md";
    const existingPrefix = `${first}${second}${third}${fourth}`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => ({ existingPrefix: candidate, isDir: false })),
    );
    const harness = createLinkProviderHarness([
      { text: first },
      { text: second },
      { text: third },
      { text: fourth },
    ]);

    const links = await harness.provideLinks(4);

    expect(links?.map((link) => link.text)).toEqual([existingPrefix]);
    links?.[0].activate({} as MouseEvent, existingPrefix);
    expect(harness.onActivate).toHaveBeenCalledWith(existingPrefix, expect.anything());
  });

  it("keeps a backticked Unicode path clickable from either wrapped row", async () => {
    const head = "C:\\Users\\example\\samples\\render\\2031-05\\sample_0.37.2\u21920.37.42_";
    const tail = "\u8a66\u4f5c\u7248\u306e\u6848_0416-0931.html";
    const existingPrefix = `${head}${tail}`;
    const first = `\u25CF \`${head}`;
    const second = `  ${tail}\``;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate === existingPrefix
        ? { existingPrefix, isDir: false }
        : null),
    );

    const harness = createLinkProviderHarness([
      { text: first, columns: 80 },
      { text: second, columns: 80 },
    ]);
    const firstRowLinks = await harness.provideLinks(1);
    const secondRowLinks = await harness.provideLinks(2);

    expect(firstRowLinks?.map((link) => link.text)).toEqual([existingPrefix]);
    expect(secondRowLinks?.map((link) => link.text)).toEqual([existingPrefix]);
    expect(secondRowLinks?.[0].range).toEqual(firstRowLinks?.[0].range);
    secondRowLinks?.[0].activate({} as MouseEvent, existingPrefix);
    expect(harness.onActivate).toHaveBeenCalledWith(existingPrefix, expect.anything());
  });

  it("does not join a short line that ended on purpose", async () => {
    // Same 80-column row, but the path line used only a quarter of it. Nothing
    // wrapped here, so the following sentence must stay a separate line.
    const workDir = "C:\\work\\";
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate === workDir
        ? { existingPrefix: workDir, isDir: true }
        : null),
    );

    const links = await createLinkProviderHarness([
      { text: `保存先: ${workDir}`, columns: 80 },
      { text: "  次の作業に進みます", columns: 80 },
    ]).provideLinks(2);

    expect(links?.map((link) => link.text) ?? []).not.toContain(
      `${workDir}次の作業に進みます`,
    );
  });

  it("does not link a hard-line continuation when disk resolution rejects it", async () => {
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map(() => null));

    const links = await createLinkProviderHarness([
      { text: String.raw`C:\missing\partial-` },
      { text: "  unrelated output" },
    ]).provideLinks(2);

    expect(links).toBeUndefined();
  });

  it("does not fall back to an unverified multi-line link when resolution fails", async () => {
    mockedResolveLocalPathLinks.mockRejectedValueOnce(new Error("resolver unavailable"));

    const links = await createLinkProviderHarness([
      { text: String.raw`C:\work\very-` },
      { text: String.raw`long\report.md` },
    ]).provideLinks(2);

    expect(links).toBeUndefined();
  });

  it("limits hard continuation joins to four following lines", async () => {
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );
    const lines = [
      { text: String.raw`C:\work\part-` },
      { text: "one-" },
      { text: "two-" },
      { text: "three-" },
      { text: "four-" },
      { text: "five.md" },
    ];

    await createLinkProviderHarness(lines).provideLinks(6);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).not.toContain(
      String.raw`C:\work\part-one-two-three-four-five.md`,
    );
  });

  it("does not join a hard line when the previous text stops before the visual edge", async () => {
    const joinedPath = String.raw`C:\tmp\repo-notes.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate === joinedPath
        ? { existingPrefix: joinedPath, isDir: false }
        : null),
    );

    const links = await createLinkProviderHarness([
      { text: String.raw`C:\tmp\repo-`, columns: 80 },
      { text: "notes.md", columns: 80 },
    ]).provideLinks(2);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).not.toContain(joinedPath);
    expect(links).toBeUndefined();
  });

  // A long Japanese deliverable path is the case that broke in the field: the
  // TUI wraps it mid-component, and the row it leaves behind ends one cell
  // short because the next glyph is full-width.
  const JAPANESE_PATH =
    "C:\\Users\\example\\サンプル株式会社 Dropbox\\サンプル出版　編集部\\事務関係\\03_演習サンプル\\11_点検メモ_小6_0101\\指示書_20260725.html";
  const JAPANESE_SPLIT = JAPANESE_PATH.indexOf("務関係");
  const JAPANESE_HEAD = `  ${JAPANESE_PATH.slice(0, JAPANESE_SPLIT)}`;
  const JAPANESE_TAIL = JAPANESE_PATH.slice(JAPANESE_SPLIT);

  function displayColumns(text: string): number {
    return buildHarnessCells(text).columns;
  }

  function mockJapanesePathOnDisk(): void {
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((candidate) => candidate === JAPANESE_PATH
        ? { existingPrefix: JAPANESE_PATH, isDir: false }
        : null),
    );
  }

  it("joins a hard-wrapped path when a wide glyph did not fit in the last cell", async () => {
    mockJapanesePathOnDisk();

    const links = await createLinkProviderHarness([
      // One spare cell: too narrow for the full-width glyph that follows.
      { text: JAPANESE_HEAD, columns: displayColumns(JAPANESE_HEAD) + 1 },
      { text: `  ${JAPANESE_TAIL}`, columns: displayColumns(`  ${JAPANESE_TAIL}`) + 40 },
    ]).provideLinks(1);

    expect(links?.map((link) => link.text)).toEqual([JAPANESE_PATH]);
  });

  it("does not inject a space when a soft wrap leaves a wide glyph behind", async () => {
    mockJapanesePathOnDisk();

    const links = await createLinkProviderHarness([
      { text: JAPANESE_HEAD, columns: displayColumns(JAPANESE_HEAD) + 1 },
      { text: JAPANESE_TAIL, isWrapped: true, columns: displayColumns(JAPANESE_TAIL) + 40 },
    ]).provideLinks(1);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toContain(JAPANESE_PATH);
    expect(links?.map((link) => link.text)).toEqual([JAPANESE_PATH]);
  });

  it("joins regardless of how many leftover cells the previous row had", async () => {
    // Superseded contract. This used to assert the opposite: a row with room to
    // spare was treated as "ended on purpose" and never joined. Agent TUIs wrap
    // inside a reserved right margin, so their rows always have room to spare and
    // no threshold separates the two cases. Disk resolution decides instead --
    // see "does not link a hard-line continuation when disk resolution rejects it".
    mockJapanesePathOnDisk();

    const links = await createLinkProviderHarness([
      { text: JAPANESE_HEAD, columns: displayColumns(JAPANESE_HEAD) + 10 },
      { text: `  ${JAPANESE_TAIL}`, columns: displayColumns(`  ${JAPANESE_TAIL}`) + 40 },
    ]).provideLinks(1);

    expect(mockedResolveLocalPathLinks.mock.calls[0][0]).toContain(JAPANESE_PATH);
    expect(links?.map((link) => link.text)).toEqual([JAPANESE_PATH]);
  });

  it("rebuilds callback-bearing links for a replacement provider", async () => {
    // Superseded contract. Resolution results are now path-global, so IPC call
    // count no longer proves that a replacement provider owns fresh callbacks.
    const sessionId = "terminal-link-provider-rebind";
    const text = String.raw`C:\tmp\report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );
    const first = createLinkProviderHarness(text, undefined, sessionId);
    await first.provideLinks();
    first.dispose();

    const second = createLinkProviderHarness(text, undefined, sessionId);
    const links = await second.provideLinks();
    links?.[0].activate({} as MouseEvent, text);

    expect(first.onActivate).not.toHaveBeenCalled();
    expect(second.onActivate).toHaveBeenCalledWith(text, expect.anything());
  });

  it("does not let an in-flight disposed provider retain callback ownership", async () => {
    // Superseded contract. Replacement providers may share an in-flight path
    // resolution, but each must still construct links with its own onActivate.
    const sessionId = "terminal-link-provider-in-flight";
    const text = String.raw`C:\tmp\report.md`;
    let resolveFirst: ((value: Array<{ existingPrefix: string; isDir: boolean } | null>) => void) | undefined;
    mockedResolveLocalPathLinks
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }))
      .mockImplementation(async (candidates) =>
        candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
      );
    const first = createLinkProviderHarness(text, undefined, sessionId);
    void first.provideLinks();
    await vi.waitFor(() => expect(resolveFirst).toBeDefined()); // Windows asks for its drives first.
    first.dispose();

    const second = createLinkProviderHarness(text, undefined, sessionId);
    const secondLinksPromise = second.provideLinks();
    resolveFirst?.([{ existingPrefix: text, isDir: false }]);
    const secondLinks = await secondLinksPromise;
    secondLinks?.[0].activate({} as MouseEvent, text);

    expect(first.onActivate).not.toHaveBeenCalled();
    expect(second.onActivate).toHaveBeenCalledWith(text, expect.anything());
  });

  it("returns links even when output changes while resolution is in flight", async () => {
    // Old behavior returned undefined whenever writeCounter changed before IPC
    // completed, permanently poisoning that xterm row for the current hover.
    const text = String.raw`C:\tmp\streaming-report.md`;
    let resolveLookup: ((value: Array<{ existingPrefix: string; isDir: boolean } | null>) => void)
      | undefined;
    mockedResolveLocalPathLinks.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLookup = resolve;
    }));
    const harness = createLinkProviderHarness(text);
    const linksPromise = harness.provideLinks();
    await vi.waitFor(() => expect(resolveLookup).toBeDefined());
    mockedGetTerminalWriteCounter.mockReturnValue(1);

    resolveLookup?.([{ existingPrefix: text, isDir: false }]);
    const links = await linksPromise;

    expect(links?.map((link) => link.text)).toEqual([text]);
  });

  it("returns the second hover synchronously from the resolution cache", async () => {
    const text = String.raw`C:\tmp\cached-report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );
    const harness = createLinkProviderHarness(text);
    await harness.provideLinks();
    const callback = vi.fn();

    harness.requestLinks(callback);

    expect(callback).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ text }),
    ]));
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
  });

  it("prewarms rendered paths so the first hover returns synchronously", async () => {
    vi.useFakeTimers();
    const text = String.raw`C:\tmp\prewarmed-report.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );
    const harness = createLinkProviderHarness(text);

    harness.render();
    await vi.advanceTimersByTimeAsync(250);
    const callback = vi.fn();
    harness.requestLinks(callback);

    expect(callback).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ text }),
    ]));
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
  });

  it("does not repeat prewarm when the terminal buffer is unchanged", async () => {
    vi.useFakeTimers();
    const text = String.raw`C:\tmp\unchanged-miss.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map(() => null),
    );
    const harness = createLinkProviderHarness(text);

    harness.render();
    await vi.advanceTimersByTimeAsync(250);
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_001);
    harness.render();
    harness.render();
    await vi.advanceTimersByTimeAsync(250);

    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent resolution for the same lookup text", async () => {
    const text = String.raw`C:\tmp\shared-in-flight.md`;
    let resolveLookup: ((value: Array<{ existingPrefix: string; isDir: boolean } | null>) => void)
      | undefined;
    mockedResolveLocalPathLinks.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLookup = resolve;
    }));
    const first = createLinkProviderHarness(text);
    const second = createLinkProviderHarness(text);

    const firstLinks = first.provideLinks();
    const secondLinks = second.provideLinks();
    await vi.waitFor(() => expect(resolveLookup).toBeDefined());
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);
    resolveLookup?.([{ existingPrefix: text, isDir: false }]);

    expect((await firstLinks)?.[0].text).toBe(text);
    expect((await secondLinks)?.[0].text).toBe(text);
  });

  it("retries a cached miss after its three-second TTL", async () => {
    vi.useFakeTimers();
    const text = String.raw`C:\tmp\created-later.md`;
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map(() => null));
    const harness = createLinkProviderHarness(text);

    await harness.provideLinks();
    await harness.provideLinks();
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_001);
    await harness.provideLinks();
    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(2);
  });

  it("resolves dot, parent, and bare relative paths against the pane cwd", async () => {
    const cwd = "C:\\repo";
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );

    const harness = createLinkProviderHarness(
      "open ./file.md ../other.md src/index.ts",
      () => cwd,
    );
    const links = await harness.provideLinks();

    expect(mockedResolveLocalPathLinks).toHaveBeenCalledWith([
      "C:\\repo\\./file.md",
      "C:\\repo\\../other.md",
      "C:\\repo\\src/index.ts",
    ]);
    expect(links?.map((link) => link.text)).toEqual(["./file.md", "../other.md", "src/index.ts"]);
    links?.[0].activate({} as MouseEvent, "./file.md");
    expect(harness.onActivate).toHaveBeenCalledWith("C:\\repo\\./file.md", expect.anything());
  });

  it("detects Unicode, underscore, and dot-prefixed bare relative paths", async () => {
    const cwd = "C:\\repo";
    const unicodePath = "\u6559\u6750/\u539f\u7a3f.docx";
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );

    const links = await createLinkProviderHarness(
      `open ${unicodePath} _config.yml .eslintrc.json`,
      () => cwd,
    ).provideLinks();

    expect(links?.map((link) => link.text)).toEqual([
      unicodePath,
      "_config.yml",
      ".eslintrc.json",
    ]);
  });

  it("resolves tilde paths against the user home directory", async () => {
    mockedHomeDir.mockResolvedValue("C:\\Users\\example");
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );

    const harness = createLinkProviderHarness("open ~/notes.md", () => "C:\\repo");
    const links = await harness.provideLinks();

    expect(mockedResolveLocalPathLinks).toHaveBeenCalledWith(["C:\\Users\\example\\notes.md"]);
    expect(links?.map((link) => link.text)).toEqual(["~/notes.md"]);
    links?.[0].activate({} as MouseEvent, "~/notes.md");
    expect(harness.onActivate).toHaveBeenCalledWith("C:\\Users\\example\\notes.md", expect.anything());
  });

  it("does not emit unverified relative links", async () => {
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) => candidates.map(() => null));

    const links = await createLinkProviderHarness("open ./missing.md", () => "C:\\repo").provideLinks();

    expect(links).toBeUndefined();
  });

  it("includes cwd in the provider cache key", async () => {
    let cwd = "C:\\repo-one";
    mockedResolveLocalPathLinks.mockImplementation(async (candidates) =>
      candidates.map((existingPrefix) => ({ existingPrefix, isDir: false })),
    );
    const harness = createLinkProviderHarness("./file.md", () => cwd);

    await harness.provideLinks();
    cwd = "C:\\repo-two";
    await harness.provideLinks();

    expect(mockedResolveLocalPathLinks).toHaveBeenCalledTimes(2);
    expect(mockedResolveLocalPathLinks.mock.calls[1][0]).toEqual(["C:\\repo-two\\./file.md"]);
  });

  it("keeps the longer resolved overlap and uses earlier start as the tie-breaker", () => {
    const longer = mergeResolvedPathLinkMatches(
      [
        { text: String.raw`C:\Users suffix`, index: 0, endIndex: 15 },
        { text: String.raw`C:\Users\example suffix`, index: 0, endIndex: 21 },
      ],
      [
        { existingPrefix: String.raw`C:\Users`, isDir: true },
        { existingPrefix: String.raw`C:\Users\example`, isDir: true },
      ],
    );
    expect(longer.map((match) => match.text)).toEqual([String.raw`C:\Users\example`]);

    const earlier = mergeResolvedPathLinkMatches(
      [
        { text: String.raw`C:\same suffix`, index: 5, endIndex: 19 },
        { text: String.raw`C:\same suffix`, index: 3, endIndex: 17 },
      ],
      [
        { existingPrefix: String.raw`C:\same`, isDir: false },
        { existingPrefix: String.raw`C:\same`, isDir: false },
      ],
    );
    expect(earlier).toHaveLength(1);
    expect(earlier[0].index).toBe(3);
  });

  it("prefers a direct resolution before the earlier-start tie-breaker", () => {
    const matches = mergeResolvedPathLinkMatches(
      [
        { text: String.raw`C:\same suffix`, index: 3, endIndex: 17 },
        { text: String.raw`C:\same suffix`, index: 5, endIndex: 19 },
      ],
      [
        { existingPrefix: String.raw`C:\same`, isDir: false },
        { existingPrefix: String.raw`C:\same`, isDir: false },
      ],
      [],
      [1, 0],
    );

    expect(matches).toHaveLength(1);
    expect(matches[0].index).toBe(5);
  });
});
