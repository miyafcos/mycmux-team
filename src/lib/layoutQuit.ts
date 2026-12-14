// This state belongs to one webview, including the window that saves data.json.
let preparingToQuit = false;
let preparingReload = false;
const pending = new Set<Promise<void>>();

export function isPreparingLayoutQuit(): boolean {
  return preparingToQuit || preparingReload;
}

/** Acquire before starting async layout work; release after commit or rollback. */
export function beginLayoutOperation(): (() => void) | undefined {
  if (isPreparingLayoutQuit()) return;
  let resolve!: () => void;
  const done = new Promise<void>((finish) => { resolve = finish; });
  pending.add(done);
  return () => {
    pending.delete(done);
    resolve();
  };
}

export function stopNewLayoutOperations(): Promise<void[]> {
  preparingToQuit = true;
  return Promise.all(pending);
}

/** An abandoned quit must preserve pending operations and any reload lease. */
export function resumeLayoutAfterQuitCancel(): void {
  preparingToQuit = false;
}

/** The reload lease ends on refusal or timeout; quit keeps its own latch. */
export function pauseLayoutForReload() {
  preparingReload = true;
  return { settled: Promise.all(pending), resume: () => { preparingReload = false; } };
}

export function resetLayoutQuitForTests(): void {
  preparingReload = false;
  preparingToQuit = false;
  pending.clear();
}
