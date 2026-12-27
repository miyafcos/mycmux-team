// Run explicitly on an otherwise available test machine, from the checkout to measure.
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

if (!isMainThread) {
  parentPort.postMessage("ready");
  let value = 1;
  for (;;) value = Math.sqrt(value + 1);
} else {
  const files = ["liveTailBackgroundObservation", "paneScreenCommand", "paneIdentity"]
    .map(name => "tests/unit/" + name + ".test.ts");
  const workers = [];
  try {
    for (let i = 0; i < availableParallelism(); i++) workers.push(new Worker(new URL(import.meta.url)));
    await Promise.all(workers.map(worker => once(worker, "message")));
    for (let run = 1; run <= 20; run++) {
      console.log("CPU load run " + run + "/20");
      const result = spawnSync(process.execPath, [
        "node_modules/vitest/vitest.mjs", "run", "--no-cache", "--configLoader", "runner",
        "--maxWorkers=1", ...files,
      ], { stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        process.exitCode = result.status ?? 1;
        break;
      }
    }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}
