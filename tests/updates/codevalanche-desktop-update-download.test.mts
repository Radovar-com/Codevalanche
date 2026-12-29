import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateTransferView,
  CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  isCodevalancheDesktopUpdateReadyToInstall,
  normalizeCodevalancheDesktopUpdateState,
} from "../../lib/desktop/codevalancheDesktopUpdateUiContract.ts"

// The transfer itself is proven in Rust: desktop/domains/updates/tests.
const VERSION = "0.1.99"

/**
 * W3-F1. The staging audit record and the wire once described the SAME finished
 * staging with two words. The Rust service's record and state are held equal by
 * `the_record_beside_the_installer_keeps_the_identity_of_the_signed_release`;
 * this is the word the interface waits for.
 */
test("the terminal wire status is the same word the staging audit record writes", () => {
  assert.equal(CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS, "ready_to_install")
  assert.equal(
    isCodevalancheDesktopUpdateReadyToInstall(CODEVALANCHE_DESKTOP_UPDATE_READY_TO_INSTALL_STATUS),
    true,
    "the published terminal status must read as ready to install",
  )
})

test("a cleanup that failed says so in the notice", () => {
  const view = buildCodevalancheDesktopUpdateTransferView({
    ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
    status: "recovery-required",
    failureCode: "update_clear_failed",
    latestVersion: VERSION,
  })
  assert.match(view.errorDetail, /could not be cleared/)
})

/**
 * The legacy spelling is still ACCEPTED — an older shell, or a state persisted
 * by one, must not read as "not ready" — while this build never emits it.
 */
test("the legacy downloaded spelling still reads as ready to install", () => {
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall("downloaded"), true)
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall("ready_to_install"), true)
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall("downloading"), false)
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall(null), false)
  // Both spellings normalize (never degrade to "idle") and both present the
  // same ready-to-install view, so a mixed-version pair cannot disagree.
  assert.equal(normalizeCodevalancheDesktopUpdateState({ status: "ready_to_install" }).status, "ready_to_install")
  assert.equal(normalizeCodevalancheDesktopUpdateState({ status: "downloaded" }).status, "downloaded")
  const view = (status: string) => buildCodevalancheDesktopUpdateTransferView({
    ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
    status: status as "downloaded",
    latestVersion: VERSION,
  })
  assert.deepEqual(view("ready_to_install"), view("downloaded"))
  assert.equal(view("ready_to_install").primaryAction, "install-restart")
})
