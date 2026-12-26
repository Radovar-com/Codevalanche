import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  describeAiConnectionCliLine,
  describeAiConnectionCliUpdateOrigin,
  describeAiConnectionsCliUpdate,
  isAiConnectionCodexBundledOnly,
} from "../../app/studio/settings/_components/aiConnectionCliLineModel.ts"
import { buildCodevalancheDesktopCliUnavailableUpdateRoute } from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import { CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS } from "../../lib/localization/codevalancheSettingsLocaleKeys.ts"

// Linux 1.1.85.2: the native side reports the bundled Codex with an `unavailable` / `unsupported_platform`
// update route (no runtime pack exists off Windows). Settings must neither offer nor promise an update.
const route = (reason: "unsupported_platform" | "not_installed") =>
  buildCodevalancheDesktopCliUnavailableUpdateRoute({ cliId: "codex", executablePath: "/usr/lib/codevalanche/codex", detectedVersion: "0.156.1", reason, detail: "fixture" })
const codex = (reason: "unsupported_platform" | "not_installed", extra: Record<string, unknown> = {}) => ({
  cliId: "codex", label: "Codex CLI", state: "ready" as const, updateRoute: route(reason), detectedVersion: "0.156.1",
  recommendation: { source: "manifest", status: "accepted", canActivate: true }, ...extra,
})

test("a bundled-only Codex offers no update or pack, never says it updates itself, and names the app as its source", () => {
  const linux = codex("unsupported_platform", { installableNewer: false })
  assert.equal(isAiConnectionCodexBundledOnly(linux as never), true)
  assert.deepEqual(describeAiConnectionsCliUpdate(linux as never), { update: false, pack: false })
  assert.equal(describeAiConnectionCliLine(linux as never, { automaticCliUpdates: true })!.automatic, false)
  assert.equal(describeAiConnectionCliUpdateOrigin(linux as never, false), "settings.cli.updateOrigin.appRelease")
  // Any other unavailable reason is unchanged: no origin is claimed and the line keeps the switch's word.
  const other = codex("not_installed")
  assert.equal(isAiConnectionCodexBundledOnly(other as never), false)
  assert.equal(describeAiConnectionCliUpdateOrigin(other as never, false), null)
  assert.equal(describeAiConnectionCliLine(other as never, { automaticCliUpdates: true })!.automatic, true)
})

test("every new Linux sentence is declared and translated in all 17 locales", () => {
  const keys = ["settings.cli.autoUpdate.unavailableHere", "settings.aiConnections.secretStoreUnavailableLinux",
    "settings.voice.localEngineUnavailableOnLinux", "settings.cli.signInLinkFallback", "settings.cli.signInLinkCopied"]
  const declared = new Set((CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS as readonly { key: string }[]).map((entry) => entry.key))
  for (const locale of ["en", "ro", "de", "es", "fr", "it", "ptBR", "ru", "ta", "tr", "ar", "hi", "id", "ja", "ko", "vi", "zhHans", "zhHant"]) {
    const bundle = readFileSync(new URL(`../../lib/localization/bundles/${locale}Settings.ts`, import.meta.url), "utf8")
    for (const key of keys) {
      assert.ok(declared.has(key), key)
      assert.match(bundle, new RegExp(`"${key.replaceAll(".", "\\.")}": "[^"]+"`, "u"), `${locale}: ${key}`)
    }
  }
})

test("the Linux gates are in place and keyed on the desktop platform, so Windows renders as before", () => {
  const read = (file: string) => readFileSync(new URL(`../../app/studio/${file}`, import.meta.url), "utf8")
  const updates = read("settings/_components/CodevalancheDesktopSettingsUpdatesSection.tsx")
  assert.match(updates, /readCodevalancheDesktopModeFromGlobal\(\)\.platform === "linux"/u)
  assert.match(updates, /const checked = input\.settings\.automaticDownload && !linuxUnavailable/u)
  assert.match(updates, /unavailableHere \? null : \(/u, "the CLI switch is hidden, not disabled, on Linux")
  const voice = read("settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx")
  assert.match(voice, /const offerDownloadRow = !localEngineUnavailable && /u)
  assert.match(voice, /offer\.kind !== "install"/u)
  const api = read("settings/_components/aiConnectionApiActions.ts")
  assert.match(api, /prepared\.error === "encryption_unavailable" && onStoreUnavailable/u)
  assert.match(api, /platform === "linux" && deleteAvailable/u)
  assert.match(api, /deleteCodevalancheDesktopConnectionFromGlobal\(\{ requestId/u, "the keyless draft is removed")
  const onboarding = read("_components/onboarding/CodevalancheOnboardingOverlay.tsx")
  assert.match(onboarding, /<CodevalancheSignInLinkFallback url=\{signInLink\}/u)
  // Every walk action starts without a stale link; the guide's Codex sign-in card shows its own link too.
  assert.match(onboarding, /const runTarget = useCallback\(async \(target: CodevalancheOnboardingTarget\) => \{\s*setActionMessage\(null\)\s*setSignInLink\(null\)/u)
  assert.match(onboarding, /case "harness_sign_in": \{[\s\S]*?if \(target\.harnessId === "codex"\) setSignInLink\(result\.authUrl\)[\s\S]*?break/u)
  const link = read("settings/_components/CodevalancheSignInLinkFallback.tsx")
  assert.match(link, /platform !== "linux"\) return null/u)
})
