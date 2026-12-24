import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { presentAccountUsage } from "../../src/lib/accountUsageApi";
import { accountLimitLabel, groupAccountRows } from "../../src/lib/accountAvailability";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import type { AccountUsageReport } from "../../src/lib/ipc";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(),
}));

const fixture = JSON.parse(readFileSync(new URL("../fixtures/account-usage-api-v1.json", import.meta.url), "utf8")) as {
  schema_version: number;
  cases: { id: string; input: AccountUsageReport; expected: ReturnType<typeof presentAccountUsage> }[];
};

function checkPreserved(input: AccountUsageReport): void {
  const before = structuredClone(input);
  const reply = presentAccountUsage(input);
  const { availability_groups: groups, ...raw } = reply;
  const rawAccounts = raw.accounts.map(({ availability_group, availability_order, availability_label, ...row }) => row);
  expect({ ...raw, accounts: rawAccounts }).toEqual(before);
  expect(input).toEqual(before);
  expect(groups).toEqual(groupAccountRows(input.accounts).map((group) => ({
    id: group.id, label: group.label, collapsible: group.collapsible,
    profile_ids: group.rows.map((row) => row.profile_id),
  })));
  for (const group of groupAccountRows(input.accounts)) {
    group.rows.forEach((row, index) => {
      const projected = reply.accounts.find((item) => item.profile_id === row.profile_id)!;
      expect(projected.availability_group).toBe(group.id);
      expect(projected.availability_order).toBe(index);
      expect(projected.availability_label).toBe(accountLimitLabel(row));
    });
  }
}

describe("portable account usage v1 contract", () => {
  it("has a versioned fixed fixture with explicit expected reports", () => {
    expect(fixture.schema_version).toBe(1);
    expect(fixture.cases).toHaveLength(10);
  });

  it.each(fixture.cases)("matches the explicit fixture and PC projection: $id", ({ input, expected }) => {
    expect(presentAccountUsage(input)).toEqual(expected);
    checkPreserved(input);
  });

  it.each([NaN, Infinity, -Infinity])("shares the PC finite-number policy for %s", (pct) => {
    const input = structuredClone(fixture.cases[0].input);
    const row = input.accounts[4];
    row.five_hour = { pct, resets_at: null };
    row.seven_day = null;
    row.seven_day_sonnet = { pct, resets_at: null };
    checkPreserved(input);
    expect(presentAccountUsage(input).accounts[4].availability_group).toBe("unverified");
  });

  it("retains unrecognized additive raw metadata", () => {
    const input = { ...fixture.cases[0].input, future_report: { value: null }, accounts: fixture.cases[0].input.accounts.map((row) => ({ ...row, future_row: { value: 1 } })) };
    checkPreserved(input);
    expect(presentAccountUsage(input)).toMatchObject({ future_report: { value: null } });
  });

  const geminiCall = ["get_account_usage", { apiCommand: "account.usage", geminiOnly: true, afterSwitch: true }] as const;

  it.each(["account.usage", "usage"])("dispatches %s through the same projection without new provider requests", async (command) => {
    vi.mocked(invoke).mockReset().mockResolvedValue(fixture.cases[0].input);
    expect(await handleSocketCommand(command, {})).toEqual(fixture.cases[0].expected);
    // The second call only reads what the Gemini fetcher already has.
    expect(vi.mocked(invoke).mock.calls).toEqual([["get_account_usage", { apiCommand: "account.usage" }], [...geminiCall]]);
  });

  it("adds the cached Gemini row to the full list, and nothing when there is none", async () => {
    const claude = { ...fixture.cases[0].input.accounts[0], fetched_at: "2026-12-09T01:00:00Z" };
    const gemini = { ...claude, provider: "gemini" as const, profile_id: "live:gemini", five_hour: null, seven_day: null,
      model_windows: [{ key: "Gemini 7d", window: { pct: 10, resets_at: "" } }] };
    const report = (accounts: (typeof claude)[]) => ({ generated_at: "2026-12-09T01:02:00Z", accounts });
    const answer = (cached: () => Promise<unknown>) => vi.mocked(invoke).mockReset().mockImplementation(async (_command, args) =>
      (args as { geminiOnly?: boolean }).geminiOnly ? cached() : report([claude]));
    const providers = async () => (await handleSocketCommand("account.usage", { brief: true }) as { lines: string[] })
      .lines.map((line) => line.split(" ")[0]);

    answer(async () => report([gemini]));
    expect(await providers()).toEqual(["claude", "gemini"]);
    answer(async () => report([]));
    expect(await providers()).toEqual(["claude"]);
    answer(async () => { throw new Error("unavailable"); });
    expect(await providers()).toEqual(["claude"]);
  });

  it("never offers the signed-in Gemini login as a switch candidate", async () => {
    const claude = { ...fixture.cases[0].input.accounts[0], is_active: false,
      five_hour: { pct: 10, resets_at: null }, seven_day: null };
    const gemini = { ...claude, provider: "gemini" as const, profile_id: "live:gemini", five_hour: null, seven_day: null,
      model_windows: [{ key: "Gemini 7d", window: { pct: 10, resets_at: "" } }] };
    vi.mocked(invoke).mockReset().mockImplementation(async (_command, args) => ({
      generated_at: "2026-12-09T01:02:00Z",
      accounts: [(args as { geminiOnly?: boolean }).geminiOnly ? gemini : claude],
    }));
    const reply = await handleSocketCommand("account.usage", {}) as ReturnType<typeof presentAccountUsage>;
    expect(reply.availability_groups.map((group) => [group.id, group.profile_ids])).toEqual([
      ["active", ["live:gemini"]],
      ["available", [claude.profile_id]],
    ]);
  });

  it("names agy's four limits in brief output and numbers any other window", async () => {
    const window = { pct: 5, resets_at: "" };
    const report = { generated_at: "2026-12-09T01:00:00Z", accounts: [{
      ...fixture.cases[0].input.accounts[0], provider: "gemini", fetched_at: "2026-12-09T01:00:00Z",
      model_windows: ["Gemini 7d", "Gemini 5h", "Claude 7d", "Claude 5h", "private descriptor"].map((key) => ({ key, window })),
    }] };
    vi.mocked(invoke).mockReset().mockResolvedValue(report);
    expect(await handleSocketCommand("account.usage", { provider: "gemini", brief: true })).toEqual({
      lines: ["gemini #1 gemini-7d=5%/? gemini-5h=5%/? claude-7d=5%/? claude-5h=5%/? w5=5%/? age=0m"],
    });
  });

  it("reports Grok's weekly total in brief output, not a product's share", async () => {
    const report = { generated_at: "2026-12-09T01:00:00Z", accounts: [{
      ...fixture.cases[0].input.accounts[0], provider: "grok", fetched_at: "2026-12-09T01:00:00Z",
      five_hour: null, seven_day: { pct: 64, resets_at: null },
      model_windows: [{ key: "GrokBuild", window: { pct: 58, resets_at: "" } }],
    }] };
    vi.mocked(invoke).mockReset().mockResolvedValue(report);
    expect(await handleSocketCommand("account.usage", { provider: "grok", brief: true })).toEqual({
      lines: ["grok #1 7d=64%/? age=0m"],
    });
  });

  it("uses the cached Gemini route and keeps private fields out of brief output", async () => {
    const row = fixture.cases[0].input.accounts[0];
    const report = { generated_at: "2026-12-09T01:02:00Z", accounts: [{
      ...row, provider: "gemini", label: "Private label", fetched_at: "2026-12-09T01:00:00Z", is_active: true,
      model_windows: [{ key: "private descriptor", window: { pct: 22, resets_at: "2026-12-09T03:00:00Z" } }],
    }] };
    vi.mocked(invoke).mockReset().mockResolvedValue(report);
    expect(await handleSocketCommand("account.usage", { provider: "gemini", brief: true })).toEqual({
      lines: ["gemini #1 w1=22%/2026-12-09T03:00:00.000Z age=2m active"],
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("get_account_usage", {
      apiCommand: "account.usage", geminiOnly: true, afterSwitch: true,
    });
  });

  it("reports unknown Grok quota when usage is unsupported, missing or unavailable", async () => {
    const args = { provider: "grok", brief: true };
    vi.mocked(invoke).mockReset().mockResolvedValue(fixture.cases[0].input);
    expect(await handleSocketCommand("account.usage", args)).toEqual({ lines: ["grok #1 利用枠不明"] });
    vi.mocked(invoke).mockResolvedValue({ ...fixture.cases[0].input, accounts: [] });
    expect(await handleSocketCommand("account.usage", args)).toEqual({ lines: ["grok 利用枠不明"] });
    vi.mocked(invoke).mockRejectedValue(new Error("unavailable"));
    expect(await handleSocketCommand("account.usage", args)).toEqual({ lines: ["grok 利用枠不明"] });
  });

  it("publishes the account capabilities while keeping the existing API version", () => {
    const rust = readFileSync(new URL("../../src-tauri/src/socket.rs", import.meta.url), "utf8");
    const payload = rust.slice(rust.indexOf("fn system_version_payload()"), rust.indexOf("fn account_api_log_line"));
    expect(payload).toContain('"account.switch.v1"');
    expect(payload).toContain('"account.usage.presentation.v1"');
    expect(rust).toContain("const SOCKET_API_MAJOR: u64 = 1;");
    expect(rust).toContain("const SOCKET_API_MINOR: u64 = 0;");
  });
});
