import { resolveCodevalancheDesktopLocalEngineStarter } from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"
import { buildCodevalancheDesktopLocalEngineStartersForSelectedEngine } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"

const ensureRustEngineHostStarted = async () => {}
const unusedCorrectBuilder = buildCodevalancheDesktopLocalEngineStartersForSelectedEngine({
  ensureRustEngineHostStarted,
})
void unusedCorrectBuilder

resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: {},
})
