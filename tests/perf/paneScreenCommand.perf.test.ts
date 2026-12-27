import { expect, it } from "vitest";
import { withBlockedScreenPoll } from "../helpers/paneScreenCommand";

it("reads interactively within 250 ms during a stalled screen poll", async () => {
  await withBlockedScreenPoll(async readLines => {
    const before = performance.now();
    const result = await readLines();
    expect(performance.now() - before).toBeLessThan(250);
    expect(result).toEqual({ sessionId: "pty-workspace", lines: ["screen", "last", "NEW"] });
  });
});
