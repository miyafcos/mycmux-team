// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { TrialAgent } from "../../src/lib/agentWireProduct";
import type { WireRequest } from "../../src/lib/agentWireTypes";
import { respondToTrialRequest } from "../../src/stores/trialConversationStore";
import { acpStatus, cleanup, mountConversation, notice, projectionOf, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const identity = { requestId: "approval-1", itemId: "work-1" };
const command = { ...identity, type: "commandApproval", command: "pwd", cwd: "/fixture", reason: null,
  networkContext: null, additionalPermissions: null, canAccept: true } as const;
const file = { ...identity, type: "fileApproval" as const, reason: null, grantRoot: null, canAccept: true,
  changes: [{ path: "a.txt", kind: { type: "update", movePath: "b.txt" }, diff: "new contents" }] };

async function mount(request: WireRequest, version: string | null, agent: TrialAgent = "codex") {
  const tab = projectionOf(agent);
  return mountConversation(tab, id => acpStatus(id, {
    activity: "awaitingAnswer", pending: [request], verifiedVersion: version === null, versionUnverified: version,
  }));
}

const choicesHeading = "Codex が出した選択肢（ここで選べるのは「今回だけ許可」と「拒否」だけです）";
const panel = (screen: Mounted) => screen.element.querySelector<HTMLElement>(".trial-conversation__request")!;
const button = (screen: Mounted, label = "今回だけ許可") =>
  Array.from(panel(screen).querySelectorAll("button")).find(item => item.textContent === label)!;
const sent = (screen: Mounted) => screen.calls().filter(([name]) => name === "agent_wire_answer").map(([, args]) => args.request.answer);
const open = (screen: Mounted) => act(async () => {
  const details = panel(screen).querySelector("details")!;
  details.open = true;
  details.dispatchEvent(new Event("toggle"));
});

for (const version of ["0.177.4", "unknown", null]) {
  for (const request of [command, file]) {
    it("checks the full " + request.type + " and only sends accept on " + (version ?? "the verified Codex version"), async () => {
      const screen = await mount(request, version);
      expect(button(screen).disabled).toBe(true);
      expect(panel(screen).querySelector("summary")?.textContent).toBe("内容を確認（開くと許可できます）");
      await open(screen);
      const card = panel(screen);
      expect(card.querySelector("summary")?.textContent).toBe("内容を確認");
      if (version === null) expect(card.textContent).not.toContain("版");
      else {
        expect(card.textContent).toContain(version === "unknown" ? "この Codex の版は、mycmux で動きを確かめていません。" : "この Codex の版 (0.177.4) は、mycmux で動きを確かめていません。");
        expect(card.textContent).toContain("内容を確かめてから許可してください");
      }
      if (request.type === "fileApproval") expect(card.querySelector("pre")?.textContent).toContain("移動先 b.txt");
      expect(button(screen).disabled).toBe(false);
      await act(async () => button(screen).click());
      expect(sent(screen)).toEqual([{ decision: "accept" }]);
    });
  }
}

it("names this computer in the disclosure for a local Codex command", async () => {
  const local = { ...command, approvalDetails: { environmentId: "local" as const } };
  const screen = await mount(local, "0.177.4");
  await open(screen);
  expect(panel(screen).querySelector("pre")?.textContent?.split("\n")).toContain("実行する場所: この PC");
  await act(async () => button(screen).click());
  expect(sent(screen)).toEqual([{ decision: "accept" }]);
});

it("displays the parsed command and the unused policy proposals without sending them", async () => {
  const request = { ...command, approvalDetails: {
    commandActions: [{ type: "search", command: "pwd", query: "sample-query", path: "/scope" }],
    proposedExecpolicyAmendment: ["example-rule"],
    proposedNetworkPolicyAmendments: [{ host: "future.example.test", action: "allow" }],
    availableDecisions: ["accept", "decline", "acceptForSession",
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["another-rule"] } },
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "alternative.example.test", action: "deny" } } }],
  } };
  const screen = await mount(request, "0.177.4");
  await open(screen);
  const details = panel(screen).querySelector("pre")?.textContent;
  for (const part of ["example-rule", "sample-query", "/scope", "future.example.test", "another-rule", "acceptForSession", "alternative.example.test", "deny"]) {
    expect(details).toContain(part);
  }
  for (const heading of ["次から確認しないコマンドの案（ここでは使いません）", "次からの接続の許可と拒否の案（ここでは使いません）", choicesHeading]) {
    expect(details).toContain(heading);
  }
  await act(async () => button(screen).click());
  expect(sent(screen)).toEqual([{ decision: "accept" }]);
});

it("tells which choices are possible for a proposal supplied only as an available decision", async () => {
  const request = { ...command, approvalDetails: { availableDecisions: ["accept",
    { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["example-rule"] } }] } };
  const screen = await mount(request, null);
  await open(screen);
  expect(panel(screen).querySelector("pre")?.textContent).toContain(choicesHeading);
});

it("a session-wide choice is shown but only this command can be accepted", async () => {
  const screen = await mount({ ...command, approvalDetails: { availableDecisions: ["accept", "acceptForSession"] } }, null);
  await open(screen);
  expect(panel(screen).querySelector("pre")?.textContent).toContain(choicesHeading);
  await act(async () => button(screen).click());
  expect(sent(screen)).toEqual([{ decision: "accept" }]);
});

it.each([null, "fetch data"])("shows the network method and host even with a command (%s)", async value => {
  const screen = await mount({ ...command, command: value, networkContext: { protocol: "https", host: "sample.example.test" } }, "unknown");
  await open(screen);
  expect(panel(screen).querySelector(".trial-request__kind")?.textContent).toContain("ネットワークへの接続");
  expect(panel(screen).querySelector(".trial-request__target")?.textContent).toContain("https sample.example.test");
  expect(panel(screen).querySelector("pre")?.textContent).toContain("接続先 https sample.example.test");
  if (value) expect(panel(screen).querySelector("pre")?.textContent).toContain(value);
  expect(button(screen).disabled).toBe(false);
});

it.each([
  [command, "内容をすべて確認できない"],
  [{ ...command, additionalPermissions: { fileSystem: {} } }, "追加の権限"],
  [{ ...file, grantRoot: "/fixture" }, "書き込み"],
  [{ ...file, changes: [] }, "変更内容"],
] as const)("keeps an unreadable or extended request blocked and still sends decline for %s", async (request, reason) => {
  const blocked = { ...request, canAccept: false } as WireRequest;
  const screen = await mount(blocked, "0.177.4");
  expect(panel(screen).querySelector("summary")?.textContent).toBe("内容を確認");
  await open(screen);
  expect(panel(screen).textContent).toContain(reason);
  expect(panel(screen).textContent).not.toContain("操作の内容か Codex の版");
  expect(button(screen).disabled).toBe(true);
  await act(async () => { await respondToTrialRequest("sample-tab", blocked, { decision: "accept" }); });
  expect(sent(screen)).toEqual([]);
  expect(button(screen, "拒否").disabled).toBe(false);
  await act(async () => button(screen, "拒否").click());
  expect(sent(screen)).toEqual([{ decision: "decline" }]);
});

it.each(["gemini", "grok", "claude"] as const)("accepts on an unchecked %s version what was read whole", async agent => {
  const screen = await mount(command, "future", agent);
  expect(button(screen).disabled).toBe(true);
  await open(screen);
  expect(panel(screen).textContent).toContain("の版 (future) は、mycmux で動きを確かめていません。");
  expect(panel(screen).textContent).not.toContain("Codex");
  await act(async () => button(screen).click());
  expect(sent(screen)).toEqual([{ decision: "accept" }]);
});

it.each(["gemini", "grok", "claude"] as const)("keeps what was not read whole on %s blocked in the view and before sending", async agent => {
  const blocked = { ...command, canAccept: false, reason: "確認できない項目があるため、許可できません。" };
  const screen = await mount(blocked, "future", agent);
  await open(screen);
  expect(button(screen).disabled).toBe(true);
  expect(panel(screen).textContent).toContain("確認できない項目があるため、許可できません。");
  await act(async () => { await respondToTrialRequest("sample-tab", blocked, { decision: "accept" }); });
  expect(sent(screen)).toEqual([]);
  await act(async () => button(screen, "拒否").click());
  expect(sent(screen)).toEqual([{ decision: "decline" }]);
});

it("does not accept extra permissions even when the approval flag says yes", async () => {
  const elevated = { ...command, additionalPermissions: { fileSystem: { write: ["/extra"] } } };
  const screen = await mount(elevated, null);
  await open(screen);
  expect(button(screen).disabled).toBe(true);
  expect(panel(screen).textContent).toContain("追加の権限");
  await act(async () => { await respondToTrialRequest("sample-tab", elevated, { decision: "accept" }); });
  expect(sent(screen)).toEqual([]);
  await act(async () => button(screen, "拒否").click());
  expect(sent(screen)).toEqual([{ decision: "decline" }]);
});

it("shows the patch notification time before accepting an edit", async () => {
  const request = { ...file, patchEmittedAtMs: "1797936120123" };
  const screen = await mount(request, "0.177.4");
  await open(screen);
  expect(panel(screen).querySelector("pre")?.textContent).toContain("Codex が変更を知らせた時刻（ミリ秒） 1797936120123");
  expect(button(screen).disabled).toBe(false);
});

it("rejects a stale click after the displayed change was revised", async () => {
  const screen = await mount(file, null);
  await open(screen);
  const previous = button(screen);
  expect(previous.disabled).toBe(false);
  await screen.send(notice("sample-tab", 11, { kind: "requestResolved", requestId: file.requestId, source: null }));
  const next = { ...file, requestId: "revised", changes: [{ path: "new.txt", kind: { type: "delete" }, diff: "new diff" }] };
  await screen.send(notice("sample-tab", 12, { kind: "approval", request: next }));
  expect(button(screen).disabled).toBe(true);
  expect(panel(screen).textContent).toContain("new diff");
  await act(async () => {
    previous.click();
    await respondToTrialRequest("sample-tab", file, { decision: "accept" });
  });
  expect(sent(screen)).toEqual([]);
});

it("sends a question answer even on an unverified Codex version", async () => {
  const question: WireRequest = { ...identity, type: "question", questions: [
    { id: "one", header: "確認", question: "どちらですか", isOther: false, isSecret: false, options: [{ label: "A", description: "" }] },
  ] };
  const screen = await mount(question, "0.177.4");
  await act(async () => panel(screen).querySelector<HTMLInputElement>("input[type=radio]")!.click());
  await act(async () => button(screen, "回答を送る").click());
  expect(sent(screen)).toEqual([{ decision: "respond", answers: { one: ["A"] } }]);
});

it("makes invisible controls and directional changes readable without changing the command or answer", async () => {
  const hidden = [
    ...Array.from({ length: 32 }, (_, i) => i).filter(i => ![9, 10, 13].includes(i)),
    ...Array.from({ length: 33 }, (_, i) => i + 0x7f),
    0x061c, 0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060,
    0x2066, 0x2067, 0x2068, 0x2069, 0xfeff, ...Array.from({ length: 128 }, (_, i) => 0xe0000 + i),
  ];
  const controls = String.fromCodePoint(...hidden);
  const visible = hidden.map(code => "\\u{" + code.toString(16).toUpperCase().padStart(4, "0") + "}").join("");
  const text = "\uFEFFrun" + controls + "\rnext\r\nlast\t\u{1F469}\u200D\u{1F4BB}\u200C";
  const request = { ...command, command: text, cwd: "/work\u200Bdir", reason: "why\u2066now",
    approvalDetails: { commandActions: [{ type: "unknown", command: "extra\u200Fdata" }] } };
  const screen = await mount(request, "0.177.4");
  const card = panel(screen);
  expect(card.querySelector(".trial-request__target")?.textContent).toBe("\\u{FEFF}run" + visible + "\\u{000D}next");
  expect(card.querySelector(".trial-request__reason")?.textContent).toBe("why\\u{2066}now");
  await open(screen);
  const details = card.querySelector("pre")?.textContent;
  expect(details).toContain("\\u{FEFF}run" + visible + "\\u{000D}next\r\nlast\t\u{1F469}\u200D\u{1F4BB}\u200C");
  expect(details).toContain("作業フォルダ /work\\u{200B}dir");
  expect(details).toContain("extra\\u{200F}data");
  expect(details).toContain("why\\u{2066}now");
  expect(request.command).toBe(text);
  await act(async () => button(screen).click());
  expect(sent(screen)).toEqual([{ decision: "accept" }]);
});

it("reveals hidden characters in the file heading, destination and diff and distinguishes literal escapes", async () => {
  const changes = [{ path: "file\u202Etxt", kind: { type: "update", movePath: "to\u061Chere" },
    diff: "+hidden\u202E\n+literal\\u{202E}" }];
  const screen = await mount({ ...file, changes }, null);
  const card = panel(screen);
  expect(card.querySelector(".trial-request__target")?.textContent).toBe("file\\u{202E}txt");
  await open(screen);
  const details = card.querySelector("pre")?.textContent;
  expect(details).toContain("移動 file\\u{202E}txt");
  expect(details).toContain("移動先 to\\u{061C}here");
  expect(details).toContain("+hidden\\u{202E}\n+literal\\u{005C}u{202E}");
  expect(button(screen).disabled).toBe(false);
});

it("reveals hidden characters in the connection heading and details", async () => {
  const networkContext = { protocol: "https", host: "host\u2069.example.test" };
  const screen = await mount({ ...command, command: null, networkContext }, "0.177.4");
  const card = panel(screen);
  expect(card.querySelector(".trial-request__target")?.textContent).toBe("https host\\u{2069}.example.test");
  await open(screen);
  expect(card.querySelector("pre")?.textContent).toContain("接続先 https host\\u{2069}.example.test");
  expect(card.textContent).not.toContain("\u2069");
  expect(button(screen).disabled).toBe(false);
});

it("names both the network target and the first line of the command before the disclosure opens", async () => {
  const networkContext = { protocol: "https", host: "host.example.test" };
  const screen = await mount({ ...command, command: "fetch\u202E now\r\nsecond line", networkContext }, "0.177.4");
  const card = panel(screen);
  const heading = card.querySelector(".trial-request__target")?.textContent;
  expect(heading).toContain("https host.example.test");
  expect(heading).toContain("fetch\\u{202E} now");
  expect(heading).not.toContain("second line");
  expect(button(screen).disabled).toBe(true);
  await open(screen);
  expect(card.querySelector("pre")?.textContent).toContain("fetch\\u{202E} now\r\nsecond line");
  expect(button(screen).disabled).toBe(false);
});

it.each([null, ""])("states that the Codex request gives no working directory (%s)", async cwd => {
  const screen = await mount({ ...command, cwd }, null);
  await open(screen);
  expect(panel(screen).querySelector("pre")?.textContent?.split("\n")).toContain("作業フォルダは分かりません");
  expect(button(screen).disabled).toBe(false);
});
