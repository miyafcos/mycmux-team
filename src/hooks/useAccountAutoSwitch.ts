import { useEffect } from "react";
import { useAccountAutoSwitchStore, type AutoSwitchCause } from "../stores/accountAutoSwitchStore";
import { useCliAccountStore } from "../stores/cliAccountStore";
import { useUsageStore } from "../stores/usageStore";

/** Lives with titlebar polling, so closing settings does not stop monitoring. */
export function useAccountAutoSwitch(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    // The notifications of one task share one evaluation, which carries the cause that asks the most:
    // the account store's own updates alone do not end a wait after a hold (review SA2-17).
    let queued: AutoSwitchCause | null = null;
    const schedule = (cause: AutoSwitchCause) => {
      if (disposed) return;
      if (queued !== null) {
        if (queued === "accounts") queued = cause;
        return;
      }
      queued = cause;
      queueMicrotask(() => {
        const asked = queued ?? cause;
        queued = null;
        if (!disposed) void useAccountAutoSwitchStore.getState().evaluate(asked);
      });
    };
    const unsubscribeUsage = useUsageStore.subscribe(() => schedule("usage"));
    const unsubscribeCli = useCliAccountStore.subscribe(() => schedule("accounts"));
    const unsubscribeSetting = useAccountAutoSwitchStore.subscribe((next, prev) => {
      if (next.enabled !== prev.enabled || next.excludedTargets !== prev.excludedTargets) schedule("setting");
    });
    schedule("retry");
    return () => {
      disposed = true;
      unsubscribeUsage();
      unsubscribeCli();
      unsubscribeSetting();
    };
  }, [enabled]);
}
