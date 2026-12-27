import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { fetchPetGallery, installPetFromGallery, type GalleryPage, type GalleryPet } from "../../../lib/ipc";
import { petCatalogChanged } from "../../../lib/petCatalog";
import { petSettingsStrings } from "../settingsStrings";
import "../../theme/appearance.css";
import "./lookScreens.css";

const emptyPage: GalleryPage = { pets: [], total: 0 };

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function normalizeGalleryResponse(value: unknown): GalleryPage {
  const page = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const pets = Array.isArray(page.pets) ? page.pets : [];
  return {
    total: numberValue(page.total),
    pets: pets.filter((pet): pet is Record<string, unknown> => Boolean(pet) && typeof pet === "object").map((pet) => ({
      id: stringValue(pet.id), displayName: stringValue(pet.displayName), description: stringValue(pet.description),
      tags: Array.isArray(pet.tags) ? pet.tags.filter((tag): tag is string => typeof tag === "string") : [],
      likeCount: numberValue(pet.likeCount), downloadCount: numberValue(pet.downloadCount),
      previewUrl: stringValue(pet.previewUrl), posterUrl: stringValue(pet.posterUrl),
      atlasSize: stringValue(pet.atlasSize), statesDetected: numberValue(pet.statesDetected),
    })),
  };
}

export function atlasSizeBadge(atlasSize: string): string {
  if (atlasSize === "1536x1872") return "8×9";
  if (atlasSize === "1536x2080") return "8×10";
  if (atlasSize === "1536x2288") return "8×11";
  return "";
}

/**
 * previewUrl is the animation laid out side by side — 7008x104 for an eleven-row
 * pet — so a card that renders it collapses to a coloured hairline. The poster is
 * one frame at cell size, which is the shape a thumbnail wants.
 */
export function thumbnailUrl(pet: Pick<GalleryPet, "posterUrl" | "previewUrl">): string {
  return pet.posterUrl || pet.previewUrl;
}

export function isGalleryInstalled(id: string, installedIds: readonly string[]): boolean {
  return installedIds.includes(id) || installedIds.includes(`external:${id}`);
}

function galleryError(error: unknown, installing: boolean): string {
  const reason = error instanceof Error ? error.message : String(error);
  const text = petSettingsStrings;
  if (/offline|Could not (initialize gallery client|fetch pet gallery)/i.test(reason)) return text.galleryOffline;
  if (/gallery response/i.test(reason)) return text.galleryInvalid;
  if (reason.includes("test profile")) return text.changesBlocked;
  if (reason.startsWith("Pet installation task failed")) return text.installInterrupted;
  if (/exceeds the size limit|too large/.test(reason)) return text.downloadTooLarge;
  if (/Could not (download pet|read Pet download)/i.test(reason)) return text.downloadFailed;
  if (/Could not (create|save|back up|install)|home directory/.test(reason)) return text.installWriteFailed;
  if (/archive|atlas|manifest|Invalid pet id/i.test(reason)) return text.downloadInvalid;
  return installing ? text.galleryInstallError : text.galleryError;
}

// A download can outlive the gallery. Null marks an in-flight ID, a message allows a retry.
const useInstalls = create<ReadonlyMap<string, string | null>>(() => new Map());

function setInstall(id: string, status: string | null | undefined) {
  const next = new Map(useInstalls.getState());
  if (status === undefined) next.delete(id);
  else next.set(id, status);
  useInstalls.setState(next, true);
}

async function install(id: string) {
  if (useInstalls.getState().get(id) === null) return;
  setInstall(id, null);
  try {
    await installPetFromGallery(id);
    await petCatalogChanged();
    setInstall(id, undefined);
  } catch (error) {
    setInstall(id, galleryError(error, true));
  }
}

interface PetGallerySectionProps {
  installedIds: readonly string[];
  onRemove: (id: string) => void;
  scanning: boolean;
}

export function PetGallerySection({ installedIds, onRemove, scanning }: PetGallerySectionProps) {
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [gallery, setGallery] = useState<GalleryPage>(emptyPage);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const installs = useInstalls();
  const [previewFallbacks, setPreviewFallbacks] = useState<Record<string, string>>({});

  useEffect(() => {
    if (searchInput === query) return;
    const timer = globalThis.setTimeout(() => { setQuery(searchInput); setPage(1); }, 300);
    return () => globalThis.clearTimeout(timer);
  }, [searchInput, query]);

  useEffect(() => {
    let active = true;
    setLoading(true); setError(null);
    void fetchPetGallery(query, page).then((response) => {
      if (active) setGallery(normalizeGalleryResponse(response));
    }).catch((fetchError) => {
      if (active) { setGallery(emptyPage); setError(galleryError(fetchError, false)); }
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [page, query, attempt]);

  const pageCount = Math.max(1, Math.ceil(gallery.total / 24));
  const displayedPets = useMemo(() => gallery.pets.filter((pet) => pet.id), [gallery.pets]);

  const usePreviewFallback = (pet: GalleryPet) => {
    setPreviewFallbacks((current) => {
      if (current[pet.id] !== undefined) return current;
      return { ...current, [pet.id]: pet.previewUrl };
    });
  };

  return <>
    <div className="cmux-pet-tools">
      <input type="search" className="cmux-pet-search" value={searchInput} onChange={(event) => setSearchInput(event.target.value)}
        aria-label={petSettingsStrings.gallerySearchPlaceholder} placeholder={petSettingsStrings.gallerySearchPlaceholder} />
    </div>
    {error && <div className="cmux-set-message" role="alert">
      <span className="cmux-pet-error">{error}</span>
      <button type="button" className="cmux-set-opener" onClick={() => setAttempt((n) => n + 1)}>{petSettingsStrings.galleryRetry}</button>
    </div>}
    {!loading && !error && displayedPets.length === 0 && <div className="cmux-set-message">{petSettingsStrings.galleryEmpty}</div>}
    <div className="cmux-pick-grid">
      {displayedPets.map((pet) => {
        const installed = isGalleryInstalled(pet.id, installedIds);
        const status = installs.get(pet.id);
        const name = pet.displayName || pet.id;
        const preview = previewFallbacks[pet.id] ?? thumbnailUrl(pet);
        const about = [...pet.tags.slice(0, 2), `♥ ${pet.likeCount}`, atlasSizeBadge(pet.atlasSize)].filter(Boolean).join(" · ");
        return <article key={pet.id} className="cmux-pet-card" title={about}>
          {/* The slot keeps its box whether or not the remote image has arrived.
              Without it, 24 images loading at their own pace leave the rows ragged. */}
          <div className="cmux-pet-preview">
            {preview
              ? <img src={preview} alt="" loading="lazy" onError={() => usePreviewFallback(pet)} />
              : null}
          </div>
          <span className="cmux-pet-name" title={name}>{name}</span>
          {installed
            ? <button type="button" className="cmux-set-opener" title={petSettingsStrings.removeNamed(name)}
                onClick={() => onRemove(`external:${pet.id}`)}>{petSettingsStrings.galleryInstalled}</button>
            : <>
              {status && <div className="cmux-set-note cmux-pet-error" role="alert">{status}</div>}
              <button type="button" className="cmux-set-opener" disabled={scanning || status === null} onClick={() => void install(pet.id)}>
                {status === null ? petSettingsStrings.galleryInstalling : status ? petSettingsStrings.galleryRetry : petSettingsStrings.galleryInstall}
              </button>
            </>}
        </article>;
      })}
    </div>
    <div className="cmux-pet-tools">
      {!loading && !error && <span className="cmux-set-note">{petSettingsStrings.galleryTotal(gallery.total)}</span>}
      <button type="button" className="cmux-set-opener" disabled={page <= 1 || loading} onClick={() => setPage((current) => current - 1)}>{petSettingsStrings.galleryPrev}</button>
      <button type="button" className="cmux-set-opener" disabled={page >= pageCount || loading} onClick={() => setPage((current) => current + 1)}>{petSettingsStrings.galleryNext}</button>
    </div>
  </>;
}
