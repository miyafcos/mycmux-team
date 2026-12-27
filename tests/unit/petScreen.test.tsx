// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PetTab } from "../../src/components/settings/tabs/PetTab";
import {
  fetchPetGallery, installPetFromGallery, listPets, listQuarantinedPets, quarantinePet, restorePet,
} from "../../src/lib/ipc";
import type { ListedPet } from "../../src/lib/pets";
import { emit } from "@tauri-apps/api/event";
import { usePetSettingsStore } from "../../src/stores/petSettingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => {}) }));
vi.mock("../../src/lib/ipc", () => ({
  listPets: vi.fn(),
  listQuarantinedPets: vi.fn(),
  quarantinePet: vi.fn(),
  restorePet: vi.fn(),
  fetchPetGallery: vi.fn(),
  installPetFromGallery: vi.fn(),
}));

const listed = (name: string): ListedPet => ({
  id: `external:${name}`, name, source: "external", valid: true,
  atlas_b64: "dGVzdA==", atlas_width: 1536, atlas_height: 1872, rows: 9, folder: name,
});
const broken: ListedPet = {
  ...listed("robot-dog"), valid: false, atlas_b64: null, atlas_width: 1000, rows: null,
  warning: "Atlas width must be 1536px, got 1000px",
};

let host: HTMLDivElement;
let root: Root;
const pet = usePetSettingsStore.getState;

const all = <T extends Element = HTMLButtonElement>(selector: string) => [...host.querySelectorAll<T>(selector)];
const fixed = () => host.querySelector<HTMLElement>('[role="group"][aria-label="いつも同じ"].cmux-pick-grid')!;
const candidates = () => card("候補").querySelector<HTMLElement>(".cmux-pick-grid")!;
const gallery = () => row("ギャラリーから足す").querySelector("button")!;
const results = () => all<HTMLElement>(".cmux-pet-card");
const row = (name: string) => all<HTMLElement>(".cmux-set-row")
  .find((element) => element.querySelector(".cmux-set-name")?.textContent === name)!;
const card = (heading: string) => all<HTMLElement>(".cmux-set-card")
  .find((element) => element.querySelector(".cmux-set-heading")?.textContent === heading)!;
function button(text: string, within: ParentNode = host) {
  const found = [...within.querySelectorAll("button")]
    .find((element) => element.textContent === text || element.getAttribute("aria-label") === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); };
const show = () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="キャラを出す"]')!;
const picks = (within: ParentNode) => [...within.querySelectorAll<HTMLButtonElement>(".cmux-pick")];
const pressed = (within: ParentNode) => picks(within)
  .filter((element) => element.getAttribute("aria-pressed") === "true").map((element) => element.textContent);

async function mount(mode: "ws" | "none" = "ws") {
  pet().setPetDisplayMode(mode);
  await act(async () => { root.render(<PetTab />); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  useWorkspaceListStore.setState(useWorkspaceListStore.getInitialState(), true);
  usePetSettingsStore.setState(usePetSettingsStore.getInitialState(), true);
  vi.mocked(installPetFromGallery).mockResolvedValue(listed("shiba"));
  vi.mocked(quarantinePet).mockResolvedValue("Neko");
  vi.mocked(restorePet).mockResolvedValue(undefined);
  vi.mocked(listPets).mockResolvedValue([listed("Neko"), broken]);
  vi.mocked(listQuarantinedPets).mockResolvedValue([{ folder: "old-cat", name: "old-cat", valid: true, rows: 9, warning: null }]);
  vi.mocked(fetchPetGallery).mockResolvedValue({
    total: 50,
    pets: [
      { id: "shiba", displayName: "しばいぬ", description: "", tags: ["dog"], likeCount: 3, downloadCount: 1, previewUrl: "", posterUrl: "", atlasSize: "1536x1872", statesDetected: 9 },
      { id: "Neko", displayName: "ねこ", description: "", tags: [], likeCount: 0, downloadCount: 0, previewUrl: "", posterUrl: "", atlasSize: "", statesDetected: 9 },
    ],
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  useWorkspaceListStore.setState(useWorkspaceListStore.getInitialState(), true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the pet screen keeps every operation it had", () => {
  it("has no radio buttons, check boxes or selects", async () => {
    await mount();
    expect(all('input[type="radio"], input[type="checkbox"], select')).toHaveLength(0);
    expect(all(".cmux-set-heading").map((element) => element.textContent))
      .toEqual(["候補", "ワークスペースごとのキャラ", "使えないキャラ"]);
  });

  it("show switch turns the pets on and off", async () => {
    await mount("none");
    await click(show());
    expect(pet().petDisplayMode).toBe("ws");
    await click(show());
    expect(pet().petDisplayMode).toBe("none");
  });

  it("new workspace: three ways, and the fixed pet is chosen from the candidates", async () => {
    await mount();
    const way = () => row("新しいワークスペースのキャラ");
    expect(way().textContent).toContain("下の候補から決まる");
    await click(button("いつも同じ", way()));
    expect(pet().petNewWorkspaceMode).toBe("fixed");
    // Nothing saved yet: the first candidate is the one that will be used.
    expect(pressed(fixed())).toEqual([pet().pets[0].name]);
    await click(button("Neko", fixed()));
    expect(pet().petFixedId).toBe("external:Neko");
    await click(button("重なってもよい", way()));
    expect(pet().petNewWorkspaceMode).toBe("random-repeat");
    expect(fixed()).toBeNull();
  });

  it("moves the fixed choice and its saved ID with the arrow keys", async () => {
    await mount();
    await click(button("いつも同じ"));
    for (const [key, from, to, id] of [
      ["ArrowRight", "Clawd", "Neko", "external:Neko"],
      ["ArrowUp", "Neko", "Clawd", "clawd"],
    ]) {
      const choice = button(from, fixed());
      choice.focus();
      await act(async () => {
        choice.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(button(to, fixed()));
      expect(pressed(fixed())).toEqual([to]);
      expect(pet().petFixedId).toBe(id);
    }
  });

  it("shows the actual fallback assignment when a fixed pet is removed and keeps the saved ID", async () => {
    vi.mocked(listPets).mockResolvedValue([listed("Zebra"), listed("Ant"), listed("Neko")]);
    await mount();
    await click(button("Clawd", candidates()));
    await click(button("いつも同じ"));
    await click(button("Neko", fixed()));
    vi.mocked(listPets).mockResolvedValue([listed("Zebra"), listed("Ant")]);
    vi.mocked(listQuarantinedPets).mockResolvedValue([{ folder: "Neko", name: "Neko", valid: true, rows: 9 }]);
    await click(button("Nekoを外す"));
    await click(button("外す", card("候補")));
    expect(pet().petFixedId).toBe("external:Neko");
    expect(pressed(fixed())).toEqual(["Ant"]);
    await act(async () => {
      const created = useWorkspaceListStore.getState().createWorkspace("ひかりスタ", "1x1", [], [], { activate: false });
      expect(created.pet).toBe("external:Ant");
    });
    expect(picks(candidates()).map((item) => item.textContent)).toEqual(["Clawd", "Zebra", "Ant"]);
    expect(button("戻す", row("Neko"))).toBeTruthy();
  });

  it("candidates: put in and take out, never the last one", async () => {
    await mount();
    await click(button("Neko", candidates()));
    expect(pet().petDisabled).toEqual(["external:Neko"]);
    await click(button(pet().pets[0].name, candidates()));
    expect(pet().petDisabled).toEqual(["external:Neko"]);
    await click(button("Neko", candidates()));
    expect(pet().petDisabled).toEqual([]);
  });

  it("removes an added pet only after asking, and leaves the bundled one without the button", async () => {
    await mount();
    expect(all(".cmux-pet-remove")).toHaveLength(1);
    await click(button("Nekoを外す"));
    expect(quarantinePet).not.toHaveBeenCalled();
    expect(host.textContent).toContain("ファイルは削除せず ~/.codex/pets/_disabled/ へ移します。");
    await click(button("やめる"));
    expect(host.textContent).not.toContain("ファイルは削除せず");
    await click(button("Nekoを外す"));
    await click(button("外す", card("候補").querySelector(".cmux-set-message")!));
    expect(quarantinePet).toHaveBeenCalledWith("Neko");
  });

  it("reads the folder again", async () => {
    await mount();
    vi.mocked(listPets).mockClear();
    vi.mocked(listPets).mockResolvedValue([listed("Kuma")]);
    expect(row("フォルダから足す").textContent).toContain("ホームフォルダの .codex/pets に置いた物");
    await click(button("読み直す", row("フォルダから足す")));
    expect(pressed(candidates())).toEqual(["Clawd", "Kuma"]);
    expect(listPets).toHaveBeenCalledOnce();
  });

  it("gallery: fetched only when opened; search, add and turn pages", async () => {
    await mount();
    expect(fetchPetGallery).not.toHaveBeenCalled();
    await click(row("ギャラリーから足す").querySelector("button")!);
    expect(fetchPetGallery).toHaveBeenCalledWith("", 1);
    // An installed pet says so instead of offering to be added again.
    expect(all<HTMLElement>(".cmux-pet-card").map((element) => element.textContent)).toEqual(["しばいぬ足す", "ねこ足した"]);
    expect(card("候補").textContent).toContain("全 50 件");
    vi.mocked(listPets).mockResolvedValue([listed("Neko"), broken, listed("shiba")]);
    await click(button("足す"));
    expect(installPetFromGallery).toHaveBeenCalledWith("shiba");
    expect(pressed(candidates())).toContain("shiba");
    expect(button("足した", results()[0])).toBeTruthy();
    await click(button("次へ"));
    expect(fetchPetGallery).toHaveBeenLastCalledWith("", 2);
    await click(button("前へ"));
    expect(fetchPetGallery).toHaveBeenLastCalledWith("", 1);

    vi.useFakeTimers();
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "neko");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(fetchPetGallery).toHaveBeenLastCalledWith("neko", 1);
  });

  it("starts a confirmed removal from an installed gallery result and updates both lists after restoring", async () => {
    await mount();
    await click(gallery());
    await click(button("足した", results()[1]));
    expect(quarantinePet).not.toHaveBeenCalled();
    const prompt = card("候補").querySelector<HTMLElement>('[role="group"][aria-label="Nekoを外す"]')!;
    expect(prompt.textContent).toContain("~/.codex/pets/_disabled/");
    expect(prompt.contains(document.activeElement)).toBe(true);
    vi.mocked(listPets).mockResolvedValue([broken]);
    vi.mocked(listQuarantinedPets).mockResolvedValue([{ folder: "Neko", name: "Neko", valid: true, rows: 9 }]);
    await click(button("外す", prompt));
    expect(quarantinePet).toHaveBeenCalledWith("Neko");
    expect(pressed(candidates())).toEqual(["Clawd"]);
    expect(button("足す", results()[1])).toBeTruthy();
    vi.mocked(listPets).mockResolvedValue([listed("Neko"), broken]);
    vi.mocked(listQuarantinedPets).mockResolvedValue([]);
    await click(button("戻す", row("Neko")));
    expect(restorePet).toHaveBeenCalledWith("Neko");
    expect(pressed(candidates())).toEqual(["Clawd", "Neko"]);
    expect(button("足した", results()[1])).toBeTruthy();
    expect(card("使えないキャラ").textContent).not.toContain("Neko");
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("keeps each pending installation disabled across closing and reopening the gallery", async () => {
    let finish!: (pet: ListedPet) => void;
    let finishOther!: (pet: ListedPet) => void;
    vi.mocked(installPetFromGallery)
      .mockReturnValueOnce(new Promise((done) => { finish = done; }))
      .mockReturnValueOnce(new Promise((done) => { finishOther = done; }));
    vi.mocked(listPets).mockResolvedValue([]);
    await mount();
    await click(gallery());
    await click(button("足す", results()[0]));
    await click(gallery());
    await click(gallery());
    expect(button("足しています…", results()[0]).disabled).toBe(true);
    await click(button("足す", results()[1]));
    await click(button("足しています…", results()[0]));
    await click(button("足しています…", results()[1]));
    expect(installPetFromGallery).toHaveBeenCalledTimes(2);
    vi.mocked(listPets).mockResolvedValue([listed("Neko")]);
    await act(async () => { finishOther(listed("Neko")); });
    expect(button("足した", results()[1])).toBeTruthy();
    expect(button("足しています…", results()[0]).disabled).toBe(true);
    vi.mocked(listPets).mockResolvedValue([listed("Neko"), listed("shiba")]);
    await act(async () => { finish(listed("shiba")); });
    expect(results().map((item) => item.querySelector("button")?.textContent)).toEqual(["足した", "足した"]);
    expect(pressed(candidates())).toEqual(["Clawd", "Neko", "shiba"]);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("keeps a completed installation in the local catalog if settings closed during the refresh", async () => {
    await mount();
    await click(gallery());
    let finish!: (pets: ListedPet[]) => void;
    vi.mocked(listPets).mockReturnValueOnce(new Promise((done) => { finish = done; }));
    await click(button("足す", results()[0]));
    expect(installPetFromGallery).toHaveBeenCalledWith("shiba");
    await act(async () => { root.render(null); });
    await act(async () => { finish([listed("Neko"), listed("shiba")]); });
    expect(pet().pets.map((item) => item.id)).toContain("external:shiba");
  });

  it("explains a gallery failure below the search field and retries the same page", async () => {
    await mount();
    await click(gallery());
    vi.mocked(fetchPetGallery).mockRejectedValueOnce("Could not fetch pet gallery: offline");
    await click(button("次へ"));
    const alert = host.querySelector("input[type=search]")!.parentElement!.nextElementSibling!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("ギャラリーに接続できません");
    expect(host.textContent).not.toContain("offline");
    await click(button("再試行", alert));
    expect(fetchPetGallery).toHaveBeenLastCalledWith("", 2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(results()).toHaveLength(2);
  });

  it.each([
    ["Pet download exceeds the size limit", "ファイルが大きすぎます"],
    ["Could not download pet: timeout", "ダウンロードできません"],
    ["Invalid pet manifest: missing id", "ファイルの形式が合いません"],
    ["Could not save pet atlas: denied", "保存できません"],
    ["Pet installation task failed: interrupted", "取り込みが中断されました"],
  ])("keeps the reason and retry with the failed pet until installed (%s)", async (reason, message) => {
    vi.mocked(installPetFromGallery).mockRejectedValueOnce(new Error(reason));
    await mount();
    await click(gallery());
    await click(button("足す", results()[0]));
    expect(results()[0].querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(results()[1].querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain(reason);
    expect(emit).not.toHaveBeenCalled();
    vi.mocked(listPets).mockResolvedValue([listed("shiba"), listed("Neko")]);
    await click(button("再試行", results()[0]));
    expect(installPetFromGallery).toHaveBeenCalledTimes(2);
    expect(installPetFromGallery).toHaveBeenLastCalledWith("shiba");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(button("足した", results()[0])).toBeTruthy();
  });

  it("workspaces: choose a pet or take another", async () => {
    const workspace = useWorkspaceListStore.getState().createWorkspace("ひかりスタ", "1x1", [], [], { activate: false });
    const reroll = vi.spyOn(useWorkspaceListStore.getState(), "rerollWorkspacePet");
    useWorkspaceListStore.setState({ rerollWorkspacePet: reroll });
    await mount();
    const own = () => host.querySelector<HTMLElement>(`[data-pet-workspace="${workspace.id}"]`)!;
    await click(own().querySelector<HTMLButtonElement>(".cmux-set-opener")!);
    await click(button("Neko", own()));
    expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)?.pet).toBe("external:Neko");
    expect(own().querySelector(".cmux-pick-grid")).toBeNull();
    await click(button("別のキャラにする", own()));
    expect(reroll).toHaveBeenCalledWith(workspace.id);
  });

  it("limits the assignment label while retaining its full name for hover", async () => {
    const longName = "ながいキャラ名".repeat(60);
    vi.mocked(listPets).mockResolvedValue([{ ...listed("Neko"), name: longName }]);
    useWorkspaceListStore.getState().createWorkspace("ひかりスタ", "1x1", [], [], { pet: "external:Neko", activate: false });
    await mount();
    const label = host.querySelector<HTMLElement>("[data-pet-workspace] button[aria-expanded] .cmux-pet-name")!;
    expect(label.title).toBe(longName);
    expect(label.textContent).toBe(longName);
  });

  it("does not substitute the bundled pet for an unverified external assignment on restart", async () => {
    const saved = { pet: "external:Neko", restorePet: true, activate: false };
    pet().hydratePetSettings({ petDisplayMode: "none", petFixedId: saved.pet });
    const ws = useWorkspaceListStore.getState().createWorkspace("北斗学院", "1x1", [], [], saved);
    await mount("none");
    const own = host.querySelector<HTMLElement>("[data-pet-workspace]")!;
    expect(listPets).not.toHaveBeenCalled();
    expect(own.textContent).not.toContain("Clawd");
    expect(own.querySelector(".cmux-pet-sprite")).toBeNull();
    expect(useWorkspaceListStore.getState().getWorkspace(ws.id)?.pet).toBe(saved.pet);
    await click(show());
    expect(own.querySelector(".cmux-pet-name")?.textContent).toBe("Neko");
    expect(own.querySelector(".cmux-pet-sprite")).not.toBeNull();
  });

  it("keeps the short reason beside the name, dimensions below and asks before moving a broken pet", async () => {
    await mount();
    const unusable = row("robot-dog");
    expect(unusable.querySelector(".cmux-set-note")?.textContent).toBe("画像の横幅が合わない");
    expect(unusable.textContent).not.toContain("1536px");
    expect(unusable.nextElementSibling?.textContent).toContain("画像の横幅は 1536px が必要です");
    expect(unusable.nextElementSibling?.textContent).toContain("1000px");
    await click(button("外す", unusable));
    expect(quarantinePet).not.toHaveBeenCalled();
    const prompt = card("使えないキャラ").querySelector('[role="group"][aria-label="robot-dogを外す"]')!;
    expect(prompt.textContent).toContain("ファイルは削除せず ~/.codex/pets/_disabled/ へ移します。");
    vi.mocked(listPets).mockResolvedValue([listed("Neko")]);
    vi.mocked(listQuarantinedPets).mockResolvedValue([{ folder: "robot-dog", name: "robot-dog", valid: false, warning: broken.warning, rows: null }]);
    await click(button("外す", prompt));
    expect(quarantinePet).toHaveBeenCalledWith("robot-dog");
    expect(row("robot-dog").querySelector(".cmux-set-note")?.textContent).toBe("外してある・ファイルは残っている");
    expect(button("戻す", row("robot-dog"))).toBeTruthy();
  });

  it("shows a rejected removal at its confirmation and allows cancelling it", async () => {
    vi.mocked(listPets).mockResolvedValue([listed("ねこ")]);
    vi.mocked(quarantinePet).mockRejectedValueOnce("Invalid pet folder");
    await mount();
    await click(button("ねこを外す"));
    const prompt = card("候補").querySelector('[role="group"][aria-label="ねこを外す"]')!;
    await click(button("外す", prompt));
    const alert = prompt.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("フォルダ名");
    expect(alert.textContent).toContain("半角英数字");
    expect(alert.textContent).toContain("読み直す");
    expect(pressed(candidates())).toContain("ねこ");
    expect(host.textContent).not.toContain("Invalid pet folder");
    expect(emit).not.toHaveBeenCalled();
    await click(button("やめる", prompt));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("puts scan and restore failures under their own rows and clears them on success", async () => {
    await mount();
    vi.mocked(listPets).mockRejectedValueOnce("Pet list task failed: read");
    await click(button("読み直す"));
    const scan = row("フォルダから足す").nextElementSibling!;
    expect(scan.getAttribute("role")).toBe("alert");
    expect(scan.textContent).toContain("フォルダ");
    expect(scan.textContent).toContain("読み直す");
    expect(pressed(candidates())).toContain("Neko");
    await click(button("読み直す"));
    expect(host.querySelector('[role="alert"]')).toBeNull();

    vi.mocked(restorePet).mockRejectedValueOnce("Could not restore pet: denied");
    await click(button("戻す", row("old-cat")));
    const restore = row("old-cat").nextElementSibling!;
    expect(restore.getAttribute("role")).toBe("alert");
    expect(restore.textContent).toContain("フォルダ");
    expect(restore.textContent).toContain("戻す");
    expect(host.textContent).not.toContain("denied");
    vi.mocked(listPets).mockResolvedValue([listed("Neko"), listed("old-cat")]);
    vi.mocked(listQuarantinedPets).mockResolvedValue([]);
    await click(button("戻す", row("old-cat")));
    expect(restorePet).toHaveBeenLastCalledWith("old-cat");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(pressed(candidates())).toContain("old-cat");
    expect(all(".cmux-set-heading").map((item) => item.textContent)).not.toContain("使えないキャラ");
  });

  it("turned off, everything under the switch is dimmed and out of reach", async () => {
    useWorkspaceListStore.getState().createWorkspace("北斗学院", "1x1", [], [], { activate: false });
    await mount();
    await click(row("ギャラリーから足す").querySelector("button")!);
    await click(show());
    expect(row("新しいワークスペースのキャラ").hasAttribute("inert")).toBe(true);
    const below = all<HTMLElement>(".cmux-set-card").slice(1);
    expect(below).toHaveLength(3);
    for (const element of below) {
      expect(element.hasAttribute("inert")).toBe(true);
      expect(element.classList.contains("is-off")).toBe(true);
    }
    expect(all(".cmux-pet-card")).toHaveLength(0);
    await click(show());
    expect(gallery().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('input[type="search"]')).toBeNull();
    expect(fetchPetGallery).toHaveBeenCalledOnce();
    await click(gallery());
    expect(fetchPetGallery).toHaveBeenCalledTimes(2);
  });
});
