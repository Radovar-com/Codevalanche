import { buildCodevalancheDesktopLocalEngineStartersForSelectedEngine as selectedBuilder } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"
import { resolveCodevalancheDesktopLocalEngineStarter as resolveStarterAlias } from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"
import * as startupPolicy from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"

const ensureRustEngineHostStarted = async () => {}

resolveStarterAlias({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: selectedBuilder({ ensureLlamaServerEngineStarted: ensureRustEngineHostStarted }),
})

startupPolicy.resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: {},
})
