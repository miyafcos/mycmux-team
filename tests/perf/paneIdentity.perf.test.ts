// @vitest-environment jsdom
import { expect, it } from "vitest";
import { hundredPanes, resolve } from "../helpers/paneIdentities";

it("resolves 100 panes within ten milliseconds", () => {
  const tabs = hundredPanes();
  const first = resolve(tabs);
  const start = performance.now();
  const second = resolve(tabs);
  expect(performance.now() - start).toBeLessThan(10);
  expect(second).toEqual(first);
});
