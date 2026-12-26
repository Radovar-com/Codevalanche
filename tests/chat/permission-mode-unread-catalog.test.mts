import assert from "node:assert/strict"
import test from "node:test"
import { hasCurrentCodevalancheStudioNativePermission } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import { resolveWorkspaceNativePermissionPreference, resolveWorkspaceNativePermissionPreferredProfileId } from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID as HARNESS_DEFAULT, normalizeCodevalancheNativePermission } from "../../lib/ai/codevalancheNativePermission.ts"

type Input = Parameters<typeof resolveWorkspaceNativePermissionPreference>[0]
const FIELD = { "claude-code": "permissionMode", codex: "permissions", zcode: "mode", "gemini-cli": "approvalMode" } as const
const permission = (harnessId: keyof typeof FIELD, value: string) =>
  normalizeCodevalancheNativePermission({ contractId: harnessId, value, native: { [FIELD[harnessId]]: value } }, harnessId)!
const sent = (input: Partial<Input> & { harnessId: string }) => resolveWorkspaceNativePermissionPreference({
  explicitlySelected: null, stored: null, catalog: null, ...input,
})

test("while the CLI's modes are unread, a mode at least as strict as asking is sent as it is", () => {
  for (const [harnessId, modes] of [["claude-code", ["plan", "manual", "default"]], ["codex", [":read-only", "never:read-only"]],
    ["gemini-cli", ["plan", "default"]], ["zcode", ["plan"]]] as const) for (const mode of modes) {
    assert.deepEqual(sent({ harnessId, conversationModeId: mode, harnessModeId: "bypassPermissions" }), permission(harnessId, mode))
    assert.deepEqual(sent({ harnessId, explicitlySelected: permission(harnessId, mode) }), permission(harnessId, mode), "picked in this session")
  }
})

test("a wider or unknown mode is sent as the CLI's asking mode, or as nothing picked where none is known", () => {
  for (const [harnessId, modes, asking] of [
    ["claude-code", ["acceptEdits", "auto", "bypassPermissions", "dontAsk", "futureMode", ":read-only"], "default"],
    ["codex", [":workspace", "never:workspace-write", ":danger-full-access", "team-profile"], ":read-only"],
    ["gemini-cli", ["auto_edit", "yolo"], "default"],
    ["zcode", ["build", "edit", "yolo", "auto"], HARNESS_DEFAULT],
  ] as const) for (const mode of modes) assert.equal(sent({ harnessId, conversationModeId: mode })?.value, asking, `${harnessId} ${mode}`)
})

test("with the CLI's own setting known, the stricter of the two is sent", () => {
  for (const [conversationModeId, harnessModeId, expected] of [
    ["acceptEdits", "plan", "plan"], ["acceptEdits", "default", "default"], ["acceptEdits", "bypassPermissions", "acceptEdits"],
    ["bypassPermissions", "acceptEdits", "acceptEdits"], ["auto", "acceptEdits", "acceptEdits"],
    ["futureMode", "plan", "plan"], ["futureMode", "acceptEdits", "default"], ["acceptEdits", "futureMode", "default"],
  ]) assert.equal(sent({ harnessId: "claude-code", conversationModeId, harnessModeId })?.value, expected, `${conversationModeId} / ${harnessModeId}`)
})

test("the project's remembered mode follows the same rule, the conversation's own comes first, and the choice itself is kept", () => {
  const stored = permission("claude-code", "acceptEdits")
  assert.equal(sent({ harnessId: "claude-code", stored: permission("claude-code", "plan") })?.value, "plan")
  assert.equal(sent({ harnessId: "claude-code", stored })?.value, "default")
  assert.equal(sent({ harnessId: "claude-code", stored, conversationModeId: "plan" })?.value, "plan")
  assert.equal(sent({ harnessId: "claude-code", stored, entryPoint: "projectless-task" })?.value, HARNESS_DEFAULT)
  assert.equal(sent({ harnessId: "claude-code", stored: permission("claude-code", "bypassPermissions") })?.value, HARNESS_DEFAULT, "Full is never inherited")
  assert.equal(resolveWorkspaceNativePermissionPreferredProfileId({ harnessId: "claude-code", explicitlySelected: null, advertisedModeIds: null, stored, appStored: null, conversationModeId: null, entryPoint: "project" }), "acceptEdits")
})

test("nothing remembered, and the Coordinator's window, keep the CLI's own setting", () => {
  assert.equal(sent({ harnessId: "claude-code" })?.value, HARNESS_DEFAULT)
  assert.equal(sent({ harnessId: "claude-code", conversationModeId: HARNESS_DEFAULT })?.value, HARNESS_DEFAULT)
  assert.equal(sent({ harnessId: "claude-code", conversationModeId: "acceptEdits", coordinator: true })?.value, HARNESS_DEFAULT)
})

test("a wider mode picked in this session holds Send until it is confirmed", () => {
  for (const picked of [permission("codex", ":workspace"), permission("codex", ":danger-full-access"), permission("claude-code", "acceptEdits")]) {
    const held = sent({ harnessId: picked.contractId, explicitlySelected: picked })
    assert.equal(held, null)
    assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId: picked.contractId, permission: held, policyReady: false }), false)
  }
})
