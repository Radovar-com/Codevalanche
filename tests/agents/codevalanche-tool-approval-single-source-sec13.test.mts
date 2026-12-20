/**
 * Audit SEC-13 (26 Sep 2026): ONE SOURCE FOR A TOOL'S APPROVAL MODE.
 *
 * The resolver enforces the policy catalog (`modePolicy[permissionMode]`). The
 * tool host registry spelled the same decisions out a second time, read by
 * nothing, and six tools disagreed -- `remote.execute` and `external-agent.run`
 * read `allowed` in edit mode where the resolver requires approval. The
 * registry now reads its decisions from the catalog.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_TOOL_DESCRIPTORS } from "../../lib/agent/codevalancheAgentToolHostRegistry.ts"
import { CODEVALANCHE_TOOL_POLICY_DESCRIPTORS } from "../../lib/agent/codevalancheAgentToolPolicyCatalog.ts"

test("every registered tool states the approval decisions the resolver enforces, mode by mode", () => {
  for (const descriptor of CODEVALANCHE_TOOL_DESCRIPTORS) {
    const enforced = CODEVALANCHE_TOOL_POLICY_DESCRIPTORS.find((entry) =>
      entry.canonicalToolId === descriptor.resolverToolId || entry.aliases.includes(descriptor.resolverToolId))
    assert.ok(enforced, `${descriptor.toolId} resolves to a catalog entry`)
    for (const mode of ["ask", "edit", "plan", "full"] as const) {
      const stated = descriptor.approvalPolicy.modeOverrides[mode] ?? descriptor.approvalPolicy.defaultDecision
      assert.equal(stated, enforced.modePolicy[mode], `${descriptor.toolId} in ${mode} mode`)
    }
  }
})

test("the registry spells out no approval decision of its own", () => {
  const source = readFileSync(path.resolve(import.meta.dirname, "../..", "lib/agent/codevalancheAgentToolHostRegistry.ts"), "utf8")
  const descriptors = source.slice(source.indexOf("export const CODEVALANCHE_TOOL_DESCRIPTORS"))
  assert.doesNotMatch(descriptors, /defaultDecision:\s*"/)
  assert.doesNotMatch(descriptors, /modeOverrides:\s*\{/)
})
