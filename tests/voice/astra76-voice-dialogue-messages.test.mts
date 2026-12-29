import "../_helpers/repair-r09/L2/_loader/register.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { readVoiceSettings } from "../../lib/generated/contracts/workspace-routes/settings-reads.ts"
import assert from "node:assert/strict"
import test from "node:test"

import { HookFixture, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { translateCodevalancheSettingsMessage } from "../../lib/localization/codevalancheSettingsLocalization.ts"
import { buildCodevalancheVoiceVariantRows, codevalancheVoiceEngineActions, createCodevalancheVoiceEngineFailureMessage, shouldPollCodevalancheVoiceEngine } from "../../app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts"
import { normalizeCodevalancheDesktopVoiceSettings } from "../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"
import { CODEVALANCHE_VOICE_MODEL_VARIANTS } from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { codevalancheRouteFetch, requestCodevalancheRoute } from "../../lib/client-runtime/codevalancheRouteRequest.ts"

// The 1.1.0 line removed the Claude-only voice dialogue layer and its hook
// (useCodevalancheVoiceDialogue); its refusal tests went with it.
const raw = "voice_dialogue_unknown_failure /Users/Private/dialogue.txt token=sk-private-voice-secret"

async function withFetch(reply: typeof fetch, run: () => Promise<void>) {
  const previous = globalThis.fetch
  globalThis.fetch = reply
  try { await run() } finally { globalThis.fetch = previous }
}

test("speech engine failures never interpolate arbitrary service text into Settings", () => {
  const english = createCodevalancheTranslator("en")
  for (const [status, message, code] of [
    [500, raw, "CV-VOICE-E99"], [404, "HTTP backend missing", "CV-VOICE-E99"], [null, "Failed to fetch", "CV-VOICE-E01"],
  ] as const) {
    const shown = translateCodevalancheSettingsMessage(createCodevalancheVoiceEngineFailureMessage({ status, message }), english)
    assert.doesNotMatch(shown, /Private|sk-private|voice_dialogue_unknown|HTTP backend|Failed to fetch/u)
    assert.match(shown, new RegExp(code, "u"))
  }
})

function engineFixture() {
  return new HookFixture().load("app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx",
    ["CodevalancheDesktopSettingsVoiceSection", "findSecretProvider", "buildCodevalancheVoiceAction"], {
      readVoiceSettings,
      normalizeCodevalancheDesktopVoiceSettings, shouldPollCodevalancheVoiceEngine, createCodevalancheVoiceEngineFailureMessage,
      // 5 Dec 2026 (P18): the section asks through the route client with a limit.
      requestCodevalancheRoute,
      codevalancheVoiceEngineActions,
      CODEVALANCHE_VOICE_ENGINE_ENDPOINT: "/voice-engine", CODEVALANCHE_VOICE_POLL_INTERVAL_MS: 5000,
      CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT: "voice-destinations",
      CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID: "voice-mode", CODEVALANCHE_DESKTOP_SECRET_PROVIDERS: [],
      useCodevalancheDesktopApiKeys: () => ({ status: "ready", refs: [], refresh: async () => {}, markEncryptionUnavailable() {} }),
      findCodevalancheDesktopApiKeyRef: () => null, useCodevalancheVoiceSystemVoices: () => [], useCodevalancheKeymap: () => ({}),
      resolveCodevalancheKeyboardPlatform: () => "other", listCodevalancheKeyboardShortcuts: () => [],
      CodevalancheDesktopSettingsVoiceSectionView: "VoiceView", CodevalancheNaturalVoicePanel: "NaturalVoice",
    })
}

// The status the native engine answers each refusal with (`refusal` in codevalanche-conversations/src/voice/engine.rs).
const REFUSAL_STATUS: Record<string, number> = {
  "unknown-model": 404, "not-installed": 404, "digest-uncaptured": 409, "install-busy": 409, canceled: 409,
  "engine-busy": 409, "insufficient-disk-space": 507, "engine-unavailable": 503,
}
const statusForCodevalancheVoiceInstallRefusal = (reason: string) => REFUSAL_STATUS[reason] ?? 500

for (const [reason, suffix] of [
  ["not-installed", "E03"], ["unknown-model", "E04"], ["engine-unavailable", "E02"],
  ["engine-busy", "E05"], ["install-busy", "E05"], ["digest-uncaptured", "E06"],
  ["insufficient-disk-space", "E07"], ["disk-space-unknown", "E08"],
  ["digest-mismatch", "E09"], ["size-mismatch", "E09"], ["artifact-invalid", "E09"], ["staging-invalid", "E09"],
  ["transfer-failed", "E10"], ["engine-start-failed", "E11"], ["canceled", "E12"],
] as const) {
  test(`engine POST preserves the real ${statusForCodevalancheVoiceInstallRefusal(reason)} ${reason} refusal as its own safe cause`, async () => {
    const previousWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = { setInterval: () => 0, clearInterval() {}, dispatchEvent() {} }
    await withFetch((async (_url, init) => init?.method === "POST"
      ? Response.json({ ok: false, reason, error: raw }, { status: statusForCodevalancheVoiceInstallRefusal(reason) })
      : Response.json({ ok: true, variants: [], installed: [], jobs: [], available: false, engineLabel: null, engineKind: null, unavailableReason: null, activeModelId: null, providerRouteAvailable: false, cloudKeys: { groq: false, openai: false } })) as typeof fetch, async () => {
      const h = engineFixture()
      try {
        h.render({ voiceSettings: { route: "local" }, canSaveVoiceSettings: true }); await settle(); h.render()
        h.tree.props.onOffer("activate", "fixture-engine"); await settle(); h.render()
        assert.ok(h.tree.props.error, "the completed production POST must set its error notice")
        const shown = translateCodevalancheSettingsMessage(h.tree.props.error, createCodevalancheTranslator("en"))
        assert.doesNotMatch(shown, /Private|sk-private|voice_dialogue_unknown/u)
        assert.match(shown, new RegExp(`CV-VOICE-${suffix}`, "u"))
        if (reason !== "engine-unavailable") assert.doesNotMatch(shown, /not available in this build|reinstall Codevalanche/u)
      } finally { h.unmount() }
    }).finally(() => { (globalThis as { window?: unknown }).window = previousWindow })
  })
}

test("failed background download rows hide raw paths and stacks while preserving resume/retry controls", () => {
  const variant = { ...CODEVALANCHE_VOICE_MODEL_VARIANTS[0]!, digestStatus: "captured" as const, sha256: "0".repeat(64) }
  for (const resumable of [true, false]) {
    for (const [error, suffix] of [[`${raw}\n    at download (/Users/Private/engine.ts:18:4)`, "E99"], ["insufficient-disk-space", "E07"], ["Connection reset.", "E10"]] as const) {
      const [row] = buildCodevalancheVoiceVariantRows({ variants: [variant], installed: [], activeModelId: null, jobs: [{
        modelId: variant.id, phase: "failed", receivedBytes: 100, totalBytes: variant.sizeBytes,
        percent: 0, bytesPerSecond: null, etaSeconds: null, error, resumable,
      }] })
      assert.ok(row?.errorMessage)
      assert.doesNotMatch(row.errorMessage, /Private|sk-private|voice_dialogue_unknown|at download|insufficient-disk-space/u)
      assert.match(row.errorMessage, new RegExp(`CV-VOICE-${suffix}`, "u"))
      assert.deepEqual(row.offers.map(offer => offer.kind), [resumable ? "resume" : "retry"])
    }
  }
})

test("all voice failure remedies are real translations in all 17 offered languages", () => {
  const english = createCodevalancheTranslator("en")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const translator = createCodevalancheTranslator(locale)
    for (const [key, code] of [
      ...["D01", "D02", "D03", "D04", "D05", "D99"].map(code => [`studio.voice.dialogueError.${code}`, `CV-VOICE-${code}`]),
      ...["E01", "E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12", "E13", "E99"].map(code => [`settings.voice.engineError.${code}`, `CV-VOICE-${code}`]),
    ]) {
      const shown = translator.t(key as never)
      assert.notEqual(shown, key, `${locale}: missing ${key}`)
      assert.ok(shown.includes(code!), `${locale}: missing support code ${code}`)
      if (locale !== "en") assert.notEqual(shown, english.t(key as never), `${locale}: untranslated ${key}`)
      assert.doesNotMatch(shown, /\{\w+\}/u)
    }
  }
})
