import { describe, expect, it } from "vitest";
import { folderAwareAssetUrl } from "../../src/lib/localAssetUrl";

// Emulates tauri's asset protocol: the whole request path after the leading "/" is percent-decoded.
const decode = (u: string) => decodeURIComponent(new URL(u).pathname.slice(1));
const winConvert = (p: string) => `http://asset.localhost/${encodeURIComponent(p)}`;
const macConvert = (p: string) => `asset://localhost/${encodeURIComponent(p)}`;

describe("folderAwareAssetUrl", () => {
  it("keeps the folder on Windows so relative images and videos resolve inside it", () => {
    const path = "C:\\Users\\sample\\_work\\font\\phase2\\index.html";
    const url = folderAwareAssetUrl(path, winConvert);
    expect(url).toBe("http://asset.localhost/C%3A/Users/sample/_work/font/phase2/index.html");
    expect(decode(url)).toBe("C:/Users/sample/_work/font/phase2/index.html");
    expect(decode(new URL("MacBefore/S2.png", url).href)).toBe("C:/Users/sample/_work/font/phase2/MacBefore/S2.png");
    expect(decode(new URL("clips/a.mp4", url).href)).toBe("C:/Users/sample/_work/font/phase2/clips/a.mp4");
    expect(decode(new URL("../shared/a.png", url).href)).toBe("C:/Users/sample/_work/font/shared/a.png");
  });

  it("shows the old single-segment bug resolving to the host root", () => {
    const path = "C:\\Users\\sample\\_work\\font\\phase2\\index.html";
    expect(decode(new URL("MacBefore/S2.png", winConvert(path)).href)).toBe("MacBefore/S2.png");
  });

  it("resolves images and videos beside the selected UNC HTML and below it", () => {
    const selected = "\\\\fileserver.example.test\\team docs\\図 #1\\doc%20final.html";
    for (const path of [selected, selected.replace(/\\/g, "/")]) {
      const url = folderAwareAssetUrl(path, winConvert);
      const folder = "//fileserver.example.test/team docs/図 #1/";
      expect(new URL(url).host).toBe("asset.localhost");
      expect(decode(url)).toBe(folder + "doc%20final.html");
      expect(decode(new URL("chart.png", url).href)).toBe(folder + "chart.png");
      expect(decode(new URL("映像/a%20b.mp4", url).href)).toBe(folder + "映像/a b.mp4");
    }
    const base = folderAwareAssetUrl("//server/share/", winConvert);
    expect(decode(new URL("img.png", base).href)).toBe("//server/share/img.png");
  });

  it.each(["X:/team docs/", "/Volumes/team docs/"])("keeps shared media under %s", (folder) => {
    const url = folderAwareAssetUrl(folder + "index.html", folder.startsWith("/") ? macConvert : winConvert);
    expect(decode(new URL("chart.png", url).href)).toBe(folder + "chart.png");
    expect(decode(new URL("media/demo.mp4", url).href)).toBe(folder + "media/demo.mp4");
  });

  it("keeps the folder on macOS", () => {
    const url = folderAwareAssetUrl("/Users/x/r/index.html", macConvert);
    expect(url).toBe("asset://localhost/%2FUsers/x/r/index.html");
    expect(decode(url)).toBe("/Users/x/r/index.html");
    expect(decode(new URL("img/a.png", url).href)).toBe("/Users/x/r/img/a.png");
    expect(decode(new URL("../s/a.png", url).href)).toBe("/Users/x/s/a.png");
  });

  it("round-trips Japanese and special characters", () => {
    const url = folderAwareAssetUrl("C:\\作業\\レポート #1\\100% 版\\index.html", winConvert);
    expect(decode(url)).toBe("C:/作業/レポート #1/100% 版/index.html");
    expect(decode(new URL("図/a b.png", url).href)).toBe("C:/作業/レポート #1/100% 版/図/a b.png");
  });

  it("keeps a trailing slash for a directory", () => {
    const url = folderAwareAssetUrl("C:\\a\\b\\", winConvert);
    expect(url.endsWith("/")).toBe(true);
    expect(url).toBe("http://asset.localhost/C%3A/a/b/");
    expect(decode(new URL("x.png", url).href)).toBe("C:/a/b/x.png");
  });

  it.each(["\\\\?\\C:\\a\\b.html", "//?/C:/a/b.html"])("folds the extended drive path %s into the folder form", (path) => {
    const url = folderAwareAssetUrl(path, winConvert);
    expect(url).toBe("http://asset.localhost/C%3A/a/b.html");
    expect(decode(new URL("img/x.png", url).href)).toBe("C:/a/img/x.png");
  });

  it("keeps a backslash in a POSIX path as part of its segment", () => {
    const url = folderAwareAssetUrl("/Users/x/a\\b.html", macConvert);
    expect(url).toBe("asset://localhost/%2FUsers/x/a%5Cb.html");
    expect(decode(url)).toBe("/Users/x/a\\b.html");
  });

  it("falls back to convert(path) for other shapes and for mocks", () => {
    for (const path of ["\\\\.\\pipe\\a.html", "//?/UNC/server/share/a.html", "//server", "\\\\?\\UNC\\server\\share\\a.html", "relative\\a.html", "\\Users\\x\\a.html", ""]) {
      expect(folderAwareAssetUrl(path, winConvert)).toBe(winConvert(path));
    }
    const identity = (p: string) => p;
    const noSlash = (p: string) => `https://asset.localhost${p}`;
    expect(folderAwareAssetUrl("C:\\a\\b.html", identity)).toBe(identity("C:\\a\\b.html"));
    expect(folderAwareAssetUrl("C:\\a\\b.html", noSlash)).toBe(noSlash("C:\\a\\b.html"));
  });
});
