import { useTrialShineRef } from "../../lib/trialShine";

/**
 * Words of something still in progress, shining as T3's `live-tool-shine` does (C3f1 step 4). The
 * shine runs only while the words are on screen, the window is visible and motion is not reduced, and
 * while the conversation view that holds them is shown (C3f1 stage review F1B-01, `TrialShineContext`).
 */
export function TrialLiveText({ text }: { text: string }) {
  const shineRef = useTrialShineRef();
  return <span className="trial-live-shine" ref={shineRef}>{text}</span>;
}
