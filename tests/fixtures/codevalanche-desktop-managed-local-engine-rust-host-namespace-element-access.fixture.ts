import * as prompt from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"
import * as startupPolicy from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"

const ensureRustEngineHostStarted = async () => {}

startupPolicy["resolveCodevalancheDesktopLocalEngineStarter"]({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: prompt["buildCodevalancheDesktopLocalEngineStartersForSelectedEngine"]({
    ensureLlamaServerEngineStarted: ensureRustEngineHostStarted,
  }),
})
