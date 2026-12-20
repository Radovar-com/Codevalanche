import { resolveCodevalancheDesktopLocalEngineStarter } from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"
import { buildCodevalancheDesktopLocalEngineStartersForSelectedEngine } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"

const ensureRustEngineHostStarted = async () => {}
const shorthandStarters = buildCodevalancheDesktopLocalEngineStartersForSelectedEngine({ ensureRustEngineHostStarted })
const forwardedObject = { ensureRustEngineHostStarted }

resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: shorthandStarters,
})

resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: buildCodevalancheDesktopLocalEngineStartersForSelectedEngine({ ...forwardedObject }),
})

resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: buildCodevalancheDesktopLocalEngineStartersForSelectedEngine({
    ["ensureRustEngineHostStarted"]: ensureRustEngineHostStarted,
  }),
})
