import { defineConfig, devices } from "@playwright/test"
import path from "node:path"

const root = process.env.CODEVALANCHE_OFFLINE_READINESS_ROOT
if (!root || !path.isAbsolute(root)) throw new Error("Run npm run test:astra75")
export default defineConfig({
  testDir: "tests/e2e", testMatch: "codevalanche-astra75-journeys.spec.ts",
  workers: 1, retries: 0, timeout: 90_000, expect: { timeout: 15_000 },
  outputDir: path.join(root, "results"),
  reporter: [["list"], ["json", { outputFile: process.env.ASTRA75_RESULTS }]],
  use: { ...devices["Desktop Chrome"], baseURL: `http://127.0.0.1:${process.env.PORT}`,
    extraHTTPHeaders: { "x-codevalanche-desktop-launch-token": "astra75-synthetic-launch-token" },
    actionTimeout: 15_000, trace: "retain-on-failure", screenshot: "only-on-failure", serviceWorkers: "block" },
})
