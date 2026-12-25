import assert from "node:assert/strict"
import test from "node:test"
import { hasCurrentCodevalancheStudioNativePermission } from "../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import { resolveWorkspaceNativePermissionPreference } from "../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { normalizeCodevalancheNativePermission } from "../lib/ai/codevalancheNativePermission.ts"

// The profile a composer sends comes from the resolver below; with nothing picked by hand it is the
// harness default until the profile is read, and that is what the Send gate sees.
test("Send is not blocked while the permission profile is unread", () => {
  for (const harnessId of ["codex", "claude-code"]) {
    const permission = resolveWorkspaceNativePermissionPreference({ harnessId, explicitlySelected: null, stored: null, catalog: null })
    assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId, permission, policyReady: false }), true)
  }
})

test("a mode picked by hand that cannot be confirmed holds Send, and never becomes another mode", () => {
  for (const harnessId of ["codex", "claude-code"]) {
    const permission = resolveWorkspaceNativePermissionPreference({ harnessId, stored: null, catalog: null,
      explicitlySelected: { contractId: "foreign", value: "foreign", native: {} } as never })
    assert.equal(permission, null)
    assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId, permission, policyReady: false }), false)
  }
})

test("an unreadable profile resolves to the harness default, which the server accepts", () => {
  for (const harnessId of ["codex", "claude-code"]) {
    const permission = resolveWorkspaceNativePermissionPreference({ harnessId, explicitlySelected: null, stored: null, catalog: null })
    assert.ok(permission)
    assert.ok(normalizeCodevalancheNativePermission(permission, harnessId))
  }
})
