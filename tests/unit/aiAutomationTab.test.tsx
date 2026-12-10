import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SettingsDialog from "../../src/components/settings/SettingsDialog";
import { aiSettingsStrings } from "../../src/components/settings/settingsStrings";

function renderSettingsTab(initialTab: "ai" | "automation" | "tabsAndInput") {
  return renderToStaticMarkup(
    <SettingsDialog
      initialTab={initialTab}
      onClose={() => {}}
      onOpenOnlinePanel={() => {}}
    />,
  );
}

describe("AI と自動化の設定", () => {
  it("renders the AI-only feature list with provider-bound model selects and moves AI-free naming to TabsAndInput", () => {
    const html = renderSettingsTab("ai");
    const tabsAndInputHtml = renderSettingsTab("tabsAndInput");

    for (const text of [
      "AI機能を有効にする",
      "オフにするとAIを使う機能が止まります。AIを使わないタブの自動命名は利用できます。",
      "使用する AI",
      "モデル",
      "カスタム…",
      "選択したAIを使う機能",
      "返信案の準備",
      "報告インボックスの要約",
      "タブ整理のAI判定",
      "AIログのセッション要約",
      "AIログの一括要約",
      "タブ再配置",
      "タブ再配置 — Jev",
      "OpenRouter APIキー",
      "Jev設定を保存",
      "セッションIDと、発言、返答、エラー、ファイルのパス、再実行したコマンド、使用量などの抜粋（最大12,000文字）を送ります。トークンを多く消費します。",
      "「タブと入力」を開く",
    ]) {
      expect(html).toContain(text);
    }

    expect(html).toContain("自動");
    expect(html).toMatch(/<span>返信案の準備<\/span><span[^>]*>自動（押すと表示）<\/span>/);
    expect(html).toContain("ボタンで実行");
    expect(html.match(/<select/g)).toHaveLength(2);
    expect(html).not.toContain('aria-label="Jevの接続先"');
    expect(html).not.toContain("名前の自動設定（AIを使わない）");
    expect(html).not.toContain("ペイン再配置（準備中）");
    expect(html).not.toContain("委譲の見守り");

    // S1R-010・017: 固定5機能それぞれが li 内で名前と開示文を1度ずつ同居させ、タブ再配置はAIオフ時の手元再配置とオン時の役割判定を区別する
    const expectedFixedItems = [
      aiSettingsStrings.features.reportInboxSummary,
      aiSettingsStrings.features.tabSweep,
      aiSettingsStrings.features.ailogSession,
      aiSettingsStrings.features.ailogBatch,
      aiSettingsStrings.features.tabRelayout,
    ];
    const listMatch = html.match(/<ul[^>]*>([\s\S]*?)<\/ul>/);
    expect(listMatch).not.toBeNull();
    const listItems = [...listMatch![1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
    expect(listItems).toHaveLength(5);
    expectedFixedItems.forEach((feature, index) => {
      expect(listItems[index]).toContain(feature.label);
      expect(listItems[index]).toContain(feature.disclosure);
    });
    expect(listItems[4]).toContain("オフでも");
    expect(listItems[4]).toContain("属性でまとめる");
    expect(listItems[4]).toContain("ラベル");
    expect(listItems[4]).toContain("使用する AI");
    expect(listItems[4]).toContain("役割で見渡す");
    expect(listItems[4]).toContain("「役割で見渡す」と「属性でまとめる」の両方で");
    expect(listItems[4]).toContain("Jev");
    expect(aiSettingsStrings.fixedFeaturesHint).not.toContain("オンのとき各画面から利用できます");

    for (const namingText of [
      "名前の自動設定（AIを使わない）",
      "タブの自動命名",
      "ワークスペース名を中身から自動で付ける",
      "Claude Code の会話の題名、直近の依頼、起動時の名前の順に短い表示名を付けます。手で付けた名前は保持します。 (AI は使いません)",
      "すべてのタブの作業から名前をまとめます。既存の名前と手で付けた名前は、自動では変更しません。 (AI は使いません)",
    ]) {
      expect(tabsAndInputHtml).toContain(namingText);
    }
    expect(tabsAndInputHtml.match(/AI は使いません/g)).toHaveLength(2);
  });

  it("shows when a tab needs attention and how often it is checked", () => {
    const html = renderSettingsTab("automation");

    expect(html).toContain("指示書で作業を任せたタブでは、開始から5分たつと、判断を求める質問があるか、作業の完了を確かめる自動チェックに通らなかったかを確認します。それ以外の端末タブでは、5分以上動きがないときに、送っていない入力が残っているかを確認します。同じ状態を2回続けて確認すると、一度だけ知らせます。");
    for (const [minutes, stall] of [[30, 90], [10, 45], [5, 20]]) {
      expect(html).toContain(`${minutes}分ごとに確認（作業記録が止まったとみる目安は${stall}分）`);
    }
    expect(html).not.toContain("見守りの停滞");
    expect(html).not.toContain("完了未確認");
  });

  it("renders the separated automation tab with autonomy placed after delegation watch", () => {
    const html = renderSettingsTab("automation");

    expect(html).toContain("自動化");
    expect(html).toContain("委譲の見守り");
    expect(html).toContain("見守りを有効にする");
    expect(html).toContain("見守りの通知");
    expect(html).toContain("自律モード");
    expect(html).toContain("休眠セッションの整理");
    expect(html).toContain("全タブ数（通常・個）");
    expect(html).not.toContain("席数");
    expect(html.indexOf("見守りの通知")).toBeLessThan(html.indexOf("自律モード"));
    expect(html).not.toContain("選択したAIを使う機能");
  });
});
