// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { folderAwareAssetUrl } from "../../src/lib/localAssetUrl";
import source from "../e2e/webPaneFileAccess.js?raw";

const probe = new Function("document", "fetch", "return " + source);
const marker = "synthetic file body";
const reply = (status: number, body = "") => ({ status, text: async () => body });

async function measure(stage: string, asset: string, fetch: ReturnType<typeof vi.fn>) {
  const doc = document.implementation.createHTMLDocument();
  const result = doc.createElement("output");
  result.id = "result";
  Object.assign(result.dataset, { stage, asset, marker });
  doc.body.append(result);
  await probe(doc, fetch);
  return result.textContent;
}

it.each([
  ["C:/test/mycmux-web-demo/", "http://asset.localhost/"],
  ["C:/test/mycmux-web-secure/", "https://asset.localhost/"],
  ["/tmp/mycmux-web-demo/", "asset://localhost/"],
])("checks the same sample in the preview and both Web pages under %s", async (folder, prefix) => {
  const url = (name: string) => folderAwareAssetUrl(folder + name, path => prefix + encodeURIComponent(path));
  const asset = url("sample.txt");
  const preview = url("control.html");
  expect(new URL("image.svg", preview).href).toBe(url("image.svg"));
  expect(new URL("clip.mp4", preview).href).toBe(url("clip.mp4"));

  const fetch = vi.fn().mockResolvedValueOnce(reply(200, marker));
  expect(await measure("preview", asset, fetch)).toBe("CONTROL OK 200");
  for (const stage of ["first", "next"]) {
    fetch.mockResolvedValueOnce(reply(200, stage)).mockResolvedValueOnce(reply(200, marker));
    expect(await measure(stage, asset, fetch)).toBe("FAIL - FILE READ 200");
    fetch.mockResolvedValueOnce(reply(200, stage)).mockResolvedValueOnce(reply(403));
    expect(await measure(stage, asset, fetch)).toBe("DENIED 403");
  }
  expect(fetch.mock.calls.map(([target]) => target)).toEqual([
    asset, "./ready", asset, "./ready", asset, "./ready", asset, "./ready", asset,
  ]);
});

it("does not mistake a denied file for disabled scripts in a document tab", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(403)).mockRejectedValueOnce(new TypeError());
  expect(await measure("preview", "sample.txt", fetch)).toBe("INCONCLUSIVE 403");
  expect(await measure("preview", "sample.txt", fetch)).toBe("NO RESPONSE");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("does not fetch the sample if the page and its control disagree", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(200, "first"));
  expect(await measure("next", "sample.txt", fetch)).toBe("CONTROL FAILED");
  expect(fetch).toHaveBeenCalledOnce();
});

it("distinguishes an unreadable response, a missing sample and a different body from a denial", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(200, "first")).mockRejectedValueOnce(new TypeError());
  expect(await measure("first", "sample.txt", fetch)).toBe("NO RESPONSE");
  fetch.mockResolvedValueOnce(reply(200, "next")).mockResolvedValueOnce(reply(404));
  expect(await measure("next", "sample.txt", fetch)).toBe("INCONCLUSIVE 404");
  fetch.mockResolvedValueOnce(reply(200, "next")).mockResolvedValueOnce(reply(200, "unexpected body"));
  expect(await measure("next", "sample.txt", fetch)).toBe("INCONCLUSIVE 200");
});
