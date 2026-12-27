import { defineConfig } from "vitest/config";
import { narrowBasePlugin } from "./tests/helpers/narrowBasePlugin";

const TYPE_COVERAGE_TEST = "tests/unit/persistentLayoutProjectionTypeCoverage.test.ts";
// They stop a test that hangs. A PC busy with other work runs some tests six times slower, past the default 5 s.
const LIMITS = { testTimeout: 30_000, hookTimeout: 30_000 };

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      {
        plugins: [narrowBasePlugin()],
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.{ts,tsx}"],
          exclude: [TYPE_COVERAGE_TEST],
          ...LIMITS,
          maxWorkers: 4,
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: "type-coverage",
          include: [TYPE_COVERAGE_TEST],
          ...LIMITS,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
