// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TrialReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import { TrialRequestCard } from "../../src/components/terminal/TrialConversation";
import type { WireRequest } from "../../src/lib/agentWireTypes";

const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const dashboard = readFileSync("src/components/dashboard/DashboardA.css", "utf8");
const declarations = (pattern: RegExp) => Array.from(css.matchAll(/([^{}]+)\{([^{}]+)\}/g))
  .filter(match => pattern.test(match[1]!)).map(match => match[2]).join("\n");
const host = document.createElement("div");

it.each(["送信", "途中で追加"])("uses the ordinary composer for %s without changing submission", label => {
  host.innerHTML = renderToStaticMarkup(<TrialReplyComposer draft="" readOnly={false} canSend sending={false}
    label={label} onChange={() => {}} onSend={() => {}} />);
  const form = host.querySelector("form.cmux-composer-shell");
  expect(form?.querySelector(".cmux-composer-field")).toBeInstanceOf(HTMLTextAreaElement);
  const submit = form?.querySelector<HTMLButtonElement>("button.cmux-composer-send");
  expect(submit?.textContent).toBe(label);
  expect(submit?.type).toBe("submit");
  expect(submit?.disabled).toBe(true);
});

it("puts questions and approvals in compact dashboard cards with their original actions", () => {
  const requests: WireRequest[] = [
    { requestId: "1", itemId: "1", type: "question", questions: [
      { id: "a", header: "範囲", question: "どこまで", isSecret: false, isOther: false, options: [] },
    ] },
    { requestId: "2", itemId: "2", type: "commandApproval", command: "pwd", cwd: "/fixture", reason: null,
      networkContext: null, additionalPermissions: null, canAccept: true },
  ];
  host.innerHTML = renderToStaticMarkup(<>{requests.map(request =>
    <TrialRequestCard key={request.requestId} request={request} verified disabled={false} onAnswer={() => {}} />)}</>);
  expect(host.querySelectorAll("section.cmux-dashboard-qcard.is-compact")).toHaveLength(2);
  expect(Array.from(host.querySelectorAll("button"), b => b.textContent)).toEqual(["回答を送る", "回答しない", "今回だけ許可", "拒否"]);
});

it("uses dashboard tokens for search, work rows and the return action", () => {
  expect(declarations(/\.trial-conversation__search input/)).toContain("var(--cmux-chat-radius-button)");
  expect(declarations(/data-trial-role="detail".*summary/)).toContain("overflow-wrap: anywhere");
  expect(dashboard).toContain(".cmux-dashboard-view .trial-dashboard-tabs > button");
});

it("dims all disabled buttons like the dashboard and keeps forced colours and focus visible", () => {
  const disabled = declarations(/button:disabled/);
  expect(disabled.trimStart()).toMatch(/^opacity:\s*0\.5;/);
  const forced = css.slice(css.indexOf("@media (forced-colors: active)"));
  expect(forced).toMatch(/button:disabled\s*\{[^}]*color:\s*GrayText;/);
  expect(forced).toMatch(/button:disabled\s*\{[^}]*opacity:\s*1;/);
  expect(disabled).toContain("color: var(--cmux-text);");
  expect(disabled).toContain("border-style: dashed");
  expect(declarations(/:focus-visible/)).toContain("var(--cmux-accent)");
  expect(css).toContain("@media (forced-colors: active)");
  expect(css).not.toMatch(/forced-color-adjust:\s*none/);
});

it("matches the dashboard's numbered question badges inside the trial card", () => {
  const badge = declarations(/\.trial-request__number\b/);
  const dashboardCss = readFileSync("src/components/dashboard/DashboardView.css", "utf8");
  const reference = dashboardCss.match(/\.cmux-dashboard-qcard-badge\s*\{([^}]+)\}/)?.[1];
  expect(reference).toBeTruthy();
  for (const property of reference!.split(";").map(value => value.trim())) {
    if (property && !property.startsWith("font-size:")) expect(badge).toContain(property + ";");
  }
  // DashboardChatSurface.css uses the chat's metadata size in place of the base badge size.
  expect(badge).toContain("font-size: var(--cmux-chat-meta-size)");
  expect(badge).not.toContain("color: var(--cmux-text-secondary)");
});
