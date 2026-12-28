import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheFeatureFlagsSnapshot } from "../../lib/desktop/codevalancheFeatureFlags.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  fetchCodevalancheDesktopSettings, resetCodevalancheDesktopSettingsRevisionForTesting,
  restoreCodevalancheDesktopDamagedSettings,
} from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import {
  confirmsStudioSidebarSave, createEmptyStudioAppUiStateDocument, readStudioAppUiStateReply, readStudioDraftsReply,
} from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  NativeAppState, NativeDrafts, NativeFlags, NativeSettings, restoreSettingsAction,
} from "../../lib/generated/contracts/workspace-routes/studio-configuration.ts"

test("flags retain old defaults but never infer the effective boolean", () => {
  const legacy = { flags: { phoneCompanion: { enabled: false, source: "future" } } }
  assert.equal(NativeFlags.safeParse(legacy).success, false)
  const flag = readCodevalancheFeatureFlagsSnapshot(legacy)?.phoneCompanion
  assert.equal(flag?.enabled, false)
  assert.equal(flag?.source, "default")
  assert.equal(flag?.localChoice, null)
  assert.equal(flag?.remotelyDisabled, false)
  assert.ok(Object.isFrozen(flag))
  assert.equal(readCodevalancheFeatureFlagsSnapshot({ flags: { phoneCompanion: { enabled: 1 } } }), null)
  const remote = { enabled: false, localChoice: true, defaultEnabled: true, remotelyDisabled: true, source: "remote" }
  const reply = { ok: true, flags: { phoneCompanion: remote } }
  assert.equal(NativeFlags.safeParse(reply).success, true)
  assert.deepEqual(readCodevalancheFeatureFlagsSnapshot(reply)?.phoneCompanion, remote)
})

test("Studio reads reject contradictory envelopes and preserve historical partial sidebar replies", () => {
  const studioUiState = createEmptyStudioAppUiStateDocument({ tenantId: "t", userId: "u", now: "2026-01-01T00:00:00Z" })
  const reply = { ok: true, studioUiState }
  assert.equal(NativeAppState.safeParse(reply).success, true)
  assert.deepEqual(readStudioAppUiStateReply(reply), studioUiState)
  assert.equal(readStudioAppUiStateReply({ ...reply, error: "failed" }), null)
  assert.equal(confirmsStudioSidebarSave({ ok: true, studioUiState: { sidebarOrganizerState: null } }, null), true)
})

test("draft reads distinguish omitted and cleared revisions and keep readable neighbors", () => {
  const composerDrafts = { old: null, current: { body: "text" } }
  const legacy = { ok: true, composerDrafts, waitingEditMove: false }
  assert.equal(NativeDrafts.safeParse(legacy).success, false)
  const old = readStudioDraftsReply(legacy, "a")
  assert.ok(old)
  assert.equal(Object.hasOwn(old, "draftRevision"), false)
  assert.deepEqual(old.composerDrafts, composerDrafts)
  const cleared = { ok: true, workspaceId: "a", composerDrafts, draftRevision: null, waitingEditMoved: true }
  assert.equal(NativeDrafts.safeParse(cleared).success, true)
  assert.equal(readStudioDraftsReply(cleared, "a")?.draftRevision, null)
  assert.equal(readStudioDraftsReply(cleared, "b"), null)
  assert.equal(readStudioDraftsReply({ ...cleared, code: "failure" }, "a"), null)
  assert.equal(readStudioDraftsReply({ ...cleared, draftRevision: false }, "a"), null)
})

test("Settings keeps older payloads, damaged HTTP 200 and short POST rejection distinct", async t => {
  resetCodevalancheDesktopSettingsRevisionForTesting()
  t.after(resetCodevalancheDesktopSettingsRevisionForTesting)
  const read = (body: unknown) => fetchCodevalancheDesktopSettings(
    async () => ({ ok: true, status: 200, json: async () => body }), { attempts: 1 })
  const legacy = { ok: true, settings: createDefaultCodevalancheDesktopSettings(), revision: "r", writable: true }
  assert.equal((await read(legacy)).revision, "r")
  const damaged = { ...legacy, statusCode: 200, error: "settings_document_invalid", loadState: "invalid_file",
    settingsAuthority: {}, settingsPath: null, source: "default", providerReadiness: [] }
  assert.equal(NativeSettings.safeParse(damaged).success, true)
  const result = await read(damaged)
  assert.equal(result.ok, false)
  assert.equal(result.writable, false)
  let action: unknown
  const refused = await restoreCodevalancheDesktopDamagedSettings(async (_, init) => {
    action = JSON.parse(init?.body ?? "null")
    return { ok: false, status: 400, json: async () => ({ ok: false, error: "invalid_codevalanche_desktop_settings_action" }) }
  })
  assert.deepEqual(action, { action: restoreSettingsAction })
  assert.equal(refused.ok, false)
  assert.equal(refused.error, "invalid_codevalanche_desktop_settings_action")
})
