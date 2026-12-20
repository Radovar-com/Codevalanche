/**
 * 1.1.72.13 probe (21 Nov 2026): the Creator conversation's model was no longer
 * listed, so it had no harness, yet the composer showed "Codex permission:
 * :read-only", a stored Codex mode id under a guessed name. With no harness
 * there are no modes to name, so the control is not shown at all.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { resolveCodevalancheStudioNativePermissionPickerView } from "../../app/studio/_components/codevalancheStudioNativePermissionModel.ts"

for (const discoveryStatus of ["loading", "ready", "cached", "error"] as const) {
  test(`no harness (${discoveryStatus}): no control, never a raw mode id`, () => {
    const view = resolveCodevalancheStudioNativePermissionPickerView({
      harnessId: null, catalog: null, selectedProfileId: ":read-only", policyReady: false, discoveryStatus,
    })
    assert.equal(view.hidden, true)
    assert.equal(view.trigger.fallbackLabel, null)
    assert.deepEqual(view.rows, [])
  })
}

test("a Codex conversation still names its stored mode in words", () => {
  const view = resolveCodevalancheStudioNativePermissionPickerView({
    harnessId: "codex", catalog: null, selectedProfileId: ":read-only", policyReady: false, discoveryStatus: "loading",
  })
  assert.equal(view.hidden, false)
  assert.equal(view.trigger.fallbackLabel, null)
  assert.equal(view.trigger.labelKey, "studio.permission.codex.askApproval.label")
})
