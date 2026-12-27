import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { offerAutoSummary } from "../../src/components/ailog/autoSummaryNotice";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";

const ai = useAiSettingsStore.getState;
const notices = () => useToastStore.getState().toasts;

describe("automatic summary offer after restoring the main window", () => {
  beforeEach(() => {
    ai().hydrateAiSettings({ aiEnabled: true });
    __resetToastStoreForTests();
  });

  afterEach(() => {
    ai().resetAiSettings();
    __resetToastStoreForTests();
  });

  it("asks once after an upgrade, with no opt-in on dismissal or restart", () => {
    offerAutoSummary();
    offerAutoSummary();
    expect(notices()).toHaveLength(1);
    expect(notices()[0].message).toContain("要約");
    expect(notices()[0].actions?.map(action => action.label)).toEqual(["オンにする", "オフのまま"]);
    expect(ai().ailogAutoSummaryEnabled).toBe(false);
    useToastStore.getState().dismissToast(notices()[0].id);
    ai().hydrateAiSettings({ aiEnabled: true, ailogAutoSummaryEnabled: ai().ailogAutoSummaryEnabled });
    offerAutoSummary();
    expect(notices()).toHaveLength(0);
  });

  it("only enables the feature when the user chooses it", () => {
    offerAutoSummary();
    notices()[0].actions![0].run();
    expect(ai().ailogAutoSummaryEnabled).toBe(true);
  });

  it("does not enable it from a stale offer after AI was disabled elsewhere", () => {
    offerAutoSummary();
    ai().setAiEnabled(false);
    notices()[0].actions![0].run();
    expect(ai().ailogAutoSummaryEnabled).toBe(false);
  });

  it("does not ask users who had AI disabled at upgrade", () => {
    ai().hydrateAiSettings({ aiEnabled: false });
    offerAutoSummary();
    ai().setAiEnabled(true);
    offerAutoSummary();
    expect(notices()).toHaveLength(0);
    expect(ai().ailogAutoSummaryEnabled).toBe(false);
  });

  it.each([false, true])("leaves new or already configured profiles alone (%s)", (enabled) => {
    ai().hydrateAiSettings({ aiEnabled: true, ailogAutoSummaryEnabled: enabled });
    offerAutoSummary();
    expect(notices()).toHaveLength(0);
    expect(ai().ailogAutoSummaryEnabled).toBe(enabled);
  });
});
