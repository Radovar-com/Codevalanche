import { defineConfig, devices } from "@playwright/test"
import path from "node:path"
import { prepareCodevalancheE2eServerEnvironment } from "./scripts/codevalanche-e2e-profile-isolation.mjs"

const root = process.env.CODEVALANCHE_OFFLINE_READINESS_ROOT
const port = Number(process.env.PORT)
const enginePort = Number(process.env.CODEVALANCHE_OFFLINE_ENGINE_PORT)
if (!root || !path.isAbsolute(root) || !Number.isInteger(port) || port <= 0 || port === 3000 || !Number.isInteger(enginePort) || enginePort <= 0 || enginePort === 11540 || enginePort === 3000 || enginePort === port) throw new Error("Run npm run test:offline-readiness to allocate a private root and free ports")
const osEnv = Object.fromEntries(["SystemRoot", "SYSTEMROOT", "ComSpec", "PATH", "PATHEXT", "CARGO_HOME", "RUSTUP_HOME"].flatMap(k => process.env[k] ? [[k, process.env[k]!]] : []))
const isolated = prepareCodevalancheE2eServerEnvironment({ ...osEnv,
  CODEVALANCHE_E2E_RUN_ROOT: root, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: path.join(root, "tmp"), TMP: path.join(root, "tmp"),
  CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"), CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE: path.join(root, "models"),
  CODEVALANCHE_MANAGED_ENGINE_PORT: String(enginePort), HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
  NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1", CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN: "1", CODEVALANCHE_SESSION_SECRET: "offline-readiness-synthetic-session",
  CODEVALANCHE_IDENTITY_ADAPTER: "local-dev", CODEVALANCHE_ALLOW_LOCAL_DEV_IDENTITY: "1",
}, { port })

export default defineConfig({
  testDir: "tests/e2e", testMatch: ["codevalanche-offline-readiness.spec.ts", "codevalanche-studio-sidebar-update.spec.ts"],
  workers: 1, retries: 0, timeout: 180_000, expect: { timeout: 15_000 }, reporter: "list",
  outputDir: path.join(root, "results"),
  use: { ...devices["Desktop Chrome"], headless: true, baseURL: `http://127.0.0.1:${port}`, trace: "off",
    launchOptions: { env: { ...osEnv, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: path.join(root, "tmp"), TMP: path.join(root, "tmp") } } },
  webServer: { command: `node node_modules/next/dist/bin/next dev --webpack --hostname 127.0.0.1 --port ${port}`, url: `http://127.0.0.1:${port}/`,
    timeout: 180_000, reuseExistingServer: false, env: Object.fromEntries(Object.entries(isolated.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")), stdout: "ignore", stderr: "pipe" },
})
