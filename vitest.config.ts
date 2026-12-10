import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

/**
 * One config for app and tests: the alias, the React plugin, the dedupe list
 * and the `__APP_BUILD_ID__` define all come from `vite.config.ts` instead of
 * being copied here (a missing define used to break any module that reads it).
 *
 * Tests run in Node by default; a file opts into jsdom with the
 * `// @vitest-environment jsdom` docblock. `src/test/setup.ts` silences the
 * jsdom canvas gap so the output stays readable.
 */
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: "node",
      include: ["src/**/*.test.{ts,tsx}"],
      setupFiles: ["./src/test/setup.ts"],
      // Day-bucketing code reads the device timezone. Pinning it keeps the
      // fixtures deterministic wherever the suite runs (CI, a laptop, a shop PC).
      env: { TZ: "UTC" },
      coverage: {
        provider: "v8",
        reporter: ["text-summary", "lcov"],
        include: ["src/**/*.{ts,tsx}"],
        exclude: [
          "src/**/*.test.{ts,tsx}",
          "src/test/**",
          "src/vite-env.d.ts",
          "src/types/**",
        ],
        // Floors just under the 2026-12-10 baseline (22.6 / 19.0 / 17.9 / 23.5)
        // so a new module cannot quietly lower coverage while the suite stays green.
        thresholds: {
          statements: 21,
          branches: 18,
          functions: 17,
          lines: 22,
        },
      },
    },
  })
);
