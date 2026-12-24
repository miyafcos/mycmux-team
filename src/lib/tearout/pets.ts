import { petAssignmentSettings, usePetSettingsStore } from "../../stores/petSettingsStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import type { Workspace } from "../../types";
import { choosePetAssignment, recordPetAssignmentPlan, updatePetAssignmentBag } from "../petAssignment";

const usedPets = () => useWorkspaceListStore.getState().workspaces.map(workspace => workspace.pet);

/** The child needs a pet before the drag ends. Only a finalized split spends the draw. */
export function planTearoutPet() {
  const { petId } = choosePetAssignment(petAssignmentSettings(), usedPets());
  return {
    petId,
    commit() {
      if (petId === undefined) return;
      // Other workspace assignments may have changed while the window was moving.
      const settings = petAssignmentSettings();
      usePetSettingsStore.getState().setPetRandomBag(recordPetAssignmentPlan(settings, usedPets(), [petId]));
    },
  };
}

/** The detached workspace disappears on a pane drop. Another owner may still use its pet. */
export function releaseTearoutPet(id: string, pet: string): void {
  const current = useWorkspaceListStore.getState().workspaces;
  const { bag, candidateIds } = petAssignmentSettings();
  usePetSettingsStore.getState().setPetRandomBag(updatePetAssignmentBag(
    bag, candidateIds, [...current, { id, pet }], current,
  ));
}

/** Undo provisional workspace creation/removal only if the same owners and catalog came back. */
export function captureTearoutPetHistory(before: readonly Workspace[]) {
  const saved = usePetSettingsStore.getState();
  const owners = new Map(before.map(workspace => [workspace.id, workspace.pet]));
  return () => {
    const settings = usePetSettingsStore.getState();
    if (settings.petRandomBag === saved.petRandomBag || settings.pets !== saved.pets
      || settings.petDisabled !== saved.petDisabled) return;
    const now = useWorkspaceListStore.getState().workspaces;
    if (owners.size === now.length && now.every(ws => owners.has(ws.id) && owners.get(ws.id) === ws.pet)) {
      usePetSettingsStore.setState({ petRandomBag: saved.petRandomBag });
    }
  };
}
