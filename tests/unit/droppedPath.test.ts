import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { quoteDroppedPath } from "../../src/lib/droppedPath";

// On Windows a bare `bash` can be the one of WSL. Tabs run the one of Git for Windows.
const gitBash = `${process.env.ProgramFiles}\\Git\\bin\\bash.exe`;
const bash = existsSync(gitBash) ? gitBash : "bash";

const hostile = [
  "/tmp/a $(echo ran).txt",
  "/tmp/a `echo ran`.txt",
  "/tmp/$HOME",
  "/tmp/it's $(echo ran)",
  "/tmp/'$(echo ran)'",
  "/tmp/x\"; echo ran; \".txt",
  "/tmp/ends with\\",
  "/tmp/“$(echo ran)” ‘x’",
];

describe("a dropped file name", () => {
  it("keeps double quotes while nothing in them would run", () => {
    expect(quoteDroppedPath("C:\\folder name\\資料 (1).txt")).toBe('"C:/folder name/資料 (1).txt"');
    expect(quoteDroppedPath("/home/sample/it's here")).toBe('"/home/sample/it\'s here"');
    expect(quoteDroppedPath("/home/sample/作業\\記録")).toBe('"/home/sample/作業\\記録"');
  });

  it("uses single quotes for what a shell would run", () => {
    expect(quoteDroppedPath("D:/$(calc).txt")).toBe("'D:/$(calc).txt'");
    expect(quoteDroppedPath("D:/a`b")).toBe("'D:/a`b'");
    expect(quoteDroppedPath("D:/it's $5")).toBe("'D:/it'\"'\"'s $5'");
  });

  // cmd reads single quotes as part of the name, and runs neither `$` nor a backtick.
  it("keeps double quotes for cmd", () => {
    expect(quoteDroppedPath("D:\\work\\c$x", undefined, true)).toBe('"D:/work/c$x"');
    expect(quoteDroppedPath("\\\\server\\C$\\~$資料.docx", undefined, true)).toBe('"//server/C$/~$資料.docx"');
    expect(quoteDroppedPath("D:/a`b", JSON.stringify, true)).toBe('"D:/a`b"');
  });

  // The words are pasted into a real bash: every name has to arrive as it is, and nothing may run.
  it("reaches bash as the same name", () => {
    for (const plain of [undefined, JSON.stringify]) {
      const script = `printf '%s\\n' ${hostile.map(path => quoteDroppedPath(path, plain)).join(" ")}`;
      expect(execFileSync(bash, { input: script, encoding: "utf8" })).toBe(hostile.join("\n") + "\n");
    }
  });
});
