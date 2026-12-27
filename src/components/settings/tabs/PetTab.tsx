import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PetSprite from "../../workspace/PetSprite";
import { useDismissOnOutside } from "../../../hooks/useDismissOnOutside";
import { listPets, listQuarantinedPets, quarantinePet, restorePet, type ListedPet, type QuarantinedPet } from "../../../lib/ipc";
import { bundledPet, candidatesFromListedPets, type PetCandidate } from "../../../lib/pets";
import { choosePetAssignment } from "../../../lib/petAssignment";
import { petCatalogChanged, registerPetSettingsScan } from "../../../lib/petCatalog";
import { petAssignmentSettings, usePetSettingsStore } from "../../../stores/petSettingsStore";
import { useWorkspaceListStore } from "../../../stores/workspaceListStore";
import { SettingCard, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingScreenName, SettingSegmented, SettingSwitch } from "../SettingControls";
import { petSettingsStrings } from "../settingsStrings";
import { PetGallerySection } from "./PetGallerySection";
import { shownName } from "../../../lib/autoNameOwnership";
import { moveButtonChoice } from "../../theme/backgroundChoices";
import "../../theme/appearance.css";
import "./lookScreens.css";

function atlasWarning(pet: ListedPet | QuarantinedPet) {
  const { warning, atlas_width: width, atlas_height: height } = pet;
  const text = petSettingsStrings;
  const fallback = width && height ? text.unknownAtlasWithSize(width, height) : text.unknownAtlasFormat;
  if (!warning) return { note: text.imageNote, detail: fallback };
  const widthMatch = warning.match(/^Atlas width must be 1536px, got (\d+)px$/);
  if (widthMatch) return { note: text.widthNote, detail: text.atlasWidthInvalid(widthMatch[1], height) };
  const heightMatch = warning.match(/^Atlas height must be divisible by 208px, got (\d+)px$/);
  if (heightMatch) return { note: text.heightNote, detail: text.atlasHeightInvalid(heightMatch[1], width) };
  const rowsMatch = warning.match(/^Atlas must contain 9 to 11 rows, got (\d+)$/);
  if (rowsMatch) return { note: text.rowsNote, detail: text.atlasRowsInvalid(rowsMatch[1], height) };
  if (warning === "Missing spritesheet.webp or spritesheet.png") {
    return { note: text.fileNote, detail: text.atlasMissingFile };
  }
  const limitMatch = warning.match(/^Atlas exceeds the (\d+) MiB IPC limit$/);
  if (limitMatch) return { note: text.sizeNote, detail: text.atlasTooLarge(limitMatch[1]) };
  const detail = warning.startsWith("Could not read atlas dimensions:") ? text.atlasDimensionsUnreadable
    : warning.startsWith("Could not read atlas metadata:") ? text.atlasMetadataUnreadable
    : warning.startsWith("Could not read atlas:") ? text.atlasFileUnreadable : fallback;
  return { note: text.imageNote, detail };
}

function usePetMove(folder: string, restore: boolean) {
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string>();
  const move = async () => {
    if (moving) return;
    setMoving(true);
    setError(undefined);
    try {
      if (restore) await restorePet(folder);
      else await quarantinePet(folder);
      await petCatalogChanged();
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      const text = petSettingsStrings;
      setError(reason === "Invalid pet folder" ? text.invalidFolder
        : reason.includes("folder was not found") ? text.folderMissing
        : reason.includes("test profile") ? text.changesBlocked
        : reason.includes("home directory") ? text.homeMissing
        : text.moveFailed(restore ? text.restoreButton : text.removeButton));
    } finally {
      setMoving(false);
    }
  };
  return { move, moving, error };
}

function RemovePetPrompt({ pet, cancel }: { pet: { name: string; folder: string }; cancel: () => void }) {
  const { move, moving, error } = usePetMove(pet.folder, false);
  return (
    <div className="cmux-set-message" role="group" aria-label={petSettingsStrings.removeNamed(pet.name)}>
      <span className="cmux-pet-error">{pet.name}: {petSettingsStrings.removeHint}</span>
      <button type="button" className="cmux-set-opener" disabled={moving} onClick={() => void move()}>{petSettingsStrings.removeButton}</button>
      <button type="button" className="cmux-set-opener" autoFocus disabled={moving} onClick={cancel}>{petSettingsStrings.cancelButton}</button>
      {error && <span className="cmux-pet-error" role="alert">{error}</span>}
    </div>
  );
}

function RemovedPet({ pet }: { pet: QuarantinedPet }) {
  const { move, moving, error } = usePetMove(pet.folder, true);
  return <>
    <SettingRow name={pet.name} note={petSettingsStrings.removedNote}>
      <button type="button" className="cmux-set-opener" disabled={moving} onClick={() => void move()}>{petSettingsStrings.restoreButton}</button>
    </SettingRow>
    {error && <div className="cmux-set-message" role="alert">{error}</div>}
    {pet.warning && <div className="cmux-set-message">{atlasWarning(pet).detail}</div>}
  </>;
}

/** The pets to pick one from, each a small picture and its name. */
function PetChoices({ label, pets, chosen, onChoose }: {
  label: string;
  pets: readonly PetCandidate[];
  chosen: string | undefined;
  onChoose: (id: string) => void;
}) {
  return (
    <div className="cmux-pick-grid" role="group" aria-label={label} onKeyDown={moveButtonChoice}>
      {pets.map((pet) => (
        <button key={pet.id} type="button" className="cmux-pick" title={pet.name} aria-pressed={pet.id === chosen} onClick={() => onChoose(pet.id)}>
          <span className="cmux-pet-sprite-slot"><PetSprite atlasUrl={pet.atlasUrl} state="resting" height={30} rows={pet.rows} /></span>
          <span className="cmux-pet-name">{pet.name}</span>
        </button>
      ))}
    </div>
  );
}

export function PetTab() {
  const displayMode = usePetSettingsStore((state) => state.petDisplayMode);
  const newWorkspaceMode = usePetSettingsStore((state) => state.petNewWorkspaceMode);
  const disabled = usePetSettingsStore((state) => state.petDisabled);
  const fixedId = usePetSettingsStore((state) => state.petFixedId);
  const pets = usePetSettingsStore((state) => state.pets);
  const setDisplayMode = usePetSettingsStore((state) => state.setPetDisplayMode);
  const setNewWorkspaceMode = usePetSettingsStore((state) => state.setPetNewWorkspaceMode);
  const setDisabled = usePetSettingsStore((state) => state.setPetDisabled);
  const setFixedId = usePetSettingsStore((state) => state.setPetFixedId);
  const setPets = usePetSettingsStore((state) => state.setPets);
  const workspaces = useWorkspaceListStore((state) => state.workspaces);
  const setWorkspacePet = useWorkspaceListStore((state) => state.setWorkspacePet);
  const rerollWorkspacePet = useWorkspaceListStore((state) => state.rerollWorkspacePet);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string>();
  const [invalidPets, setInvalidPets] = useState<ListedPet[]>([]);
  const [quarantinedPets, setQuarantinedPets] = useState<QuarantinedPet[]>([]);
  const [removalId, setRemovalId] = useState<string | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [pickerWorkspaceId, setPickerWorkspaceId] = useState<string | null>(null);
  const requestId = useRef(0);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  const enabledPets = useMemo(
    () => pets.filter((pet) => !disabled.includes(pet.id)),
    [disabled, pets],
  );

  const rescan = useCallback(async () => {
    if (usePetSettingsStore.getState().petDisplayMode === "none") return;
    const currentRequest = ++requestId.current;
    const catalogRequest = usePetSettingsStore.getState().beginPetCatalogLoad();
    setScanning(true);
    setScanError(undefined);
    try {
      const [listed, quarantined] = await Promise.all([listPets(), listQuarantinedPets()]);
      const state = usePetSettingsStore.getState();
      if (state.petDisplayMode === "none" || catalogRequest !== state.petCatalogRequest) return;
      // The workspace list still needs the latest scan after this screen closes.
      const candidates = candidatesFromListedPets(listed);
      setPets(candidates.candidates, catalogRequest);
      if (currentRequest === requestId.current) {
        setInvalidPets(candidates.invalid);
        setQuarantinedPets(quarantined);
        setRemovalId((id) => id && listed.some((pet) => pet.id === id) ? id : null);
      }
    } catch (error) {
      if (currentRequest === requestId.current && catalogRequest === usePetSettingsStore.getState().petCatalogRequest) {
        setScanError(String(error).includes("home directory") ? petSettingsStrings.homeMissing : petSettingsStrings.scanFailed);
      }
    } finally {
      if (currentRequest === requestId.current) setScanning(false);
    }
  }, [setPets]);

  useEffect(() => {
    if (displayMode === "none") {
      setScanning(false);
      setScanError(undefined);
      setGalleryOpen(false);
      setPickerWorkspaceId(null);
      setRemovalId(null);
      return;
    }
    const stop = registerPetSettingsScan(rescan);
    void rescan();
    return () => { stop(); requestId.current += 1; };
  }, [displayMode, rescan]);

  useDismissOnOutside(Boolean(pickerWorkspaceId), pickerRef, () => setPickerWorkspaceId(null), { preventDefaultOnEscape: true });

  const toggleCandidate = (id: string) => {
    const isDisabled = disabled.includes(id);
    if (!isDisabled && enabledPets.length <= 1) return;
    setDisabled(isDisabled ? disabled.filter((value) => value !== id) : [...disabled, id]);
    if (!isDisabled && fixedId === id) setFixedId(enabledPets.find((pet) => pet.id !== id)?.id);
  };

  const on = displayMode !== "none";
  const confirming = pets.find((pet) => pet.id === removalId);
  const cancelRemoval = () => setRemovalId(null);

  return (
    <div className="cmux-set-narrow">
      <SettingScreenName>{petSettingsStrings.tabLabel}</SettingScreenName>

      <SettingCard>
        <SettingRow name={petSettingsStrings.showTitle} note={petSettingsStrings.showNote}>
          {/* "both" (small pets on tab pills) is not implemented yet: on means one per workspace. */}
          <SettingSwitch label={petSettingsStrings.showTitle} checked={on} onChange={(next) => setDisplayMode(next ? "ws" : "none")} />
        </SettingRow>
        <SettingRow name={petSettingsStrings.newWsTitle} note={petSettingsStrings.newWsNote} off={!on}>
          {/* "choose" has no picker UI yet (falls back silently): do not offer it. */}
          <SettingSegmented label={petSettingsStrings.newWsTitle} value={newWorkspaceMode} onChange={setNewWorkspaceMode}
            options={(["random", "random-repeat", "fixed"] as const).map((mode) => ({
              value: mode,
              label: mode === "random" ? petSettingsStrings.newWsRandom : mode === "random-repeat" ? petSettingsStrings.newWsRandomRepeat : petSettingsStrings.newWsFixed,
            }))} />
        </SettingRow>
        {on && newWorkspaceMode === "fixed" && (
          <SettingDetail>
            <PetChoices label={petSettingsStrings.newWsFixed} pets={enabledPets}
              chosen={choosePetAssignment(petAssignmentSettings(), []).petId} onChoose={setFixedId} />
          </SettingDetail>
        )}
      </SettingCard>

      <SettingCard off={!on}>
        <SettingHeading>{petSettingsStrings.candidatesTitle}</SettingHeading>
        <div className="cmux-pick-grid">
          {pets.map((pet) => {
            const enabled = !disabled.includes(pet.id);
            const removable = pet.source === "external";
            return (
              <div key={pet.id} className={removable ? "cmux-pet-cell is-removable" : "cmux-pet-cell"}>
                <button type="button" className="cmux-pick" title={pet.name} aria-pressed={enabled}
                  data-last={enabled && enabledPets.length <= 1 ? "" : undefined} onClick={() => toggleCandidate(pet.id)}>
                  <span className="cmux-pet-sprite-slot"><PetSprite atlasUrl={pet.atlasUrl} state="working" height={30} rows={pet.rows} animate={on} /></span>
                  <span className="cmux-pet-name">{pet.name}</span>
                </button>
                {removable && (
                  <button type="button" className="cmux-set-step cmux-pet-remove" title={petSettingsStrings.removeNamed(pet.name)}
                    aria-label={petSettingsStrings.removeNamed(pet.name)} onClick={() => setRemovalId(pet.id)}>
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {confirming && <RemovePetPrompt key={confirming.id} pet={confirming} cancel={cancelRemoval} />}
        <SettingRow name={petSettingsStrings.importTitle} note={petSettingsStrings.importNote}>
          <button type="button" className="cmux-set-opener" onClick={() => void petCatalogChanged()} disabled={scanning}>{petSettingsStrings.rescanButton}</button>
        </SettingRow>
        {scanError && <div className="cmux-set-message" role="alert">{scanError}</div>}
        <SettingRow name={petSettingsStrings.galleryTitle} note={petSettingsStrings.galleryNote}>
          <SettingOpener open={on && galleryOpen} onToggle={() => setGalleryOpen(!galleryOpen)}>{petSettingsStrings.galleryOpen}</SettingOpener>
        </SettingRow>
        {/* Nothing is fetched until it is asked for. */}
        {on && galleryOpen && (
          <SettingDetail>
            <PetGallerySection installedIds={pets.filter((pet) => pet.source === "external").map((pet) => pet.id)}
              onRemove={setRemovalId} scanning={scanning || Boolean(scanError)} />
          </SettingDetail>
        )}
      </SettingCard>

      <SettingCard off={!on}>
        <SettingHeading>{petSettingsStrings.assignTitle}</SettingHeading>
        {workspaces.map((workspace) => {
          const pet = pets.find((candidate) => candidate.id === workspace.pet);
          const sprite = workspace.pet ? pet : bundledPet;
          const petName = pet?.name ?? workspace.pet?.replace(/^external:/, "") ?? "-";
          const open = on && pickerWorkspaceId === workspace.id;
          const name = shownName(workspace.name);
          return (
            <div key={workspace.id} ref={open ? pickerRef : undefined} data-pet-workspace={workspace.id}>
              <SettingRow name={(
                <span className="cmux-set-icon-name">
                  {sprite && <span className="cmux-pet-sprite-slot"><PetSprite atlasUrl={sprite.atlasUrl} state="resting" height={26} rows={sprite.rows} animate={on} /></span>}
                  {name}
                </span>
              )}>
                <SettingOpener open={open} onToggle={() => setPickerWorkspaceId(open ? null : workspace.id)}>
                  <span className="cmux-pet-name" title={petName}>{petName}</span>
                </SettingOpener>
                <button type="button" className="cmux-set-opener" onClick={() => rerollWorkspacePet(workspace.id)}>{petSettingsStrings.rerollButton}</button>
              </SettingRow>
              {open && (
                <SettingDetail>
                  <PetChoices label={name} pets={enabledPets} chosen={workspace.pet ?? undefined}
                    onChoose={(id) => { setWorkspacePet(workspace.id, id); setPickerWorkspaceId(null); }} />
                </SettingDetail>
              )}
            </div>
          );
        })}
      </SettingCard>

      {(invalidPets.length > 0 || quarantinedPets.length > 0) && (
        <SettingCard off={!on}>
          <SettingHeading>{petSettingsStrings.unusableTitle}</SettingHeading>
          {invalidPets.map((pet) => {
            const { note, detail } = atlasWarning(pet);
            return <Fragment key={pet.id}>
              <SettingRow name={pet.name} note={note}>
                <button type="button" className="cmux-set-opener" onClick={() => setRemovalId(pet.id)}>{petSettingsStrings.removeButton}</button>
              </SettingRow>
              <div className="cmux-set-message">{detail}</div>
              {removalId === pet.id && <RemovePetPrompt pet={pet} cancel={cancelRemoval} />}
            </Fragment>;
          })}
          {quarantinedPets.map((pet) => <RemovedPet key={pet.folder} pet={pet} />)}
        </SettingCard>
      )}
    </div>
  );
}
