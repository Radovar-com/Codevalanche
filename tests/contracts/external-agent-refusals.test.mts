// The engine refuses to start an outside agent with a code of its own; the
// window turns that code into a sentence. A code the window does not know
// shows as the general "could not start", which tells the person nothing.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { readCodevalancheAgentFailureClassKey, readCodevalancheAgentFailureSentenceKey } = await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")

for (const agent of ["acp_connections", "muse", "opencode", "pi"]) {
  test(`${agent}: every refusal of the engine has a sentence`, () => {
    const source = readFileSync(new URL(`../../desktop/native/rust/codevalanche-agent-runtime/src/${agent}/admission.rs`, import.meta.url), "utf8")
    const codes = [...new Set([...source.matchAll(/\bfail\(\s*"([a-z0-9_]+)"/g)].map((match) => match[1]!))]
    assert.ok(codes.length > 3, `refusals found: ${codes.length}`)
    assert.deepEqual(codes.filter((code) => !(readCodevalancheAgentFailureSentenceKey(code) ?? readCodevalancheAgentFailureClassKey(code))), [])
  })
}
