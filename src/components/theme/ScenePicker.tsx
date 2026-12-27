import { memo } from "react";
import { Check } from "lucide-react";
import type { ThemeBackgroundSettings } from "../../types";
import { HANABI_SCENES, normalizeHanabiSceneId } from "../../lib/hanabiScenes";
import { SceneThumbnail } from "./SceneThumbnail";
import { moveButtonChoice } from "./backgroundChoices";
import { appearanceStrings } from "../../lib/appearanceStrings";

interface ScenePickerProps {
  sceneId: ThemeBackgroundSettings["sceneId"] | null;
  onChange: (patch: Partial<ThemeBackgroundSettings>) => void;
}

// Moving an opacity slider does not change any of the eleven scene choices.
export const ScenePicker = memo(function ScenePicker({ sceneId, onChange }: ScenePickerProps) {
  const selected = sceneId === null ? null : normalizeHanabiSceneId(sceneId);
  return (
    <div className="bg-scenes" role="group" aria-label={appearanceStrings.sourceScene} onKeyDown={moveButtonChoice}>
      {HANABI_SCENES.map((scene, index) => {
        const active = selected === scene.id;
        return (
          <button
            key={scene.id}
            type="button"
            className="bg-choice"
            data-scene-id={scene.id}
            aria-pressed={active}
            tabIndex={active || (!selected && index === 0) ? 0 : -1}
            onClick={() => onChange({ mode: "scene", sceneId: scene.id })}
          >
            <span className="bg-scene-art"><SceneThumbnail sceneId={scene.id} /></span>
            <span className="bg-choice-name">
              {active && <Check className="bg-check" size={16} strokeWidth={3} aria-hidden="true" />}
              {scene.label}
            </span>
          </button>
        );
      })}
    </div>
  );
});
