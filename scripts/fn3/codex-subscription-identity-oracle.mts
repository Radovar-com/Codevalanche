// Node's own Codex subscription identity for one CODEX_HOME, printed as JSON:
// the oracle `agents_owners_codex_identity_tests.rs` compares the native
// reader against (stat identities are live, so nothing is captured to disk).
// node --experimental-strip-types scripts/fn3/codex-subscription-identity-oracle.mts <home> <model> <nowMs>
import { deriveCodevalancheDesktopCodexRuntimeIdentity } from "../../lib/desktop/codevalancheDesktopCodexRuntimeIdentity.ts"

const [codexHome, modelId, nowMs] = process.argv.slice(2)
try {
  const { identity } = deriveCodevalancheDesktopCodexRuntimeIdentity({
    codexHome: codexHome ?? "",
    modelId: modelId ?? "",
    platform: process.platform,
    nowMs: Number(nowMs),
  })
  console.log(JSON.stringify(identity))
} catch (error) {
  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
}
