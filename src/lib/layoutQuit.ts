// This state belongs to one webview, including the window that saves data.json.
let preparingToQuit = false;
let preparingReload = false;
const pending = new Set<Promise<void>>();
const waitingForResume = new Set<() => void>();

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

export function waitForLayoutResume(): Promise<void> {
  if (!isPreparingLayoutQuit()) return Promise.resolve();
  return new Promise<void>(resolve => waitingForResume.add(resolve));
}

function notifyLayoutResumed(): void {
  if (isPreparingLayoutQuit()) return;
  for (const resume of waitingForResume) resume();
  waitingForResume.clear();
}

/** An abandoned quit must preserve pending operations and any reload lease. */
export function resumeLayoutAfterQuitCancel(): void {
  preparingToQuit = false;
  notifyLayoutResumed();
}

/** The reload lease ends on refusal or timeout; quit keeps its own latch. */
export function pauseLayoutForReload() {
  preparingReload = true;
  return { settled: Promise.all(pending), resume: () => { preparingReload = false; notifyLayoutResumed(); } };
}

export function resetLayoutQuitForTests(): void {
  preparingReload = false;
  preparingToQuit = false;
  pending.clear();
  notifyLayoutResumed();
}
