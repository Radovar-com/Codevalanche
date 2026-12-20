import assert from "node:assert/strict"
import test from "node:test"
import { hasCurrentCodevalancheStudioNativePermission } from "../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import { resolveWorkspaceNativePermissionPreference } from "../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { normalizeCodevalancheNativePermission } from "../lib/ai/codevalancheNativePermission.ts"

test("Send is not blocked while the permission profile is unread", () => {
  for (const harnessId of ["codex", "claude-code"]) {
    assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId, permission: null, policyReady: false }), true)
  }
})

test("an unreadable profile resolves to the harness default, which the server accepts", () => {
  for (const harnessId of ["codex", "claude-code"]) {
    const permission = resolveWorkspaceNativePermissionPreference({ harnessId, explicitlySelected: null, stored: null, catalog: null })
    assert.ok(permission)
    assert.ok(normalizeCodevalancheNativePermission(permission, harnessId))
  }
})
