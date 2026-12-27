// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ListedPet } from "../../src/lib/pets";

vi.mock("../../src/lib/aiFeature", () => ({ refreshCodexModels: vi.fn() }));

it("refreshes candidates and new workspace assignments in a second window after each folder change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const cat: ListedPet = {
    id: "external:cat", folder: "cat", name: "ねこ", source: "external", valid: true,
    atlas_width: 1536, atlas_height: 1872, rows: 9, atlas_b64: "dGVzdA==",
  };
  let installed = false;
  let removed = false;
  type Receive = (event: { payload: unknown }) => void;
  const events = new Map<string, Set<Receive>>();
  const emit = async (name: string, payload: unknown) => {
    for (const receive of events.get(name) ?? []) receive({ payload });
  };

  // Only the folders and the event bus are shared by the two webviews.
  async function openWindow(label: string) {
    vi.resetModules();
    vi.doMock("../../src/lib/windowContext", async (original) => ({
      ...await original<typeof import("../../src/lib/windowContext")>(), windowLabel: () => label,
    }));
    vi.doMock("@tauri-apps/api/event", () => ({
      emit, listen: async (name: string, receive: Receive) => {
        const listeners = events.get(name) ?? new Set<Receive>();
        events.set(name, listeners);
        listeners.add(receive);
        return () => listeners.delete(receive);
      },
    }));
    const list = vi.fn(async () => installed ? [cat] : []);
    vi.doMock("../../src/lib/ipc", () => ({
      listPets: list,
      listQuarantinedPets: async () => removed ? [cat] : [],
      fetchPetGallery: async () => ({ total: 1, pets: [{ id: "cat", displayName: "ねこ" }] }),
      installPetFromGallery: async () => { installed = true; return cat; },
      quarantinePet: async () => { installed = false; removed = true; return cat.folder; },
      restorePet: async () => { installed = true; removed = false; },
      setSharedSettings: (patch: unknown) => emit("mycmux://shared-settings", { source: label, patch }),
    }));
    const { PetTab } = await import("../../src/components/settings/tabs/PetTab");
    const { usePetSettingsStore } = await import("../../src/stores/petSettingsStore");
    const { useWorkspaceListStore } = await import("../../src/stores/workspaceListStore");
    const { watchSharedSettings, sharedSettingsLoaded } = await import("../../src/lib/sharedSettings");
    const pets = usePetSettingsStore.getState;
    pets().setPetDisplayMode("ws");
    const stop = watchSharedSettings();
    sharedSettingsLoaded();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => { root.render(<PetTab />); });
    const click = async (selector: string, text?: string) => {
      const control = [...host.querySelectorAll<HTMLButtonElement>(selector)]
        .find((item) => !text || item.textContent === text)!;
      await act(async () => { control.click(); });
    };
    const create = async () => {
      let pet: string | undefined;
      await act(async () => {
        pet = useWorkspaceListStore.getState().createWorkspace("北斗学院", "1x1", [], [], { activate: false }).pet;
      });
      return pet;
    };
    const close = async () => {
      await act(async () => { root.unmount(); });
      stop();
      host.remove();
    };
    return { host, list, pets, click, create, close, hide: () => act(async () => { root.render(null); }) };
  }

  const a = await openWindow("main");
  const b = await openWindow("mycmux-w2");
  try {
    expect(a.pets()).not.toBe(b.pets());
    await a.click(".cmux-set-opener[aria-expanded]");
    await a.click(".cmux-pet-card button", "足す");
    await a.click(".cmux-set-seg button", "いつも同じ");
    await a.click(".cmux-pick-grid[role=group] button", "ねこ");
    expect(b.pets().petFixedId).toBe(cat.id);
    expect(b.host.querySelector('.cmux-pick-grid[role=group] [aria-pressed="true"]')?.textContent).toBe("ねこ");
    expect(await b.create()).toBe(cat.id);

    await a.click(".cmux-pet-remove");
    await a.click(".cmux-set-message button", "外す");
    expect(await b.create()).toBe("clawd");
    expect(b.host.textContent).toContain("外してある・ファイルは残っている");
    await a.click("button", "戻す");
    expect(b.host.textContent).not.toContain("外してある・ファイルは残っている");
    expect(await b.create()).toBe(cat.id);
    expect(a.list).toHaveBeenCalledTimes(4);
    expect(b.list).toHaveBeenCalledTimes(4);

    await b.hide();
    await a.click(".cmux-pet-remove");
    await a.click(".cmux-set-message button", "外す");
    expect(await b.create()).toBe("clawd");
    expect(b.list).toHaveBeenCalledTimes(5);
  } finally {
    await b.close();
    await a.close();
    vi.unstubAllGlobals();
  }
}, 15_000);
