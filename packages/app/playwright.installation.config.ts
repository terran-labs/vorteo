import { defineConfig, devices } from "@playwright/test";
import { stripHostEnvironment } from "./e2e/support/host-environment";
import { isolateProvidersForRun } from "./e2e/support/provider-isolation";

stripHostEnvironment();
isolateProvidersForRun();

// Uses the packaged application and real isolated daemons, without starting Metro.
// The daemon helper's temporary CORS origin is replaced before browser navigation.
export default defineConfig({
  // The packaged coordinator is native ESM. Rewriting it as a CommonJS test
  // module breaks its mixed source/build imports before any browser test runs.
  build: { external: ["**/packages/server/dist/**"] },
  testDir: "./e2e/browser",
  testMatch: "**/execution-installation.packaged.spec.ts",
  reporter: [
    ["list"],
    ["../../scripts/playwright-installation-reporter.mjs"],
    ["json", { outputFile: "playwright-report/installation-results.json" }],
  ],
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  // Capturing full traces on every packaged SPA test stalls Chromium's context teardown on macOS.
  // Keep failure screenshots and daemon logs on, and trace retries (or when E2E_TRACE=1).
  use: {
    screenshot: "only-on-failure",
    trace: process.env.E2E_TRACE === "1" ? "retain-on-failure" : "on-first-retry",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    {
      name: "phone",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
