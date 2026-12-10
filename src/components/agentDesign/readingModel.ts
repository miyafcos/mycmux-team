import type { AgentDesignCatalog, DesignItem, DesignService } from "../../lib/agentDesignApi";
export type ReadingStep = AgentDesignCatalog["readingFlows"][number]["steps"][number];
export const stepIds = ["settings", "instructions", "memory", "listing", "startup", "request", "tools", "conditional", "skillBody", "references", "response", "end"];
export const stepLayers = [2, 3, 4, 5, 6, 6, 6, 3, 5, 7, 6, 6];
export const stageEvents: Record<string, string[]> = { startup: ["SessionStart"], request: ["UserPromptSubmit", "UserPrompt"], tools: ["PreToolUse", "PostToolUse", "PreToolCall", "PostToolCall"], response: ["Stop", "AfterAgent", "Response"], end: ["SessionEnd"] };
export const phaseNames = ["起動", "会話の始め", "依頼", "道具を使う", "返事", "会話の終わり"];
export const phaseSteps = [[0], [1, 2, 3, 4], [5, 7], [6, 8, 9], [10], [11]];
export const stepDescriptions = ["使うモデルと、許可する操作を設定から読み込みます。これらの設定は会話の本文には入りません。", "共通の指示と作業フォルダの指示を読みます。条件つきの指示は、条件が合ったときに読みます。", "まず記憶の索引を読み、詳しい内容は必要なときに開きます。", "会話の始めにスキルの一覧が渡されます。一覧を見るだけでは、どの本文が読まれたかは分かりません。", "会話の始めに動くよう設定された処理です。登録件数と、記録に残った出力の量を確認できます。", "依頼を送ったときに動くよう設定された処理です。実際に動いたかは、この設定からは分かりません。", "AI が道具を使う前後に、PC が実行する処理です。", "作業場所やファイルが条件に合うと、その指示が加わります。", "必要になったスキルの本文を開きます。本文の字数は会話の始めに渡す一覧には含めません。", "参照資料や詳しい記憶は、必要なときに開きます。", "AI が返事を終えるときに動くよう設定された処理です。回答の内容や処理の成否は、この設定からは分かりません。", "会話を終えるときに動く処理です。時刻を指定した処理は、会話の外で動きます。"];
export function stepItems(catalog: AgentDesignCatalog, service: DesignService, index: number): DesignItem[] {
  const kinds = [["settings", "settingsLocal", "permissionRules"], ["instruction", "override", "rule"], ["memoryIndex"], ["skillListing"], ["hooks", "script"], ["hooks", "script"], ["hooks", "script"], ["rule", "instruction"], ["skill", "command"], ["reference", "memoryDirectory"], ["hooks", "script"], ["hooks", "script"]][index];
  const events = stageEvents[stepIds[index]];
  const scripts = events ? service.hooks.filter(hook => events.includes(hook.event)).map(hook => hook.script) : [];
  return catalog.items.filter(item => item.service === service.id && kinds.includes(item.kind)
    && (index !== 1 || (item.active && item.readTiming === "always"))
    && (index !== 7 || item.readTiming === "conditional")
    && (!events || item.kind === "hooks" || scripts.some(script => item.displayName === script || item.path?.replace(/\\/g, "/").endsWith("/" + script))));
}
export function readingSteps(catalog: AgentDesignCatalog, service: DesignService): ReadingStep[] {
  if (service.id === "hermes") return catalog.readingFlows.find(flow => flow.service === "hermes")?.steps ?? [];
  const declared = catalog.readingFlows.find(flow => flow.service === service.id)?.steps;
  const quantities = [null, service.context.instructions, service.context.memory, service.context.listing, service.context.startup];
  return stepIds.map((id, index) => {
    const saved = declared?.find(step => step.id === id);
    return { id, stage: [0, 1, 1, 1, 1, 2, 3, 4, 4, 4, 5, 6][index], timing: index === 0 || index > 9 ? "outside" : index < 5 ? "always" : index === 7 ? "conditional" : index === 8 || index === 9 ? "onDemand" : "event",
      chars: saved?.chars ?? quantities[index] ?? null, evidence: saved?.evidence ?? (index === 3 ? service.session.listing.evidence ?? (quantities[index] != null ? "measured" : "declaration") : "declaration"),
      itemIds: stepItems(catalog, service, index).map(item => item.id),
      hookScripts: saved?.hookScripts ?? service.hooks.filter(hook => stageEvents[id]?.includes(hook.event)).map(hook => hook.script) };
  });
}
