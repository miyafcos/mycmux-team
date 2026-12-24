import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scanRateLimit } from "../../src/lib/rateLimitScan";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

const CLIS = ["claude", "codex", "claude-codex", "grok", "antigravity"];
const reached = fixture("rateLimitClaudeReached.txt").trim();

describe("scanRateLimit", () => {
  it("recognizes sampled Claude limit-reached text", () => {
    expect(scanRateLimit(fixture("rateLimitClaudeReached.txt"), "claude")).toMatchObject({
      kind: "limit-reached",
      evidence: "usage limit reached",
    });
  });

  it("keeps sampled warning and Codex model-choice prompt distinct from a stop", () => {
    expect(scanRateLimit(fixture("rateLimitClaudeNearLimit.txt"), "claude")).toMatchObject({ kind: "near-limit" });
    expect(scanRateLimit(fixture("rateLimitCodexNearLimit.txt"), "codex")).toMatchObject({
      kind: "near-limit",
      evidence: "Approaching rate limits",
    });
  });

  it("strips ANSI escapes and rejects unrelated limits and normal quota rows", () => {
    expect(scanRateLimit("\u001b[31mUsage limit reached\u001b[0m", "claude")).toMatchObject({ kind: "limit-reached" });
    expect(scanRateLimit("read limit is 200 lines\n5h 72% | 7d 41%", "claude")).toEqual({ kind: "none" });
  });

  it.each(CLIS)("reads the notice at the start of a row or behind the %s result mark", (cli) => {
    for (const row of [reached, ` ${reached}`, `  ⎿  ${reached}`, `■ ${reached}`, "Usage limit reached. Resets at 10:45 pm."]) {
      expect(scanRateLimit(row, cli), row).toMatchObject({ kind: "limit-reached" });
    }
  });

  it("reads an agy launch name as Antigravity", () => {
    expect(scanRateLimit(reached, "agy")).toMatchObject({ kind: "limit-reached" });
  });

  it.each([
    `The log said: ${reached}`,
    `● ${reached}`,
    `> ${reached}`,
    `     ${reached}`,
    `${reached} is what the test expects`,
    "HTTP 429 Too Many Requests",
    "too many requests",
    "Error: rate limit reached",
    "docs: we were approaching rate limits yesterday",
  ])("ignores the words outside a notice: %s", (row) => {
    for (const cli of CLIS) expect(scanRateLimit(row, cli), cli).toEqual({ kind: "none" });
  });

  it.each([undefined, null, "none", "shell", "hermes"])("reads nothing in a terminal running %s", (cli) => {
    expect(scanRateLimit(reached, cli)).toEqual({ kind: "none" });
  });
});
