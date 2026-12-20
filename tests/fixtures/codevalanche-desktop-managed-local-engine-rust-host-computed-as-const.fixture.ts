import { resolveCodevalancheDesktopLocalEngineStarter } from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"
import { buildCodevalancheDesktopLocalEngineStartersForSelectedEngine } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"

const RUST_KEY = "ensureRustEngineHostStarted" as const
const ensureRustEngineHostStarted = async () => {}

resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: buildCodevalancheDesktopLocalEngineStartersForSelectedEngine({
    [RUST_KEY]: ensureRustEngineHostStarted,
  }),
})
