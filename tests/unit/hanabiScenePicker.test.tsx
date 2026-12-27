// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeBackgroundPanel } from "../../src/components/theme/ThemeBackgroundPanel";
import { HANABI_SCENES, ILLUSTRATIONS } from "../../src/lib/hanabiScenes";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { useThemeStore } from "../../src/stores/themeStore";

vi.mock("@tauri-apps/plugin-dialog",()=>({open:vi.fn()}));
vi.mock("../../src/lib/wallpaperCache",()=>({
  useWallpaperCache:()=>({paths:{},errors:{},progress:{},totalBytes:0,status:"ready"}),
  refreshWallpaperCache:vi.fn(), clearWallpaperCache:vi.fn(),downloadWallpaper:vi.fn(),
  formatCacheSize:()=>"0 MB",wallpaperCardState:()=>"notDownloaded",
}));
let root:Root,host:HTMLDivElement;
function Harness(){ const background=useThemeStore(s=>s.themeTweaks.background); const set=useThemeStore(s=>s.setThemeBackground);
  return <ThemeBackgroundPanel background={background} setThemeBackground={set}/>; }
beforeEach(()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue(null);
  useThemeStore.getState().hydrateSettings({themeId:"hanabi",themeTweaks:{background:{...DEFAULT_THEME_BACKGROUND,mode:"scene",sceneId:"winter-night"}}});
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
  act(()=>root.render(<Harness/>));
  act(()=>[...host.querySelectorAll("button")].find(node=>node.textContent?.startsWith("選ぶ"))!.click());
});
afterEach(()=>{act(()=>root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();});
describe("thumbnail choices in the actual background panel",()=>{
  it("shows the original eight and all registered static illustration cards and writes each selection to the store",()=>{
    const cards=[...host.querySelectorAll<HTMLButtonElement>('[data-scene-id]')];
    expect(cards).toHaveLength(8 + ILLUSTRATIONS.length);
    expect(cards.map(card=>card.dataset.sceneId)).toEqual([
      "winter-night","summer-seaside","sakura-night","harbor-night","onsen-autumn",
      "harbor-dawn","lantern-river","firefly-marsh",
      ...ILLUSTRATIONS.map(item => item.id),
    ]);
    expect(cards.map(card=>card.textContent)).toEqual(HANABI_SCENES.map(scene=>scene.label));
    expect(cards.every(card=>card.querySelector('canvas[data-scene-thumbnail]'))).toBe(true);
    for(const [index,card] of cards.entries()){
      act(()=>card.click());
      expect(useThemeStore.getState().themeTweaks.background).toMatchObject({mode:"scene",sceneId:HANABI_SCENES[index].id});
      expect(card.getAttribute("aria-pressed")).toBe("true");
      expect(cards.filter(c=>c.getAttribute("aria-pressed")==="true")).toEqual([card]);
      expect(cards.filter(c=>c.tabIndex===0)).toHaveLength(1);
    }
  });
  it("selects by arrows and Home/End without changing opacity or fireworks",()=>{
    act(()=>useThemeStore.getState().setThemeBackground({terminalOpacity:0.25,panelOpacity:0.55,completionFireworks:false}));
    expect(host.querySelector('[role=radio],[role=radiogroup],input[type=radio]')).toBeNull();
    const group=host.querySelector<HTMLElement>('[role=group][aria-label="動く景色"]')!;
    const cards=[...group.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
    act(()=>{cards[0].focus();cards[0].dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}));});
    expect(document.activeElement).toBe(cards[1]);
    expect(useThemeStore.getState().themeTweaks.background.sceneId).toBe("summer-seaside");
    act(()=>cards[1].dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true})));
    expect(document.activeElement).toBe(cards[cards.length - 1]);
    expect(useThemeStore.getState().themeTweaks.background.sceneId).toBe(HANABI_SCENES.at(-1)!.id);
    for (let i = cards.length - 1; i > 7; i--) {
      act(()=>cards[i].dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true})));
      expect(document.activeElement).toBe(cards[i - 1]);
      expect(useThemeStore.getState().themeTweaks.background.sceneId).toBe(HANABI_SCENES[i - 1].id);
    }
    expect(document.activeElement).toBe(cards[7]);
    expect(useThemeStore.getState().themeTweaks.background.sceneId).toBe("firefly-marsh");
    for (const index of [7,6,5]) act(()=>cards[index].dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true})));
    expect(document.activeElement).toBe(cards[4]);
    expect(useThemeStore.getState().themeTweaks.background.sceneId).toBe("onsen-autumn");
    act(()=>cards[4].dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true})));
    expect(document.activeElement).toBe(cards[0]);
    expect(useThemeStore.getState().themeTweaks.background).toMatchObject({terminalOpacity:0.25,panelOpacity:0.55,completionFireworks:false});
  });
  it("picks how strongly the scene is covered and removes the long legend",()=>{
    const group=host.querySelector<HTMLElement>('[aria-label="文字の後ろの濃さ"]')!;
    const click=(label:string)=>{
      const choice=[...group.querySelectorAll("button")].find(node=>node.textContent===label)!;
      act(()=>choice.click());
      expect(choice.getAttribute("aria-pressed")).toBe("true");
    };
    click("透かす");expect(useThemeStore.getState().themeTweaks.background).toMatchObject({solidSurfaces:false,panelOpacity:0.25,terminalOpacity:0.15});
    click("絵を隠す");expect(useThemeStore.getState().themeTweaks.background.solidSurfaces).toBe(true);
    // Preserve the visible 07 standard for Hanabi, including its contrast floors.
    click("標準");
    const standard = useThemeStore.getState().themeTweaks.background;
    expect(standard).toMatchObject({ solidSurfaces: false, surfacePolicy: "direct-v2", panelOpacity: 0.9, terminalOpacity: 0.95 });
    click("標準");
    expect(useThemeStore.getState().themeTweaks.background).toEqual(standard);
    expect(host.textContent).not.toContain("塗りつぶし: 壁紙を隠す");
  });
});
