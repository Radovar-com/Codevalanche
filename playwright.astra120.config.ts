import { defineConfig } from "@playwright/test"
import base from "./playwright.config"

const server = base.webServer
if (!server || Array.isArray(server)) throw new Error("ASTRA120 expects the repository's single isolated Studio web server")

export default defineConfig({
  ...base,
  globalSetup: undefined,
  globalTeardown: undefined,
  workers: 1,
  testMatch: /codevalanche-studio-preview-(?:annotation|problems|responsive)\.spec\.ts$/,
  webServer: {
    ...server,
    command: "npm run dev",
    timeout: 600_000,
    env: {
      ...server.env,
      CODEVALANCHE_MANAGED_ENGINE_PORT: "11640",
      // Acceptance runs own their compiler state and leave developer output alone.
      CODEVALANCHE_NEXT_DIST_DIR: ".next/astra120-studio",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --max-old-space-size=8192`.trim(),
    },
  },
})
