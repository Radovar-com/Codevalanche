import { resolveCodevalancheDesktopLocalEngineStarter } from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts"
import { buildCodevalancheDesktopLocalEngineStartersForSelectedEngine } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"

declare const unknownForwarding: Record<string, unknown>

resolveCodevalancheDesktopLocalEngineStarter({
  providerId: "llama-server",
  baseUrl: "http://127.0.0.1:8080",
  starters: buildCodevalancheDesktopLocalEngineStartersForSelectedEngine({ ...unknownForwarding }),
})
