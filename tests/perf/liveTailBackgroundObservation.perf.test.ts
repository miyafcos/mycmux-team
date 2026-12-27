import { expect, it } from "vitest";
import { controller, prepareResumedScreen, resumedSizes } from "../helpers/liveTailObservation";
import { LIVE_TAIL_READ_TIMEOUT_MS } from "../../src/stores/liveTailStore";

it.each(resumedSizes)("reads a resumed screen at %i bytes within the observation bound", async bytes => {
  prepareResumedScreen(bytes);
  const start = performance.now();
  const response = await controller.getForApi();
  expect(performance.now() - start).toBeLessThan(LIVE_TAIL_READ_TIMEOUT_MS);
  expect(response.tabs.find(tab => tab.sessionId === "resumed")).toMatchObject({
    readable: true, rows: ["Resume complete", "Final answer from resumed conversation"],
  });
});
