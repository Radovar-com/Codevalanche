/**
 * What the save indicator says.
 *
 * The wording is tested because the wording is the feature: a user is not told
 * "saved" about work that was not. (ui-1141, 9 Nov 2026: the wide recovery
 * view these cases also covered went with its panel; the one-line crash notice
 * is covered in codevalanche-recovery-notice.test.mts.)
 */
import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheSessionSaveIndicatorView } from "../../lib/codevalanche/recovery/sessionRecoveryViewModel.ts"
import { translateCodevalancheStudioMessage } from "../../lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_STUDIO_HARDCODED_COPY_LOCALE_KEYS } from "../../lib/localization/codevalancheStudioHardcodedCopyLocaleKeys.ts"

function status(overrides: Record<string, unknown> = {}) {
  return {
    state: "saved",
    lastSavedAt: "2026-08-24T10:05:00.000Z",
    lastError: null,
    conflictingWriterId: null,
    hasUnsavedWork: false,
    revision: 3,
    ...overrides,
  } as never
}

const shown = (view: ReturnType<typeof buildCodevalancheSessionSaveIndicatorView>) => [
  view.label ? translateCodevalancheStudioMessage(view.label) : "",
  ...view.detail.map((message) => translateCodevalancheStudioMessage(message)),
].join(" ")

test("healthy autosave renders NO passive chrome (owner decision 2026-08-26)", () => {
  // A ticking "Saved just now" read as a warning where none existed. Healthy
  // states are silent; only failure and conflict below keep a surface.
  for (const state of ["idle", "dirty", "saved"]) {
    const view = buildCodevalancheSessionSaveIndicatorView({ status: status({ state }) })
    assert.equal(view.label, null, state)
    assert.deepEqual(view.detail, [], state)
  }
})

test("a failed save says not saved and still reports the last one that worked", () => {
  const view = buildCodevalancheSessionSaveIndicatorView({
    status: status({ state: "save_failed", lastError: "EROFS: read-only file system", lastSavedAt: "2026-08-24T10:04:30.000Z", hasUnsavedWork: true }),
  })
  assert.deepEqual(view.label, { key: "studio.session.save.notSaved" })
  assert.equal(view.tone, "danger")
  assert.deepEqual(view.detail.map((message) => message.key), ["studio.session.save.failed", "studio.session.save.lastSaved"])
  assert.equal(typeof view.detail[1]?.values?.time, "string")
  assert.equal(view.showsRetry, true)
})

test("a failure with nothing ever saved says exactly that", () => {
  const view = buildCodevalancheSessionSaveIndicatorView({
    status: status({ state: "save_failed", lastError: "EIO", lastSavedAt: null, hasUnsavedWork: true }),
  })
  assert.deepEqual(view.detail.map((message) => message.key), ["studio.session.save.failed", "studio.session.save.nothingSaved"])
})

test("a full disk and a lost connection each get their own sentence", () => {
  const cause = (lastError: string) => buildCodevalancheSessionSaveIndicatorView({
    status: status({ state: "save_failed", lastError, hasUnsavedWork: true }),
  }).detail[0]?.key
  assert.equal(cause("ENOSPC: no space left on device"), "studio.session.save.diskFull")
  assert.equal(cause("TypeError: fetch failed"), "studio.session.save.connection")
  assert.equal(cause("connect ECONNREFUSED 127.0.0.1:3000"), "studio.session.save.connection")
})

/**
 * ui-1141 (9 Nov 2026): the indicator was English-only and printed the raw
 * error ("EROFS: ...") and the other writer's internal id ("Held by
 * window-b"). Every word is now a localized message; neither reaches the screen.
 */
test("no raw error or writer id reaches the screen, and every word is a localized key", () => {
  const conflict = buildCodevalancheSessionSaveIndicatorView({
    status: status({ state: "conflict", conflictingWriterId: "writer_7f3a9c", hasUnsavedWork: true }),
  })
  assert.equal(conflict.tone, "warning")
  assert.deepEqual(conflict.label, { key: "studio.session.save.openElsewhere" })
  assert.doesNotMatch(shown(conflict), /writer_7f3a9c/u)
  assert.match(shown(conflict), /another window/u)

  const failed = buildCodevalancheSessionSaveIndicatorView({
    status: status({ state: "save_failed", lastError: "EROFS: read-only file system, open 'C:/Users/x/session.json'", hasUnsavedWork: true }),
  })
  assert.doesNotMatch(shown(failed), /EROFS|session\.json|C:\//u)
  for (const message of [conflict.label!, failed.label!, ...failed.detail]) {
    assert.ok((CODEVALANCHE_STUDIO_HARDCODED_COPY_LOCALE_KEYS as readonly string[]).includes(message.key), message.key)
  }
})
