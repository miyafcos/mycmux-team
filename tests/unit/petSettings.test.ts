// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PetTab } from "../../src/components/settings/tabs/PetTab";
import { loadPetCatalog } from "../../src/lib/petCatalog";
import { listPets, listQuarantinedPets, quarantinePet } from "../../src/lib/ipc";
import { bundledPet, candidatesFromListedPets, type ListedPet } from "../../src/lib/pets";
import { usePetSettingsStore } from "../../src/stores/petSettingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { petSettingsStrings } from "../../src/components/settings/settingsStrings";

vi.mock("../../src/lib/ipc", () => ({
  listPets: vi.fn(),
  listQuarantinedPets: vi.fn(),
  quarantinePet: vi.fn(),
  restorePet: vi.fn(),
}));
vi.mock("../../src/components/settings/tabs/PetGallerySection", () => ({
  PetGallerySection: () => createElement("div", { "data-testid": "pet-gallery" }),
}));

const external: ListedPet = {
  id: "external:test", name: "Test", source: "external", valid: true,
  atlas_b64: "dGVzdA==", atlas_width: 1536, atlas_height: 1872,
  rows: 9, folder: "test",
};

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspaceListStore.setState(useWorkspaceListStore.getInitialState(), true);
  usePetSettingsStore.setState(usePetSettingsStore.getInitialState(), true);
  vi.mocked(listPets).mockResolvedValue([external]);
  vi.mocked(listQuarantinedPets).mockResolvedValue([]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  useWorkspaceListStore.setState(useWorkspaceListStore.getInitialState(), true);
  vi.unstubAllGlobals();
});

describe("pet display opt-in", () => {
  it("defaults new and missing settings to off and keeps clawd", () => {
    expect(usePetSettingsStore.getState().petDisplayMode).toBe("none");
    expect(usePetSettingsStore.getState().pets).toEqual([bundledPet]);
    usePetSettingsStore.getState().setPetDisplayMode("ws");
    usePetSettingsStore.getState().hydratePetSettings({});
    expect(usePetSettingsStore.getState().petDisplayMode).toBe("none");
  });
  it.each(["ws", "both", "none"] as const)("preserves saved %s", (petDisplayMode) => {
    usePetSettingsStore.getState().hydratePetSettings({ petDisplayMode });
    expect(usePetSettingsStore.getState().petDisplayMode).toBe(petDisplayMode);
  });
  it("does not read external atlases at startup while off", async () => {
    await loadPetCatalog();
    expect(listPets).not.toHaveBeenCalled();
    expect(usePetSettingsStore.getState().pets).toEqual([bundledPet]);
  });
  it.each(["ws", "both"] as const)("loads external atlases for saved %s", async (petDisplayMode) => {
    usePetSettingsStore.getState().hydratePetSettings({ petDisplayMode });
    await loadPetCatalog();
    expect(listPets).toHaveBeenCalledOnce();
    expect(usePetSettingsStore.getState().pets.map((pet) => pet.source)).toEqual(["bundled", "external"]);
  });
  it("does not apply an atlas that arrives after display is disabled", async () => {
    let resolve!: (pets: ListedPet[]) => void;
    vi.mocked(listPets).mockReturnValue(new Promise((done) => { resolve = done; }));
    usePetSettingsStore.getState().setPetDisplayMode("ws");
    const pending = loadPetCatalog();
    usePetSettingsStore.getState().setPetDisplayMode("none");
    resolve([external]);
    await pending;
    expect(usePetSettingsStore.getState().pets).toEqual([bundledPet]);
  });
  it("does not let an older catalog remove a newly installed workspace pet", async () => {
    let resolve!: (pets: ListedPet[]) => void;
    vi.mocked(listPets).mockReturnValue(new Promise((done) => { resolve = done; }));
    usePetSettingsStore.getState().setPetDisplayMode("ws");
    const pending = loadPetCatalog();
    usePetSettingsStore.getState().setPets(candidatesFromListedPets([external]).candidates);
    const workspace = useWorkspaceListStore.getState().createWorkspace("Saved", "1x1", [], [], { pet: external.id, activate: false });
    resolve([]);
    await pending;
    expect(usePetSettingsStore.getState().pets.map((pet) => pet.id)).toContain(external.id);
    expect(useWorkspaceListStore.getState().getWorkspace(workspace.id)?.pet).toBe(external.id);
  });
  it("documents the current setting and option for allowing repeats", () => {
    const guide = readFileSync("docs/features/implemented/pet.md", "utf8").replace(/\*\*/g, "").replace(/\s+/g, " ");
    const { tabLabel, newWsTitle, newWsRandomRepeat } = petSettingsStrings;
    expect(guide).toContain(`設定 → ${tabLabel} → ${newWsTitle} → 「${newWsRandomRepeat}」`);
  });
  it("offers the non-repeating default and the legacy random rollback in settings", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    usePetSettingsStore.getState().setPetDisplayMode("ws");
    try {
      await act(async () => root.render(createElement(PetTab)));
      const choices = () => [...container.querySelectorAll<HTMLButtonElement>(`[role="group"][aria-label="${petSettingsStrings.newWsTitle}"] button`)];
      expect(choices().map((choice) => choice.textContent)).toEqual([
        petSettingsStrings.newWsRandom, petSettingsStrings.newWsRandomRepeat, petSettingsStrings.newWsFixed,
      ]);
      expect(choices()[0].getAttribute("aria-pressed")).toBe("true");
      await act(async () => choices()[1].click());
      expect(usePetSettingsStore.getState().petNewWorkspaceMode).toBe("random-repeat");
      expect(choices()[1].getAttribute("aria-pressed")).toBe("true");
      await act(async () => choices()[0].click());
      expect(usePetSettingsStore.getState().petNewWorkspaceMode).toBe("random");
    } finally {
      await act(async () => root.unmount());
    }
  });
  it("opens settings without scanning or showing external pets; opt-in loads them", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(PetTab)));
      const show = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(show.getAttribute("aria-checked")).toBe("false");
      expect(listPets).not.toHaveBeenCalled();
      expect(listQuarantinedPets).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Test");
      expect(container.querySelector('[data-testid="pet-gallery"]')).toBeNull();
      await act(async () => show.click());
      expect(listPets).toHaveBeenCalled();
      expect(usePetSettingsStore.getState().pets.some((pet) => pet.source === "external")).toBe(true);
      const opener = [...container.querySelectorAll<HTMLButtonElement>(".cmux-set-opener")]
        .find((button) => button.textContent?.startsWith(petSettingsStrings.galleryOpen))!;
      await act(async () => opener.click());
      expect(container.querySelector('[data-testid="pet-gallery"]')).not.toBeNull();
      await act(async () => show.click());
      expect(container.querySelector('[data-testid="pet-gallery"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
  it("translates Rust atlas validation warnings into Japanese with dimensions and the 9-11 row limit", async () => {
    vi.mocked(listPets).mockResolvedValue([
      external,
      {
        id: "external:narrow",
        name: "NarrowPet",
        source: "external",
        valid: false,
        atlas_b64: null,
        atlas_width: 1000,
        atlas_height: 1872,
        rows: null,
        warning: "Atlas width must be 1536px, got 1000px",
        folder: "narrow",
      },
      {
        id: "external:badrows",
        name: "RowsPet",
        source: "external",
        valid: false,
        atlas_b64: null,
        atlas_width: 1536,
        atlas_height: 1664,
        rows: null,
        warning: "Atlas must contain 9 to 11 rows, got 8",
        folder: "badrows",
      },
    ]);
    vi.mocked(listQuarantinedPets).mockResolvedValue([
      {
        folder: "badheight",
        valid: false,
        name: "QuarantinedHeightPet",
        rows: null,
        warning: "Atlas height must be divisible by 208px, got 1900px",
      },
    ]);
    const container = document.createElement("div");
    const root = createRoot(container);
    usePetSettingsStore.getState().setPetDisplayMode("ws");
    try {
      await act(async () => root.render(createElement(PetTab)));
      const text = container.textContent ?? "";
      expect(text).not.toContain("Atlas width must be");
      expect(text).not.toContain("Atlas must contain");
      expect(text).not.toContain("Atlas height must be");
      expect(text).toContain("1536px");
      expect(text).toContain("1000px");
      expect(text).toContain("9〜11");
      expect(text).toContain("8");
      expect(text).toContain("208px");
      expect(text).toContain("1900px");
      const buttonLabels = [...container.querySelectorAll("button")].map((btn) => btn.textContent?.trim());
      expect(buttonLabels).toContain("外す");
      expect(buttonLabels).not.toContain("_disabled へ移す");
      const row = [...container.querySelectorAll(".cmux-set-row")]
        .find((item) => item.querySelector(".cmux-set-name")?.textContent === "NarrowPet")!;
      await act(async () => row.querySelector("button")!.click());
      const prompt = container.querySelector('[role="group"][aria-label="NarrowPetを外す"]')!;
      expect(prompt.textContent).toContain("~/.codex/pets/_disabled/");
      expect(quarantinePet).not.toHaveBeenCalled();
      const cancel = [...prompt.querySelectorAll("button")].find((button) => button.textContent === "やめる")!;
      await act(async () => cancel.click());
      expect(container.contains(prompt)).toBe(false);
      expect(quarantinePet).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
