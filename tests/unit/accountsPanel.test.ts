// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { AccountsPanel } from "../../src/components/layout/AccountsPanel";
import {
  SHARED_RESET_TITLE,
  formatResetShort,
  formatUpdatedAt,
} from "../../src/lib/accountRows";
import type { ProfileUsage, WindowStat } from "../../src/lib/ipc";
import type { ResetTickets } from "../../src/lib/resetTickets";
import { useResetTicketStore } from "../../src/stores/resetTicketStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useUsageStore } from "../../src/stores/usageStore";

vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false), confirm: vi.fn() }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const panelSource = read("../../src/components/layout/AccountsPanel.tsx");
const buttonSource = read("../../src/components/layout/AccountsButton.tsx");
const cliPanelSource = read("../../src/components/settings/CliAccountsPanel.tsx");
const titleBarSource = read("../../src/components/layout/TitleBar.tsx");
const progressSource = read("../../src/components/common/CliLoginProgress.tsx");

describe("active account guard", () => {
  it("never switches to the account already in use and keeps its row disabled", () => {
    const handler = panelSource.slice(
      panelSource.indexOf("const handleClick = async"),
      panelSource.indexOf("const message =", panelSource.indexOf("const handleClick = async")),
    );
    expect(handler).toContain('if (provider === "gemini" || row.is_active) return;');
    expect(panelSource).toMatch(/"data-account-switch": "true"[\s\S]*?\bdisabled,/);
  });

  it("leaves an unregistered live login clickable so it can be captured in place", () => {
    expect(panelSource).toContain("await capture(provider)");
    // registered && needs_relogin is what disables a row, not "not registered".
    expect(panelSource).toContain("providerBusy || row.needs_relogin");
  });
});

describe("titlebar button", () => {
  it("keeps a compact form at narrow widths and exposes the warning reason", () => {
    expect(buttonSource).not.toContain('return "hidden"');
    expect(buttonSource).toContain('return "compact"');
    expect(buttonSource).toContain("PROVIDER_ORDER.map((provider) => PROVIDER_SHORT[provider])");
    expect(buttonSource).toContain('role="img"');
    expect(buttonSource).toContain("aria-label={attention}");
  });

  it("exposes dialog state and moves focus into the panel when opened", () => {
    expect(buttonSource).toContain('aria-haspopup="dialog"');
    expect(buttonSource).toContain("aria-expanded={isOpen}");
    expect(panelSource).toContain('role="dialog"');
    expect(panelSource).toContain('querySelector<HTMLButtonElement>(');
    expect(panelSource).toContain('"button:not([disabled]):not([data-reset-ticket-chip]):not([data-reset-ticket-dismiss])"');
    expect(panelSource).toContain("(firstButton ?? menuRef.current)?.focus()");
  });

  it("keeps all four width modes reachable and polling centralized", () => {
    expect(buttonSource).toContain(
      'type AccountsButtonMode = "full" | "medium" | "compact" | "extreme"',
    );
    expect(buttonSource).toContain('if (resolved === "hidden") return "extreme";');
    expect(buttonSource).toContain('if (resolved === "compact" && flags.max1000) return "compact";');
    expect(buttonSource).toContain('if (resolved === "compact") return "medium";');
    expect(buttonSource).toContain('return "full";');
    expect(buttonSource).toContain("resolveMeterMode(flags, hasAccountChips)");
    expect(buttonSource).toContain('<WindowChip label="5h"');
    expect(buttonSource).toContain('<WindowChip label="7d"');
    expect(buttonSource).not.toContain("setInterval");
    expect(buttonSource).not.toContain('addEventListener("focus"');
  });

  it("is the only account surface the titlebar mounts", () => {
    expect(titleBarSource).toContain("<AccountsButton");
    expect(titleBarSource).not.toContain("<CliAccountBadge />");
    expect(titleBarSource).not.toContain("<UsageMeter />");
    expect(titleBarSource).not.toContain("<UsageAccountsDialog />");
  });
});

describe("panel layout", () => {
  it("puts each account on one row of two lines with a provider badge", () => {
    expect(panelSource).toContain("{usageOnly ? row.label : PROVIDER_SHORT[provider]}");
    expect(panelSource).toContain("const windows = displayWindows(row)");
    expect(panelSource).toContain("windows.map(({ key, ...window })");
    // The provider headings the old panel grouped by are gone.
    expect(panelSource).not.toContain("PROVIDER_TITLE");
  });

  it("keeps the trailing status label on screen no matter how many meters a row has", () => {
    // A row is a one-column grid: an auto column would take its width from the
    // widest line (the meters), lay the line above out at that width, and push
    // "使用中" past the 400px panel, which clips it.
    expect(panelSource).toContain('gridTemplateColumns: "minmax(0, 1fr)"');
    // Per-model windows buy their space by shrinking the meters, not by
    // wrapping the row onto more lines.
    expect(panelSource).toContain(
      'const dense = windows.length >= 4 ? "tight" : windows.length >= 3 ? "snug" : "roomy"',
    );
    expect(panelSource).toContain(
      'const cells = dense === "tight" ? 3 : dense === "snug" ? 5 : 10',
    );
    expect(panelSource).toContain('dense !== "tight" &&');
    expect(panelSource).not.toContain('flexWrap: "wrap"');
  });

  it("drops the provenance vocabulary that existed to reconcile two sources", () => {
    for (const gone of [
      "usageSourceLabel",
      "CLI 使用量",
      "使用量登録",
      "unattributedSummary",
      "accountNoticeMessage",
    ]) {
      expect(panelSource).not.toContain(gone);
    }
  });

  it("shows reset times in the local language, on hover", () => {
    expect(panelSource).not.toContain("Resets at");
    expect(panelSource).toContain("title={hint}");
  });

  it("links to the detail tab and leaves capture to the backend watcher", () => {
    expect(panelSource).toContain("アカウント管理");
    expect(panelSource).toContain("onOpenUsageSettings");
    // Outside logins are auto-registered by live_sync, so the footer has no
    // manual capture button (the settings panel keeps its update variant).
    expect(panelSource).not.toContain("+ 現在のログインを登録");
    expect(panelSource).not.toContain("先にログインが必要です");
  });

  it("confirms before switching and keeps the warning wording", () => {
    expect(panelSource).toContain("switchWarningText(");
    expect(panelSource).toContain('title: "CLI アカウントを切り替える"');
    expect(panelSource).toContain('kind: "warning"');
    expect(panelSource).toContain('cancelLabel: "キャンセル"');
  });
});

describe("CliAccountsPanel editing contracts", () => {
  it("does not submit or cancel a rename while the IME is composing", () => {
    const keys = cliPanelSource.slice(cliPanelSource.indexOf("function LabelEditor"));
    const composing = keys.indexOf("if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;");
    expect(composing).toBeGreaterThan(0);
    expect(keys.indexOf('if (event.key === "Enter") onSave();')).toBeGreaterThan(composing);
    expect(keys.indexOf('if (event.key === "Escape") {')).toBeGreaterThan(composing);
  });
});

describe("add account entry points", () => {
  const footerSource = panelSource.slice(panelSource.indexOf("function Footer"));

  it("lets the panel add an account with no live login, unlike capture", () => {
    expect(footerSource).toContain("+ アカウントを追加");
    // Only an in-flight login disables it; `canCapture` gates the other button.
    expect(footerSource).toContain("disabled={loginInProgress}");
    expect(footerSource).toContain('startLogin(provider, "new")');
  });

  it("shows the wait in the button and takes its abort from the shared component", () => {
    expect(footerSource).toContain("ログイン待機中… ${loginRemainingLabel(loginEntry.startedAt, nowMs)}");
    expect(footerSource).toContain("<CliLoginProgress provider={loginProvider} compact />");
    // Exactly one abort control in the footer, and it is the shared one.
    expect(progressSource).toContain("中止");
    expect(footerSource).not.toContain("中止");
  });

  it("keeps one abort control and the three stage strings in the shared component", () => {
    expect(progressSource).toContain('"ログイン画面を開いています…"');
    expect(progressSource).toContain('"登録中…"');
    expect(progressSource).toContain("`ログインの完了を待っています… ${loginRemainingLabel(entry.startedAt, nowMs)}`");
    // Each provider's block in settings shows its own login under its add button.
    expect(cliPanelSource).toContain("<CliLoginProgress provider={provider} />");
  });

  it("opens the provider choice on left click, never a context menu", () => {
    expect(footerSource).toContain('aria-haspopup="menu"');
    expect(footerSource).toContain("setAddMenuOpen(open => !open)");
    expect(panelSource).not.toContain("onContextMenu");
  });

  it("has no manual capture action; registration is the watcher's job", () => {
    expect(footerSource).not.toContain("現在のログインを登録");
    expect(footerSource).not.toContain("capture(");
    // An unregistered row can still be captured in place while the watcher
    // has not caught up yet.
    expect(panelSource).toContain("await capture(provider)");
  });

  it("offers add buttons and an in-place relogin in the settings panel", () => {
    // The button sits inside its provider's block, so the visible text drops
    // the provider name; the accessible name keeps it.
    expect(cliPanelSource).toContain("+ アカウントを追加");
    expect(cliPanelSource).toContain("aria-label={addAccountLabel(provider)}");
    expect(cliPanelSource).toContain('startLogin(provider, "new")');
    expect(cliPanelSource).toContain('label="ログインし直す"');
    expect(cliPanelSource).toContain('startLogin(profile.provider, "reauth", profile.id)');
    // A profile kept for re-login must still be removable from the same row.
    expect(cliPanelSource).toContain('label="削除"');
    // The add menu also imports the current login.
    expect(cliPanelSource).toContain("現在のログインを登録/更新");
    expect(cliPanelSource).toContain("void capture(provider)");
  });
});

function stat(pct: number, resets_at: string): WindowStat {
  return { pct, resets_at };
}

function usageRow(overrides: Partial<ProfileUsage> = {}): ProfileUsage {
  return {
    profile_id: "row-1",
    provider: "claude",
    label: "one",
    email: "anna@example.com",
    plan: null,
    registered: true,
    is_active: false,
    needs_relogin: false,
    state: "ok",
    five_hour: null,
    seven_day: null,
    seven_day_sonnet: null,
    seven_day_opus: null,
    model_windows: [],
    error_code: null,
    retry_at: null,
    fetched_at: "2026-08-21T12:00:00Z",
    ...overrides,
  };
}

function renderPanel(row: ProfileUsage): string {
  return renderToStaticMarkup(
    createElement(AccountsPanel, {
      rows: [row],
      onClose: () => {},
      onOpenUsageSettings: () => {},
    }),
  );
}

it("keeps the list time visible in Japanese until the list timestamp arrives", async () => {
  const previous = useUsageStore.getState().generatedAt;
  const container = document.createElement("div");
  const root = createRoot(container);
  const generatedAt = "2026-08-22T02:30:00Z";
  try {
    useUsageStore.setState({ generatedAt: null });
    await act(async () => {
      root.render(createElement(AccountsPanel, {
        rows: [usageRow()], onClose: () => {}, onOpenUsageSettings: () => {},
      }));
    });
    const header = container.querySelector("header")!;
    expect(header.textContent).toContain("一覧取得時刻：不明");
    expect(header.textContent).not.toContain("unknown");
    await act(async () => { useUsageStore.setState({ generatedAt }); });
    expect(header.textContent).toContain("一覧取得時刻：" + formatUpdatedAt(generatedAt));
  } finally {
    await act(async () => { root.unmount(); });
    useUsageStore.setState({ generatedAt: previous });
  }
});

describe("reset ticket chip (render)", () => {
  const tickets: ResetTickets = {
    available: 2, expires_at: "2027-11-14T20:44:58+00:00", usable_now: true,
    blocked_reason: null, clears: ["five_hour", "seven_day"], moves_weekly_reset: false,
    requires_limit: false, title: null,
  };

  it("shows a header total and chip only for a positive count", () => {
    const html = renderPanel(usageRow({ reset_tickets: tickets }));
    expect(html).toContain("券 CC 2");
    expect(html).toContain("券2");
    expect(renderPanel(usageRow({ reset_tickets: { ...tickets, available: 0 } }))).not.toContain("券2");
    expect(renderPanel(usageRow())).not.toContain("券 CC");
  });

  it("renders the switch and chip as sibling buttons", () => {
    const html = renderPanel(usageRow({ reset_tickets: tickets }));
    expect(html).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>).)*<button\b/s);
    expect((html.match(/<button\b/g) ?? []).length).toBeGreaterThan(1);
    expect(html).toContain('data-account-switch="true"');
    expect(html).toContain('data-reset-ticket-chip="true"');
    expect(html).toMatch(/<span\b(?=[^>]*aria-hidden="true")(?=[^>]*visibility:hidden)[^>]*>券2(?: [^<]*)?<\/span>/);
    expect(panelSource).toContain('opacity: disabled && !row.is_active ? 0.6 : 1');
    expect(panelSource).not.toContain('pointerEvents:');
  });

  it("shows the result only within its matching row", async () => {
    useResetTicketStore.setState({ message: { profileId: "matching", tone: "ok", text: "synthetic result" } });
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderRow = (profileId: string) => createElement(AccountsPanel, {
      rows: [usageRow({ profile_id: profileId, reset_tickets: tickets })],
      onClose: () => {}, onOpenUsageSettings: () => {},
    });
    try {
      await act(async () => { root.render(renderRow("matching")); });
      expect(container.innerHTML).toContain('data-reset-ticket-dismiss="true"');
      expect(container.innerHTML).toContain("synthetic result");
      await act(async () => { root.render(renderRow("other")); });
      expect(container.innerHTML).not.toContain("synthetic result");
    } finally {
      await act(async () => { root.unmount(); });
      useResetTicketStore.setState({ message: null });
    }
  });
});

function countResetMarks(html: string): number {
  return (html.match(/↻/g) ?? []).length;
}

describe("Gemini usage row", () => {
  it("shows the agy email, full quota group names and reset hover with no account actions", () => {
    const resetAt = "2026-11-20T00:00:00Z";
    const html = renderPanel(usageRow({
      profile_id: "live:gemini",
      provider: "gemini",
      label: "Gemini",
      email: "agy@example.test",
      registered: false,
      model_windows: [
        { key: "Pro", window: stat(75, resetAt) },
        { key: "Flash", window: stat(40, resetAt) },
        { key: "Claude", window: { pct: 90, resets_at: "" } },
      ],
    }));
    const holder = document.createElement("div");
    holder.innerHTML = html;
    const row = holder.querySelector('[title="agy@example.test"]')!;
    expect(row.tagName).toBe("DIV");
    expect(row.textContent).toContain("Gemini");
    expect(row.textContent).toContain("agy@example.test");
    expect(holder.querySelector("[data-account-switch]")).toBeNull();
    expect(holder.querySelector("[data-account-subscription]")).toBeNull();
    for (const [group, pct] of [["Pro", "75%"], ["Flash", "40%"], ["Claude", "90%"]]) {
      const meter = [...row.querySelectorAll("span[title]")].find((span) => span.getAttribute("title")!.startsWith(group));
      expect(meter?.textContent).toBe(group + pct);
      expect(meter?.getAttribute("title")).toMatch(group === "Claude" ? /^Claude$/ : /リセット/);
    }
  });
});

describe("Gemini usage row settings", () => {
  it("opens the Gemini section of the account settings", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const onClose = vi.fn();
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { run(0); return 0; });
    try {
      await act(async () => {
        root.render(createElement(AccountsPanel, {
          rows: [usageRow({ profile_id: "live:gemini", provider: "gemini", label: "Gemini", registered: false })],
          onClose, onOpenUsageSettings: () => {},
        }));
      });
      const open = [...container.querySelectorAll("button")].find((button) => button.textContent === "設定で切り替え")!;
      await act(async () => { open.click(); });
      expect(onClose).toHaveBeenCalledOnce();
      expect(useUiStore.getState()).toMatchObject({ requestedSettingsTab: "usage", requestedAccountProvider: "gemini" });
    } finally {
      await act(async () => { root.unmount(); });
      useUiStore.getState().clearRequestedSettingsTab();
      vi.unstubAllGlobals();
    }
  });
});

describe("Gemini usage row limits", () => {
  it.each([[94, null], [95, "Gemini 5h 残量わずか"], [100, "Gemini 5h制限"]] as const)("at %i%% shows %s", (pct, label) => {
    const holder = document.createElement("div");
    holder.innerHTML = renderPanel(usageRow({ profile_id: "live:gemini", provider: "gemini", label: "Gemini",
      registered: false, model_windows: [{ key: "Gemini 5h", window: stat(pct, "") }] }));
    expect(holder.querySelector("[data-account-limit]")?.textContent ?? null).toBe(label);
  });
});

describe("shared reset mark (render)", () => {
  const sharedIso = "2026-08-27T00:00:00Z";

  it("draws only Grok's 7d meter and reset even when a product is exhausted", () => {
    const html = renderPanel(
      usageRow({
        provider: "grok",
        email: "grok-user@example.test",
        seven_day: stat(65, sharedIso),
        model_windows: [
          { key: "GrokBuild", window: stat(100, sharedIso) },
          { key: "GrokHeavy", window: stat(4, sharedIso) },
          { key: "GrokFast", window: stat(2, sharedIso) },
        ],
      }),
    );
    const label = formatResetShort(sharedIso);
    expect(countResetMarks(html)).toBe(1);
    expect(html).toContain(`↻${label}`);
    expect(html).toContain(SHARED_RESET_TITLE);
    expect(html).toContain(">7d<");
    expect(html).not.toContain("GrokBuild");
    expect(html).not.toContain("一部モデル制限");
  });

  it("T3: draws one ↻ per window when the dates differ, and no shared mark", () => {
    const html = renderPanel(
      usageRow({
        five_hour: stat(12, "2026-07-20T00:00:00Z"),
        seven_day: stat(22, "2026-08-26T00:00:00Z"),
        model_windows: [
          { key: "seven_day_fable", window: stat(26, "2026-08-28T00:00:00Z") },
        ],
      }),
    );
    expect(countResetMarks(html)).toBe(3);
    expect(html).toContain(`↻${formatResetShort("2026-07-20T00:00:00Z")}`);
    expect(html).toContain(`↻${formatResetShort("2026-08-26T00:00:00Z")}`);
    expect(html).toContain(`↻${formatResetShort("2026-08-28T00:00:00Z")}`);
    expect(html).not.toContain(SHARED_RESET_TITLE);
  });

  it("T4: keeps one shared ↻ in tight rows and draws none when tight dates differ", () => {
    const sharedHtml = renderPanel(
      usageRow({
        provider: "codex",
        seven_day: stat(65, sharedIso),
        model_windows: [
          { key: "a", window: stat(59, sharedIso) },
          { key: "b", window: stat(4, sharedIso) },
          { key: "c", window: stat(2, sharedIso) },
        ],
      }),
    );
    expect(countResetMarks(sharedHtml)).toBe(1);
    expect(sharedHtml).toContain(`↻${formatResetShort(sharedIso)}`);
    expect(sharedHtml).toContain(SHARED_RESET_TITLE);

    const mixedHtml = renderPanel(
      usageRow({
        seven_day: stat(10, "2026-08-22T00:00:00Z"),
        model_windows: [
          { key: "a", window: stat(20, "2026-08-23T00:00:00Z") },
          { key: "b", window: stat(30, "2026-08-24T00:00:00Z") },
          { key: "c", window: stat(40, "2026-08-25T00:00:00Z") },
        ],
      }),
    );
    expect(countResetMarks(mixedHtml)).toBe(0);
    expect(mixedHtml).not.toContain(SHARED_RESET_TITLE);
  });

  it("T2-claude: draws exactly one ↻ on a Claude snug row whose windows share a date", () => {
    const html = renderPanel(
      usageRow({
        provider: "claude",
        five_hour: stat(12, sharedIso),
        seven_day: stat(22, sharedIso),
        seven_day_sonnet: stat(26, sharedIso),
      }),
    );
    expect(countResetMarks(html)).toBe(1);
    expect(html).toContain(`↻${formatResetShort(sharedIso)}`);
    expect(html).toContain(SHARED_RESET_TITLE);
  });

  it("T2-claude-roomy: draws exactly one ↻ on a Claude two-window row with a shared date", () => {
    const html = renderPanel(
      usageRow({
        provider: "claude",
        five_hour: stat(12, sharedIso),
        seven_day: stat(22, sharedIso),
      }),
    );
    expect(countResetMarks(html)).toBe(1);
    expect(html).toContain(`↻${formatResetShort(sharedIso)}`);
    expect(html).toContain(SHARED_RESET_TITLE);
  });

  it("T2-claude-stale: keeps one shared ↻ on a Claude cooldown row with last-known windows", () => {
    const html = renderPanel(
      usageRow({
        provider: "claude",
        state: "cooldown",
        retry_at: "2026-08-21T13:00:00Z",
        five_hour: stat(12, sharedIso),
        seven_day: stat(22, sharedIso),
        seven_day_sonnet: stat(26, sharedIso),
      }),
    );
    expect(countResetMarks(html)).toBe(1);
    expect(html).toContain(`↻${formatResetShort(sharedIso)}`);
    expect(html).toContain(SHARED_RESET_TITLE);
  });
});


// Reported as "the grok limit shows three numbers and I can't tell what any of
// them are". Every row marks its reset with the arrow, whatever its meter
// count: a codex row carries one meter and used to spell the word out, which
// put it beside two-meter rows that did not, and the odd one out read as a
// different kind of value.
describe("reset dates are marked the same way on every row", () => {
  const resetIso = "2026-08-29T00:00:00Z";

  it("keeps the arrow on a lone meter", () => {
    const html = renderPanel(usageRow({
      provider: "grok",
      seven_day: stat(65, resetIso),
    }));

    // The hover copy still says "リセット <full date>" — only the visible mark
    // is the arrow.
    expect(html).not.toContain(`>リセット ${formatResetShort(resetIso)}<`);
    expect(countResetMarks(html)).toBe(1);
  });

  it("keeps the arrow once a second meter shares the line", () => {
    const html = renderPanel(usageRow({
      five_hour: stat(20, "2026-08-27T00:00:00Z"),
      seven_day: stat(65, resetIso),
    }));

    expect(html).not.toContain(`>リセット ${formatResetShort(resetIso)}<`);
    expect(countResetMarks(html)).toBe(2);
  });

  it("still labels the fetch time so it is not read as a limit", () => {
    const html = renderPanel(usageRow({
      provider: "grok",
      seven_day: stat(65, resetIso),
    }));

    expect(html).toContain("取得 ");
  });
});

describe("contract information in the account panel", () => {
  it("keeps contract dates visible for the active account without enabling a switch", () => {
    const markup = renderPanel(usageRow({
      is_active: true, provider: "codex", plan: "prolite",
      subscription: { plan: "prolite", source: "codex_subscription",
        checked_at: "2026-10-05T12:00:00Z", started_at: null,
        renews_at: null, ends_at: "2026-10-20T12:00:00Z", will_renew: false },
    }));
    const holder = document.createElement("div");
    holder.innerHTML = markup;
    expect(holder.querySelector<HTMLButtonElement>("[data-account-switch]")!.disabled).toBe(true);
    expect(holder.querySelector("[data-account-subscription]")!.textContent)
      .toContain("有料期間終了 2026/10/20");
    expect(holder.querySelector("[data-account-switch] [data-account-subscription]")).toBeNull();
  });

  it("identifies unavailable contract dates and offers an independent refresh action", () => {
    const markup = renderPanel(usageRow());
    expect(markup).toContain("契約更新日・終了日：未取得");
    expect(markup).toContain("プラン未確認");
    expect(markup).toContain("一覧取得");
    expect(markup).toContain("再取得");
  });
});

describe("account availability in the panel", () => {
  it("shows usable candidates above blocked accounts and expands limits on demand", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const blocked = usageRow({ profile_id: "blocked", email: "blocked@example.test",
      seven_day: stat(100, "2026-10-12T00:00:00Z") });
    const available = usageRow({ profile_id: "available", email: "available@example.test",
      seven_day: stat(20, "2026-10-12T00:00:00Z") });
    try {
      await act(async () => {
        root.render(createElement(AccountsPanel, {
          rows: [blocked, available], onClose: () => {}, onOpenUsageSettings: () => {},
        }));
      });
      expect(Array.from(container.querySelectorAll("section[data-account-group]"))
        .map((group) => group.getAttribute("data-account-group"))).toEqual(["available", "limited"]);
      expect(container.textContent).toContain("available@example.test");
      expect(container.textContent).not.toContain("blocked@example.test");
      const toggle = container.querySelector<HTMLButtonElement>('[data-account-group="limited"] > button')!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await act(async () => { toggle.click(); });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(container.textContent).toContain("blocked@example.test");
      expect(container.textContent).toContain("週間制限");
      expect(container.querySelector<HTMLButtonElement>('[data-account-group="limited"] [data-account-switch]')!.disabled).toBe(false);
      await act(async () => { toggle.click(); });
      expect(container.querySelector('[data-account-group="limited"] [data-account-switch]')).toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it("keeps a restricted active account visible with its weekly-limit label", () => {
    const markup = renderPanel(usageRow({ is_active: true,
      seven_day: stat(100, "2026-10-12T00:00:00Z") }));
    expect(markup).toContain('data-account-group="active"');
    expect(markup).toContain("anna@example.com");
    expect(markup).toContain("週間制限");
    expect(markup).toContain('data-account-switch="true"');
  });
});
