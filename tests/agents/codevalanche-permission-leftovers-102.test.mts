import assert from "node:assert/strict"
import test from "node:test"

import { describeCodevalancheStudioPermissionModePresentation } from "../../app/studio/_components/codevalancheStudioPermissionModes.ts"
import { localizeCodevalancheStudioNativePermissionOption } from "../../lib/localization/codevalancheStudioControlLocalization.ts"
import { translateCodevalancheStudio } from "../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * #102 (owner, 11 Oct 2026): misleading permission leftovers.
 *   - The older Codex id `never:workspace-write` (approvals `never`, workspace
 *     sandbox) was labelled "Approve for me — Only ask for actions detected as
 *     potentially unsafe", but it never asks anything.
 *   - The runtime inventory published a Codex "permission contract" with an
 *     imposed `never:read-only` default that nothing read (#54 says the
 *     harness's own setting wins).
 */


function bothTables(modeId: string) {
  const presentation = describeCodevalancheStudioPermissionModePresentation({ harnessId: "codex", modeId })
  assert.ok(presentation, modeId)
  const localized = localizeCodevalancheStudioNativePermissionOption({
    value: modeId,
    label: modeId,
    description: modeId,
    permission: { contractId: "codex", value: modeId, native: { permissions: modeId } },
  })
  return {
    label: translateCodevalancheStudio(presentation.labelKey),
    description: translateCodevalancheStudio(presentation.descriptionKey),
    localized,
  }
}

test("#102: Codex's never-asking workspace mode says it never asks, in both copy tables", () => {
  const row = bothTables("never:workspace-write")
  assert.equal(row.label, "Edit project, never ask")
  assert.equal(row.description, "Changes files and runs commands in the project without asking; never asks for more")
  assert.equal(row.localized.label, row.label)
  assert.equal(row.localized.description, row.description)
})

test("#102: no Codex mode whose approvals are `never` is described as asking", () => {
  for (const modeId of ["never:workspace-write", "never:read-only", "never:danger-full-access"]) {
    const row = bothTables(modeId)
    for (const text of [row.label, row.description, row.localized.label, row.localized.description]) {
      assert.doesNotMatch(text, /asks you before|only ask for|always ask/iu, `${modeId}: "${text}"`)
      assert.notEqual(text, "Approve for me", modeId)
    }
  }
  // The current `:workspace` profile does run with Codex's automatic reviewer, so its words stay.
  assert.equal(bothTables(":workspace").label, "Approve for me")
})
