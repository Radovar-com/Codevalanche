import assert from "node:assert/strict"
import test from "node:test"
import {
  codexDeviceChallenge,
  shouldPollCodevalancheDesktopCodexAuthAction,
} from "../../app/studio/_components/codevalancheStudioSettingsCodexHelpers.ts"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettingsMessage,
} from "../../lib/localization/codevalancheSettingsLocalization.ts"

test("the device notice displays the one-time code and only the official destination", () => {
  const authUrl = "https://auth.openai.com/codex/device"
  const userCode = "ABCD-12345"
  const challenge = codexDeviceChallenge({ authUrl, userCode })
  assert.ok(challenge)
  const notice = translateCodevalancheSettingsMessage(
    createCodevalancheSettingsMessage("settings.dialog.codexDeviceInstructions", challenge),
  )
  assert.ok(notice.includes(authUrl))
  assert.ok(notice.includes(userCode))
  assert.ok(shouldPollCodevalancheDesktopCodexAuthAction("codex_device_login"))
  assert.equal(codexDeviceChallenge({ authUrl }), null)
  assert.equal(codexDeviceChallenge({ authUrl, userCode: "ABCD-12" }), null)
  assert.equal(codexDeviceChallenge({ authUrl: authUrl + "?extra=1", userCode }), null)
  assert.equal(codexDeviceChallenge({ authUrl: "https://example.invalid/", userCode }), null)
})
