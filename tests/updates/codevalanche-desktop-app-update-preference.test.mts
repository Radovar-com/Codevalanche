import assert from "node:assert/strict"
import test from "node:test"

import {
  createDefaultCodevalancheDesktopSettings,
  exportCodevalancheDesktopSettingsForBackup,
  mergeCodevalancheDesktopSettingsBackup,
  parseCodevalancheDesktopSettingsBackup,
  redactCodevalancheDesktopSettings,
  validateCodevalancheDesktopSettings,
  type CodevalancheDesktopSettings,
} from "../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY,
  EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE,
  applyCodevalancheDesktopSettingsRestorePlan,
  buildCodevalancheDesktopSettingsRestorePlan,
  type CodevalancheDesktopSettingsRestoreScope,
} from "../../lib/desktop/codevalancheDesktopSettingsRestoreDefaults.ts"
import { DEFAULT_CODEVALANCHE_THEME_STATE } from "../../lib/ui/theme-state.ts"
import { EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP } from "../../lib/ui/keyboard-keymap.ts"
import { CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES } from "../../lib/ui/activity-inbox-preferences.ts"

type UpdateModule = typeof import("../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts")
const updateModule = await import("../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts")
  .catch(() => null) as UpdateModule | null

/**
 * Owner, 10 Oct 2026: application updates download automatically and install
 * when the person quits, ON by default — for existing profiles too. A legacy
 * `false` was only the old default, so it is flipped to on exactly once; this
 * persisted marker is what makes a later explicit "off" stick. The literal is
 * pinned: changing it would flip every profile that turned updates off.
 */
const MIGRATION = "default-on-2026-10-10"

/** A pre-10-Oct profile: the update block as it was written, with no marker. */
function withAutomaticDownload(value: unknown): CodevalancheDesktopSettings {
  return {
    ...createDefaultCodevalancheDesktopSettings(),
    updates: { automaticDownload: value } as never,
  }
}

/** A profile saved after the one-time flip: the person's own choice. */
function withChosenAutomaticDownload(value: boolean): CodevalancheDesktopSettings {
  return {
    ...createDefaultCodevalancheDesktopSettings(),
    updates: { automaticDownload: value, automaticDownloadMigration: MIGRATION } as never,
  }
}

function restoreScope(settings: CodevalancheDesktopSettings): CodevalancheDesktopSettingsRestoreScope {
  return {
    desktopSettings: settings,
    appearance: DEFAULT_CODEVALANCHE_THEME_STATE,
    shortcuts: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
    voice: { enginePreference: "auto" },
    import: { autosyncEnabled: false },
    activityInbox: CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES,
  }
}

test("owner, 10 Oct 2026: a new profile downloads application updates automatically", () => {
  const settings = createDefaultCodevalancheDesktopSettings() as CodevalancheDesktopSettings & {
    updates?: { automaticDownload?: unknown }
  }
  assert.deepEqual(settings.updates, { automaticDownload: true, automaticDownloadMigration: MIGRATION })
})

test("owner, 10 Oct 2026: a legacy profile's false is flipped to on once, and the flip is marked", () => {
  assert.ok(updateModule, "the automatic-update preference normalizer is missing")
  if (!updateModule) return
  const migrated = updateModule.normalizeCodevalancheDesktopUpdateSettings({ automaticDownload: false })
  assert.deepEqual(migrated, { automaticDownload: true, automaticDownloadMigration: MIGRATION })
  // Once marked, reading it again is the same answer: the flip happens once.
  assert.deepEqual(updateModule.normalizeCodevalancheDesktopUpdateSettings(migrated), migrated)
  // The marker is what reaches settings.json on the next save of any setting.
  const exported = exportCodevalancheDesktopSettingsForBackup(withAutomaticDownload(false))
  assert.match(exported, /"automaticDownloadMigration": ?"default-on-2026-10-10"/u)
  const reloaded = parseCodevalancheDesktopSettingsBackup(exported)
  assert.deepEqual((reloaded.settings as CodevalancheDesktopSettings & { updates?: unknown })?.updates, {
    automaticDownload: true,
    automaticDownloadMigration: MIGRATION,
  })
})

test("owner, 10 Oct 2026: an explicit off after the flip stays off", () => {
  assert.ok(updateModule, "the automatic-update preference normalizer is missing")
  if (!updateModule) return
  const off = updateModule.normalizeCodevalancheDesktopUpdateSettings({
    automaticDownload: false,
    automaticDownloadMigration: MIGRATION,
  })
  assert.deepEqual(off, { automaticDownload: false, automaticDownloadMigration: MIGRATION })
  // The switch's own write carries the marker, so the person's off is never re-flipped.
  assert.deepEqual(updateModule.createCodevalancheDesktopUpdateSettings(false), off)
  // Through a save (PUT merge), a reload of settings.json, and a later client save that omits updates.
  const saved = mergeCodevalancheDesktopSettingsBackup(withAutomaticDownload(false), withChosenAutomaticDownload(false))
  assert.deepEqual((saved as CodevalancheDesktopSettings & { updates?: unknown }).updates, off)
  const reloaded = parseCodevalancheDesktopSettingsBackup(exportCodevalancheDesktopSettingsForBackup(saved))
  assert.deepEqual((reloaded.settings as CodevalancheDesktopSettings & { updates?: unknown })?.updates, off)
  const olderClient = { ...createDefaultCodevalancheDesktopSettings() } as CodevalancheDesktopSettings & Record<string, unknown>
  delete olderClient.updates
  const later = mergeCodevalancheDesktopSettingsBackup(reloaded.settings!, olderClient)
  assert.deepEqual((later as CodevalancheDesktopSettings & { updates?: unknown }).updates, off)
})

test("legacy settings with no update block normalize automatic download to on (owner, 10 Oct 2026)", () => {
  assert.ok(updateModule, "the automatic-update preference normalizer is missing")
  if (!updateModule) return
  assert.deepEqual(updateModule.normalizeCodevalancheDesktopUpdateSettings(undefined), {
    automaticDownload: true,
    automaticDownloadMigration: MIGRATION,
  })
})

test("malformed update preference members never reject the settings file; only a marked block is a choice", () => {
  assert.ok(updateModule, "the automatic-update preference normalizer is missing")
  if (!updateModule) return
  // Unmarked input is a pre-10-Oct profile: it takes the new default (owner, 10 Oct 2026).
  for (const malformed of [null, [], "yes", 1, { automaticDownload: "yes" }, { automaticDownload: 1 }]) {
    assert.deepEqual(updateModule.normalizeCodevalancheDesktopUpdateSettings(malformed), {
      automaticDownload: true,
      automaticDownloadMigration: MIGRATION,
    })
  }
  // A marked block is the person's choice; anything but true reads as off.
  for (const malformed of ["yes", 1, null]) {
    assert.deepEqual(
      updateModule.normalizeCodevalancheDesktopUpdateSettings({ automaticDownload: malformed, automaticDownloadMigration: MIGRATION }),
      { automaticDownload: false, automaticDownloadMigration: MIGRATION },
    )
  }
  // An unknown marker is not this migration's marker.
  assert.deepEqual(
    updateModule.normalizeCodevalancheDesktopUpdateSettings({ automaticDownload: false, automaticDownloadMigration: "something-else" }),
    { automaticDownload: true, automaticDownloadMigration: MIGRATION },
  )
  assert.deepEqual(validateCodevalancheDesktopSettings(withAutomaticDownload("yes")), { valid: true })
})

test("the safe settings projection carries explicit automatic-download consent", () => {
  const projected = redactCodevalancheDesktopSettings(withChosenAutomaticDownload(true)) as CodevalancheDesktopSettings & {
    updates?: { automaticDownload?: unknown }
  }
  assert.deepEqual(projected.updates, { automaticDownload: true, automaticDownloadMigration: MIGRATION })
})

test("automatic-download consent survives an export and import round trip", () => {
  const exported = exportCodevalancheDesktopSettingsForBackup(withChosenAutomaticDownload(true))
  const parsed = parseCodevalancheDesktopSettingsBackup(exported)
  assert.equal(parsed.ok, true)
  assert.deepEqual((parsed.settings as CodevalancheDesktopSettings & { updates?: unknown })?.updates, {
    automaticDownload: true,
    automaticDownloadMigration: MIGRATION,
  })
})

test("an older client save that omits updates preserves existing consent", () => {
  const current = withChosenAutomaticDownload(true)
  const olderClient = { ...createDefaultCodevalancheDesktopSettings() } as CodevalancheDesktopSettings & Record<string, unknown>
  delete olderClient.updates
  const merged = mergeCodevalancheDesktopSettingsBackup(current, olderClient) as CodevalancheDesktopSettings & {
    updates?: unknown
  }
  assert.deepEqual(merged.updates, { automaticDownload: true, automaticDownloadMigration: MIGRATION })
})

test("an explicit off value overrides prior consent", () => {
  const merged = mergeCodevalancheDesktopSettingsBackup(
    withChosenAutomaticDownload(true),
    withChosenAutomaticDownload(false),
  ) as CodevalancheDesktopSettings & { updates?: unknown }
  assert.deepEqual(merged.updates, { automaticDownload: false, automaticDownloadMigration: MIGRATION })
})

test("About owns exactly the automatic application-update download preference", () => {
  const ownership = CODEVALANCHE_DESKTOP_SETTINGS_RESTORE_REGISTRY.about
  assert.equal(ownership.kind, "keys")
  if (ownership.kind !== "keys") return
  assert.deepEqual(ownership.keys.map((key) => key.id), ["updates.automaticDownload"])
})

test("restoring About turns automatic updates back on (owner, 10 Oct 2026) and changes nothing else", () => {
  const before = withChosenAutomaticDownload(false)
  const scope = restoreScope(before)
  const plan = buildCodevalancheDesktopSettingsRestorePlan({
    section: "about",
    scope,
    evidence: EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE,
  })
  assert.deepEqual(plan.changes.map((change) => change.keyId), ["updates.automaticDownload"])
  const applied = applyCodevalancheDesktopSettingsRestorePlan({
    scope,
    plan,
    evidence: EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE,
  })
  assert.equal(applied.ok, true)
  if (!applied.ok) return
  assert.deepEqual((applied.scope.desktopSettings as CodevalancheDesktopSettings & { updates?: unknown }).updates, {
    automaticDownload: true,
    automaticDownloadMigration: MIGRATION,
  })
  const { updates: _beforeUpdates, ...beforeRest } = before as CodevalancheDesktopSettings & Record<string, unknown>
  const { updates: _afterUpdates, ...afterRest } = applied.scope.desktopSettings as CodevalancheDesktopSettings & Record<string, unknown>
  assert.deepEqual(afterRest, beforeRest)
})

test("restoring About and the About switch keep every other field of the updates block", () => {
  // Other lanes keep their own preferences in the same block (the CLI lane:
  // `automaticCliUpdates`); writing this one choice must not erase them.
  const before = {
    ...createDefaultCodevalancheDesktopSettings(),
    updates: { automaticDownload: false, automaticDownloadMigration: MIGRATION, automaticCliUpdates: false } as never,
  } as CodevalancheDesktopSettings
  const scope = restoreScope(before)
  const plan = buildCodevalancheDesktopSettingsRestorePlan({
    section: "about",
    scope,
    evidence: EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE,
  })
  const applied = applyCodevalancheDesktopSettingsRestorePlan({
    scope,
    plan,
    evidence: EMPTY_CODEVALANCHE_DESKTOP_SETTINGS_DEFAULTS_EVIDENCE,
  })
  assert.equal(applied.ok, true)
  if (!applied.ok) return
  assert.deepEqual((applied.scope.desktopSettings as CodevalancheDesktopSettings & { updates?: unknown }).updates, {
    automaticDownload: true,
    automaticDownloadMigration: MIGRATION,
    automaticCliUpdates: false,
  })
  assert.ok(updateModule, "the automatic-update preference module is missing")
  if (!updateModule) return
  const create = updateModule.createCodevalancheDesktopUpdateSettings as (automaticDownload: boolean, current?: unknown) => unknown
  assert.deepEqual(create(false, { automaticDownload: true, automaticCliUpdates: false }), {
    automaticDownload: false,
    automaticDownloadMigration: MIGRATION,
    automaticCliUpdates: false,
  })
})

test("automatic update work does nothing without consent", async () => {
  assert.ok(updateModule, "the automatic-update runner is missing")
  if (!updateModule) return
  const actions: string[] = []
  const result = await updateModule.runCodevalancheDesktopAutomaticUpdateDownload({
    enabled: false,
    readState: async () => ({ status: "available", enabled: true, latestVersion: "1.2.3" }),
    sendCommand: async (action) => {
      actions.push(action)
      return { ok: true, state: { status: "available", enabled: true, latestVersion: "1.2.3" } }
    },
  })
  assert.deepEqual(result, { outcome: "disabled" })
  assert.deepEqual(actions, [])
})

test("unavailable delivery is reported honestly and never replaced with a placeholder action", async () => {
  assert.ok(updateModule, "the automatic-update runner is missing")
  if (!updateModule) return
  const actions: string[] = []
  const result = await updateModule.runCodevalancheDesktopAutomaticUpdateDownload({
    enabled: true,
    readState: async () => ({ status: "idle", enabled: false, latestVersion: "" }),
    sendCommand: async (action) => {
      actions.push(action)
      return { ok: false, error: "unexpected", state: { status: "idle", enabled: false, latestVersion: "" } }
    },
  })
  assert.deepEqual(result, { outcome: "unavailable", reason: "update_delivery_not_configured" })
  assert.deepEqual(actions, [])
})

test("consented automatic work uses only the authorized check then verified download route", async () => {
  assert.ok(updateModule, "the automatic-update runner is missing")
  if (!updateModule) return
  const actions: string[] = []
  const result = await updateModule.runCodevalancheDesktopAutomaticUpdateDownload({
    enabled: true,
    readState: async () => ({ status: "idle", enabled: true, latestVersion: "" }),
    sendCommand: async (action) => {
      actions.push(action)
      return action === "check"
        ? { ok: true, state: { status: "available", enabled: true, latestVersion: "1.2.3" } }
        : { ok: true, state: { status: "downloading", enabled: true, latestVersion: "1.2.3" } }
    },
  })
  assert.deepEqual(result, { outcome: "download_started", version: "1.2.3" })
  assert.deepEqual(actions, ["check", "download"])
})

test("a refused or empty authorized check never starts a download", async () => {
  assert.ok(updateModule, "the automatic-update runner is missing")
  if (!updateModule) return
  for (const checked of [
    { ok: false, error: "update_signer_identity_mismatch", state: { status: "failed", enabled: true, latestVersion: "" } },
    { ok: true, state: { status: "up-to-date", enabled: true, latestVersion: "1.2.2" } },
    { ok: true, state: { status: "available", enabled: true, latestVersion: "" } },
  ]) {
    const actions: string[] = []
    const result = await updateModule.runCodevalancheDesktopAutomaticUpdateDownload({
      enabled: true,
      readState: async () => ({ status: "idle", enabled: true, latestVersion: "" }),
      sendCommand: async (action) => {
        actions.push(action)
        return checked as never
      },
    })
    assert.notEqual(result.outcome, "download_started")
    assert.deepEqual(actions, ["check"])
  }
})
