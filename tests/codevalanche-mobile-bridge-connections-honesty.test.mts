/**
 * Settings ▸ Connections and the sidebar phone button say only what the bridge
 * can vouch for (audit B: D13, D14, D15).
 *
 *  - "Phone connected" meant "a phone is paired and the bridge is up", so a
 *    phone switched off for weeks stayed green; and access that was simply off
 *    showed a permanent amber warning.
 *  - Raw bridge codes reached the card ("…: registry_unreadable", "…: unknown").
 *  - Every normal start flashed "…if it persists, reinstall Codevalanche",
 *    because the shell reports `pairing: "requires_tls"` for every state that
 *    is not a running bridge.
 *
 * The rules live in `lib/desktop/codevalancheDesktopMobileBridge.ts`, which the
 * section and the sidebar both read; they are exercised here directly. The
 * rendered card is covered by tests/codevalanche-connections-section-mounted.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import * as bridge from "../lib/desktop/codevalancheDesktopMobileBridge.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../lib/localization/bundles/enSettings.ts"

const NOW = 1_800_000_000_000
const READY = { ok: true, status: "ready", accessEnabled: true, deviceCount: 1, pairing: "available" as const }

test("the phone button tells access off, nothing paired, paired-but-away and connected-now apart", () => {
  const presence = (bridge as Record<string, unknown>).readCodevalancheMobilePhonePresence as
    | ((state: unknown, devices: unknown, now: number) => string)
    | undefined
  assert.equal(typeof presence, "function", "there is no presence rule; paired still reads as connected")
  assert.equal(presence!({ ok: true, status: "disabled", accessEnabled: false, deviceCount: 1 }, null, NOW), "off")
  assert.equal(presence!({ ...READY, deviceCount: 0 }, [], NOW), "not-paired")
  assert.equal(presence!(null, null, NOW), "not-paired")
  // Paired, bridge up, but the phone has not spoken for ten minutes.
  assert.equal(presence!(READY, [{ lastSeenAt: NOW - 10 * 60_000 }], NOW), "paired")
  // Heard from within the window: an open app long-polls every 25 s at most.
  assert.equal(presence!(READY, [{ lastSeenAt: NOW - 20_000 }], NOW), "online")
  assert.equal(presence!(READY, null, NOW), "paired", "no device list is no evidence of presence")
  assert.ok(bridge.CODEVALANCHE_MOBILE_ONLINE_WINDOW_MS > 25_000)
})

test("a listed device is 'connected now' only on a running bridge and within the window", () => {
  assert.equal(bridge.isCodevalancheMobileDeviceOnline({ lastSeenAt: NOW - 1_000 }, READY, NOW), true)
  assert.equal(bridge.isCodevalancheMobileDeviceOnline({ lastSeenAt: NOW - 1_000 }, { ...READY, status: "starting" }, NOW), false)
  assert.equal(bridge.isCodevalancheMobileDeviceOnline({ lastSeenAt: NOW - 5 * 60_000 }, READY, NOW), false)
})

test("a paired phone's platform is read from its name only when the name says it, never guessed", () => {
  // Owner 12 Oct: without a platform from the bridge the icon reads the name.
  const platformOf = bridge.resolveCodevalancheMobileDevicePlatform
  assert.equal(platformOf("Android · Codevalanche Mobile"), "android")
  assert.equal(platformOf("Pixel 8 (android)"), "android")
  assert.equal(platformOf("Owner iPhone"), "ios")
  assert.equal(platformOf("iPad Pro"), "ios")
  assert.equal(platformOf("iOS 26"), "ios")
  assert.equal(platformOf("iPhoneの電話"), "ios")
  // Neither, or both: the plain phone, not a guess from a model name.
  assert.equal(platformOf("New phone"), "unknown")
  assert.equal(platformOf("unnamed device"), "unknown")
  assert.equal(platformOf("Galaxy S24"), "unknown")
  assert.equal(platformOf("Android and iPhone test rig"), "unknown")
  // Whole words only: a word that merely contains the letters is no evidence.
  assert.equal(platformOf("Androids Inc"), "unknown")
  assert.equal(platformOf("Bios lab"), "unknown")
  assert.equal(platformOf(""), "unknown")
})

test("a paired phone's real platform from the bridge wins over its name, and only a known one counts", () => {
  // Owner 12 Oct: the bridge lists "android" or "ios" when the phone's own
  // client or push registration said so; the name is the fallback.
  const platformOf = bridge.resolveCodevalancheMobileDevicePlatform as (name: string, platform?: unknown) => string
  assert.equal(platformOf("New phone", "android"), "android")
  assert.equal(platformOf("Owner iPhone", "android"), "android", "the phone's own word beats its name")
  assert.equal(platformOf("Android · Pixel 8", "ios"), "ios")
  // Anything else is no evidence: the name decides as before.
  assert.equal(platformOf("Owner iPhone", "windows"), "ios")
  assert.equal(platformOf("Owner iPhone", "Android"), "ios", "the bridge speaks lowercase only")
  assert.equal(platformOf("New phone", null), "unknown")
  assert.equal(platformOf("New phone", undefined), "unknown")
  assert.equal(platformOf("New phone", "unknown"), "unknown")
  assert.equal(platformOf("New phone", 1), "unknown")
})

test("the 'no device identity' remedy is shown for a running bridge that cannot pair, never during a start", () => {
  const show = (bridge as Record<string, unknown>).shouldShowCodevalancheMobilePairingIdentityRemedy as
    | ((state: unknown) => boolean)
    | undefined
  assert.equal(typeof show, "function")
  // Exactly the state a normal start reports for a few seconds.
  assert.equal(show!({ ok: true, status: "starting", accessEnabled: true, pairing: "requires_tls" }), false)
  assert.equal(show!({ ok: false, status: "error", accessEnabled: true, pairing: "requires_tls", error: "unknown" }), false)
  assert.equal(show!({ ok: true, status: "disabled", accessEnabled: false, pairing: "requires_tls" }), false)
  assert.equal(show!({ ok: true, status: "ready", accessEnabled: true, pairing: "requires_tls" }), true)
  assert.equal(show!({ ok: true, status: "ready", accessEnabled: true, pairing: "available" }), false)
})

test("every bridge failure becomes a plain sentence, and no code is ever the sentence", () => {
  const resolve = (bridge as Record<string, unknown>).resolveCodevalancheMobileBridgeErrorKey as
    | ((code: string | null | undefined, context: string) => string)
    | undefined
  assert.equal(typeof resolve, "function")
  const english = (key: string) => {
    const message = CODEVALANCHE_SETTINGS_MESSAGES_EN[key]
    assert.equal(typeof message, "string", `${key} has no English copy`)
    return message as string
  }
  const cases: Array<[string | null, string]> = [
    ["revoke_failed", "revoke"],
    ["device_not_found", "revoke"],
    ["registry_unreadable", "list"],
    ["device_list_failed", "list"],
    [null, "pairing"],
    ["lan_pairing_no_network", "pairing"],
    ["unknown", "bridge"],
    ["some_future_code", "bridge"],
    ["access_settings_persist_failed", "access"],
  ]
  for (const [code, context] of cases) {
    const sentence = english(resolve!(code, context))
    assert.doesNotMatch(sentence, /\{error\}/u, `${code}/${context} would print a code`)
    if (code) assert.equal(sentence.includes(code), false, `${code} reaches the screen`)
    assert.match(sentence, /[.!?]$/u, `${code}/${context} is not a sentence: ${sentence}`)
  }
  assert.match(english(resolve!("device_not_found", "revoke")), /no longer paired/u)
})

test("the Connections card no longer pastes a code after a sentence", () => {
  const source = readFileSync(path.join(import.meta.dirname, "..", "app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection.tsx"), "utf8")
  for (const raw of [
    "settings.connections.couldNotChangePhoneWrites\")}{\" \"}{writesError}",
    "settings.connections.deviceListFailed\", { error",
    "settings.connections.error.couldNotOpenPairing",
    "state?.error ? `: ${state.error}`",
    "\"settings.connections.deviceUpdateFailed\")}{\" \"}{deviceError}",
  ]) {
    assert.equal(source.includes(raw), false, `the card still renders a raw code: ${raw}`)
  }
})

test("Devices: a relative time that opens with a capital is lower-cased after 'Last seen'", () => {
  assert.equal(bridge.formatCodevalancheMobileDeviceLastSeen("Vor 1 Stunde"), "vor 1 Stunde")
  assert.equal(bridge.formatCodevalancheMobileDeviceLastSeen("Hace 2 horas"), "hace 2 horas")
  assert.equal(bridge.formatCodevalancheMobileDeviceLastSeen("2 minutes ago"), "2 minutes ago")
  assert.equal(bridge.formatCodevalancheMobileDeviceLastSeen("1時間前"), "1時間前")
  assert.equal(bridge.formatCodevalancheMobileDeviceLastSeen(""), "")
})
