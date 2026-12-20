import "./scripts/prepare-test-tmpdir.mjs"

import { defineConfig, devices } from "@playwright/test"

/** Host-filesystem worker evidence only: no server, package, provider, or device. */
export default defineConfig({
  testDir: "tests/e2e",
  testMatch: /codevalanche-e2e-physical-tmpdir-contract\.spec\.ts$/,
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? "line" : "list",
  use: {
    trace: "retain-on-failure",
    screenshot: "off",
    video: "off",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
})
