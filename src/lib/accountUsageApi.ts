import { accountLimitLabel, groupAccountRows, type AccountGroupId } from "./accountAvailability";
import { getAccountUsage, getCachedGeminiUsageForApi, type AccountUsageReport, type ProfileUsage } from "./ipc";

export type PresentedAccountUsage = ProfileUsage & {
  availability_group: AccountGroupId;
  availability_order: number;
  availability_label: string | null;
};

export type PresentedAccountUsageReport = Omit<AccountUsageReport, "accounts"> & {
  accounts: PresentedAccountUsage[];
  availability_groups: {
    id: AccountGroupId;
    label: string;
    collapsible: boolean;
    profile_ids: string[];
  }[];
};

/** Add PC presentation without changing raw fields or the source row order. */
export function presentAccountUsage(report: AccountUsageReport): PresentedAccountUsageReport {
  const groups = groupAccountRows(report.accounts);
  const positions = new Map<ProfileUsage, { availability_group: AccountGroupId; availability_order: number }>();
  for (const group of groups) {
    group.rows.forEach((row, index) => positions.set(row, {
      availability_group: group.id, availability_order: index,
    }));
  }
  return {
    ...report,
    accounts: report.accounts.map((row) => ({
      ...row, ...positions.get(row)!, availability_label: accountLimitLabel(row),
    })),
    availability_groups: groups.map((group) => ({
      id: group.id, label: group.label, collapsible: group.collapsible,
      profile_ids: group.rows.map((row) => row.profile_id),
    })),
  };
}

export const USAGE_PROVIDERS = ["claude", "codex", "gemini", "grok"] as const;

// agy's fixed group names. Any other window name stays unprinted.
const GEMINI_BRIEF_NAMES: Record<string, string> = {
  "Gemini 7d": "gemini-7d", "Gemini 5h": "gemini-5h",
  "Claude 7d": "claude-7d", "Claude 5h": "claude-5h",
};

function utcTime(value: string | null | undefined): string {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "?";
}

export function briefAccountUsage(report: AccountUsageReport): { lines: string[] } {
  const counts = new Map<string, number>();
  const now = Date.parse(report.generated_at);
  return {
    lines: report.accounts.flatMap((row) => {
      if (!USAGE_PROVIDERS.includes(row.provider)) return [];
      const n = (counts.get(row.provider) ?? 0) + 1;
      counts.set(row.provider, n);
      const used = (window: ProfileUsage["seven_day"]) => window && Number.isFinite(window.pct)
        ? String(Math.round(window.pct)) + "%/" + utcTime(window.resets_at)
        : "?";
      // Grok is judged by its weekly total alone, as on the screen.
      if (row.provider === "grok" && !(row.seven_day && Number.isFinite(row.seven_day.pct))) {
        return ["grok #" + n + " 利用枠不明"];
      }
      const mins = Math.floor((now - Date.parse(row.fetched_at)) / 60000);
      const age = Number.isFinite(mins) ? String(Math.max(0, mins)) + "m" : "?";
      const windows = row.provider === "gemini"
        ? row.model_windows.map(({ key, window }, index) =>
          (GEMINI_BRIEF_NAMES[key] ?? "w" + (index + 1)) + "=" + used(window)).join(" ") || "usage=?"
        : row.provider === "grok"
          ? "7d=" + used(row.seven_day)
          : "5h=" + used(row.five_hour) + " 7d=" + used(row.seven_day);
      return [row.provider + " #" + n + " " + windows + " age=" + age + (row.is_active ? " active" : "")];
    }),
  };
}

/** The full list carries Gemini's last reading too; it never asks Google. */
async function withCachedGemini(report: AccountUsageReport): Promise<AccountUsageReport> {
  if (report.accounts.some((row) => row.provider === "gemini")) return report;
  const gemini = await getCachedGeminiUsageForApi().catch(() => null);
  const rows = gemini?.accounts.filter((row) => row.provider === "gemini") ?? [];
  return rows.length > 0 ? { ...report, accounts: [...report.accounts, ...rows] } : report;
}

export async function getAccountUsageForApi(args?: Record<string, unknown> | null) {
  const provider = args?.provider;
  const brief = args?.brief;
  if (provider !== undefined && !USAGE_PROVIDERS.some((candidate) => candidate === provider)) {
    throw new Error("Unknown usage provider");
  }
  if (brief !== undefined && typeof brief !== "boolean") throw new Error("usage brief must be a boolean");
  let report: AccountUsageReport;
  try {
    report = provider === "gemini" ? await getCachedGeminiUsageForApi() : await getAccountUsage(false, "account.usage");
    if (provider === undefined) report = await withCachedGemini(report);
  } catch (error) {
    if (provider === "grok" && brief) return { lines: ["grok 利用枠不明"] };
    throw error;
  }
  const filtered = provider ? { ...report, accounts: report.accounts.filter((row) => row.provider === provider) } : report;
  if (provider === "grok" && brief && filtered.accounts.length === 0) return { lines: ["grok 利用枠不明"] };
  return brief ? briefAccountUsage(filtered) : presentAccountUsage(filtered);
}
