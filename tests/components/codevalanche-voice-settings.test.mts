import { readVoiceSettings } from "../../lib/generated/contracts/workspace-routes/settings-reads.ts"
/**
 * The Settings dictation section: its decisions, and the markup they produce.
 *
 * The first half exercises the view model directly — no DOM, no timers, no
 * network — because the decisions that matter here (may this artifact be
 * downloaded, does this row offer resume or a fresh download, what does the
 * progress bar announce) are arithmetic and policy, not layout.
 *
 * The second half renders the REAL section through react-dom/server with the UI
 * primitives stubbed, and asserts on the markup a user would read. It proves
 * content and structure. It does not prove styling, click behaviour or focus
 * order, and nothing below claims otherwise.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { createContext, createElement, useContext } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"

import * as voiceSectionModel from "../../app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts"
import {
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
  CODEVALANCHE_VOICE_SETTINGS_SECTION_ID,
  isCodevalancheVoiceModelInstallable,
  type CodevalancheVoiceInstallJob,
  type CodevalancheVoiceModelVariant,
  type VoiceSettingsStatus,
} from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { buildCodevalancheVoiceInstallDialogCopy } from "../../app/studio/_components/codevalancheComposerVoiceInstallDialogModel.ts"
import { parseCodevalancheVoiceEnginePreference } from "../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { SUPPORTED_AI_PROVIDER_IDS } from "../../lib/ai/textModelProviderIds.ts"
import { createDefaultCodevalancheDesktopVoiceSettings } from "../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"

const {
  buildCodevalancheVoiceVariantRows,
  createCodevalancheVoiceEngineFailureMessage,
  describeCodevalancheVoiceEngineFailure,
  describeCodevalancheVoiceDictationLanguageOptions,
  describeCodevalancheVoiceRouteOptions,
  describeCodevalancheVoiceStatusLine,
  describeCodevalancheVoiceInstallProgress,
  formatCodevalancheVoiceBytes,
  formatCodevalancheVoiceDuration,
  formatCodevalancheVoiceInstalledAt,
  formatCodevalancheVoiceRate,
  isCodevalancheVoiceInstallJobActive,
  listCodevalancheVoiceProviderSupportRows,
  shouldPollCodevalancheVoiceEngine,
  summarizeCodevalancheVoiceInstalledEngines,
} = voiceSectionModel

const nodeRequire = createRequire(import.meta.url)

/** A catalog entry whose checksum HAS been captured, for the installable paths. */
const CAPTURED_VARIANT: CodevalancheVoiceModelVariant = {
  id: "test-captured",
  label: "Captured test engine",
  summary: "Exists so the installable path has something to install.",
  repo: "example/whisper",
  file: "ggml-test.bin",
  sizeBytes: 500_000_000,
  approximateSizeLabel: "500 MB",
  sha256: "0".repeat(64),
  digestStatus: "captured",
  languageNotes: "Fixture. No measurement is claimed.",
  speedNote: "Fixture.",
  recommended: false,
}

/**
 * A catalog entry whose checksum has NOT been captured.
 *
 * Deliberately a fixture rather than a search through the real catalog. Every
 * shipping entry now has a captured digest, so a search finds nothing and the
 * gate stops being exercised exactly when it starts mattering — the test would
 * pass by vacuity while the refusal path rotted.
 */
const UNCAPTURED_VARIANT: CodevalancheVoiceModelVariant = {
  id: "test-uncaptured",
  label: "Unverifiable test engine",
  summary: "Exists so the fail-closed gate has something to refuse.",
  repo: "example/whisper",
  file: "ggml-unverified.bin",
  sizeBytes: 400_000_000,
  approximateSizeLabel: "400 MB",
  sha256: null,
  digestStatus: "uncaptured",
  languageNotes: "Fixture. No measurement is claimed.",
  speedNote: "Fixture.",
  recommended: false,
}

function job(overrides: Partial<CodevalancheVoiceInstallJob> & Pick<CodevalancheVoiceInstallJob, "modelId" | "phase">): CodevalancheVoiceInstallJob {
  return {
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    bytesPerSecond: null,
    etaSeconds: null,
    error: null,
    resumable: false,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Sizes — the "same file, two numbers" defect
// ---------------------------------------------------------------------------

test("sizes: every catalog entry formats to exactly the label the catalog records", () => {
  // The row prints both: the recorded label in the summary and the formatted
  // byte count in the progress caption. If these ever disagree the user sees one
  // artifact with two sizes, which is the whole reason the formatter is decimal.
  for (const variant of CODEVALANCHE_VOICE_MODEL_VARIANTS) {
    assert.equal(
      formatCodevalancheVoiceBytes(variant.sizeBytes),
      variant.approximateSizeLabel,
      `${variant.id} formats to a different size than its catalog label`,
    )
  }
})

test("sizes: zero, negative and non-finite byte counts do not produce NaN", () => {
  assert.equal(formatCodevalancheVoiceBytes(0), "0 B")
  assert.equal(formatCodevalancheVoiceBytes(-5), "0 B")
  assert.equal(formatCodevalancheVoiceBytes(Number.NaN), "0 B")
  assert.equal(formatCodevalancheVoiceBytes(512), "512 B")
})

test("rate: an unmeasured speed is absent, never 0 B/s", () => {
  assert.equal(formatCodevalancheVoiceRate(null), null)
  assert.equal(formatCodevalancheVoiceRate(0), null)
  assert.equal(formatCodevalancheVoiceRate(4_200_000), "4.2 MB/s")
})

test("duration: seconds are dropped above a minute so the estimate stops flickering", () => {
  assert.equal(formatCodevalancheVoiceDuration(45), "45s")
  assert.equal(formatCodevalancheVoiceDuration(90), "1m 30s")
  assert.equal(formatCodevalancheVoiceDuration(120), "2m")
  assert.equal(formatCodevalancheVoiceDuration(3600), "1h")
  assert.equal(formatCodevalancheVoiceDuration(3720), "1h 2m")
  assert.equal(formatCodevalancheVoiceDuration(null), null)
  assert.equal(formatCodevalancheVoiceDuration(-1), null)
})

test("installed date: an unparseable timestamp yields no label rather than 'Invalid Date'", () => {
  assert.equal(formatCodevalancheVoiceInstalledAt("2026-08-12T10:04:00.000Z"), "Aug 12, 2026")
  assert.equal(formatCodevalancheVoiceInstalledAt("not a date"), null)
})

// ---------------------------------------------------------------------------
// Routing preference
// ---------------------------------------------------------------------------

test("preference: an unknown stored value degrades to the recommended route", () => {
  assert.equal(parseCodevalancheVoiceEnginePreference("local"), "local")
  assert.equal(parseCodevalancheVoiceEnginePreference(" provider "), "provider")
  assert.equal(parseCodevalancheVoiceEnginePreference("auto"), "auto")
  assert.equal(parseCodevalancheVoiceEnginePreference(null), "auto")
  assert.equal(parseCodevalancheVoiceEnginePreference("something-a-later-build-wrote"), "auto")
})

// The three routes were renamed on 2026-09-23 (owner-approved Voice
// simplification): Automatic / On this machine / Through the model's provider
// became On this computer / Groq / OpenAI, with "Automatic" surviving as the
// default route plus a visible fallback. The property is the same: every
// route is offered and exactly one — this computer — is recommended.
test("preference: every route is present and exactly one is recommended", () => {
  const options = describeCodevalancheVoiceRouteOptions()
  assert.equal(options.length, 3)
  assert.deepEqual(
    options.map((option) => option.route).sort(),
    ["groq", "local", "openai"],
  )
  assert.deepEqual(options.filter((option) => option.recommended).map((option) => option.route), ["local"])
  // Each cloud route names the key it spends; this computer spends none.
  assert.deepEqual(options.map((option) => option.keyProviderId), [null, "groq", "openai"])
})

// ---------------------------------------------------------------------------
// Install progress
// ---------------------------------------------------------------------------

test("progress: bytes win over the server's percent, so bar and caption cannot disagree", () => {
  const progress = describeCodevalancheVoiceInstallProgress(
    job({
      modelId: CAPTURED_VARIANT.id,
      phase: "downloading",
      receivedBytes: 250_000_000,
      totalBytes: 500_000_000,
      // A server that reports a stale or differently-rounded percent must not
      // move the bar away from the caption underneath it.
      percent: 5,
    }),
  )
  assert.ok(progress)
  assert.equal(progress.percent, 50)
  assert.equal(progress.determinate, true)
  assert.match(progress.detail, /250 MB of 500 MB/)
})

test("progress: an unknown total goes indeterminate instead of inventing a position", () => {
  const progress = describeCodevalancheVoiceInstallProgress(
    job({ modelId: "x", phase: "downloading", receivedBytes: 1_000_000, totalBytes: 0, percent: 0 }),
  )
  assert.ok(progress)
  assert.equal(progress.determinate, false)
  assert.match(progress.detail, /1 MB downloaded/)
})

test("progress: rate and remaining time appear only once measured", () => {
  const withoutMeasurements = describeCodevalancheVoiceInstallProgress(
    job({ modelId: "x", phase: "downloading", receivedBytes: 100, totalBytes: 200 }),
  )
  assert.ok(withoutMeasurements)
  assert.ok(!withoutMeasurements.detail.includes("/s"))
  assert.ok(!withoutMeasurements.detail.includes("left"))

  const withMeasurements = describeCodevalancheVoiceInstallProgress(
    job({
      modelId: "x",
      phase: "downloading",
      receivedBytes: 100_000_000,
      totalBytes: 500_000_000,
      bytesPerSecond: 4_200_000,
      etaSeconds: 95,
    }),
  )
  assert.ok(withMeasurements)
  assert.match(withMeasurements.detail, /4\.2 MB\/s/)
  assert.match(withMeasurements.detail, /1m 35s left/)
  assert.match(withMeasurements.ariaValueText, /^20% — /)
})

test("progress: verification is not 'done' — the bar refuses to park at 100%", () => {
  const progress = describeCodevalancheVoiceInstallProgress(
    job({ modelId: "x", phase: "verifying", receivedBytes: 500_000_000, totalBytes: 500_000_000, percent: 100 }),
  )
  assert.ok(progress)
  assert.equal(progress.determinate, false)
  assert.equal(progress.headline, "Verifying checksum")
})

test("progress: settled phases have no bar at all", () => {
  for (const phase of ["absent", "installed", "failed"] as const) {
    assert.equal(describeCodevalancheVoiceInstallProgress(job({ modelId: "x", phase })), null)
  }
})

test("polling: stops the moment the last job settles", () => {
  assert.equal(shouldPollCodevalancheVoiceEngine([]), false)
  assert.equal(shouldPollCodevalancheVoiceEngine([job({ modelId: "x", phase: "installed" })]), false)
  assert.equal(shouldPollCodevalancheVoiceEngine([job({ modelId: "x", phase: "failed" })]), false)
  assert.equal(shouldPollCodevalancheVoiceEngine([job({ modelId: "x", phase: "queued" })]), true)
  assert.equal(shouldPollCodevalancheVoiceEngine([job({ modelId: "x", phase: "downloading" })]), true)
  assert.equal(shouldPollCodevalancheVoiceEngine([job({ modelId: "x", phase: "verifying" })]), true)
  assert.equal(isCodevalancheVoiceInstallJobActive(job({ modelId: "x", phase: "absent" })), false)
})

// ---------------------------------------------------------------------------
// The fail-closed gate
// ---------------------------------------------------------------------------

test("gate: an entry without a captured digest offers NOTHING and states why", () => {
  const rows = buildCodevalancheVoiceVariantRows({
    variants: [UNCAPTURED_VARIANT],
    installed: [],
    jobs: [],
    activeModelId: null,
  })
  const uncaptured = rows.filter((row) => row.variant.digestStatus !== "captured")
  assert.equal(uncaptured.length, 1, "the fixture must reach the gate")
  for (const row of uncaptured) {
    assert.equal(row.offers.length, 0, `${row.variant.id} exposed a control it cannot honour`)
    assert.ok(row.unavailableReason, `${row.variant.id} refused without naming a reason`)
    assert.match(row.unavailableReason ?? "", /no verified checksum/)
  }
})

test("gate: the composer's invitation words the refusal from its code, in the reader's own text", () => {
  assert.deepEqual(isCodevalancheVoiceModelInstallable(UNCAPTURED_VARIANT), { installable: false, code: "digest-uncaptured" })
  const translator = createCodevalancheTranslator("en")
  assert.equal(
    buildCodevalancheVoiceInstallDialogCopy(UNCAPTURED_VARIANT).blockedReason,
    translator.t("settings.voice.checksumUnavailable", { command: "scripts/capture-codevalanche-voice-model-digests.mjs" }),
  )
})

test("gate: bytes already on disk stay removable even when the digest was never captured", () => {
  const uncaptured = UNCAPTURED_VARIANT
  const rows = buildCodevalancheVoiceVariantRows({
    variants: [uncaptured],
    installed: [{ modelId: uncaptured.id, sizeBytes: uncaptured.sizeBytes, installedAt: "2026-01-01T00:00:00.000Z" }],
    jobs: [],
    activeModelId: null,
  })
  const row = rows.find((candidate) => candidate.variant.id === uncaptured.id)
  assert.ok(row)
  assert.equal(row.isInstalled, true)
  assert.ok(row.offers.some((offer) => offer.kind === "remove"))
  // An artifact Settings refuses to talk about is disk space the user cannot
  // reclaim; the gate blocks acquisition, never disposal.
  assert.equal(row.unavailableReason, null)
})

// ---------------------------------------------------------------------------
// What each row offers
// ---------------------------------------------------------------------------

test("rows: an absent installable engine offers a download that names the size", () => {
  const [row] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed: [],
    jobs: [],
    activeModelId: null,
  })
  assert.ok(row)
  assert.deepEqual(row.offers.map((offer) => offer.kind), ["install"])
  assert.match(row.offers[0]?.label ?? "", /500 MB/)
  assert.equal(row.statusLabel, "Not installed")
})

test("rows: a running download offers cancel and nothing else", () => {
  const [row] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed: [],
    jobs: [job({ modelId: CAPTURED_VARIANT.id, phase: "downloading", receivedBytes: 1, totalBytes: 500_000_000 })],
    activeModelId: null,
  })
  assert.ok(row)
  assert.deepEqual(row.offers.map((offer) => offer.kind), ["cancel"])
  assert.ok(row.progress)
})

test("rows: verification is still cancellable", () => {
  const [row] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed: [],
    jobs: [job({ modelId: CAPTURED_VARIANT.id, phase: "verifying" })],
    activeModelId: null,
  })
  assert.ok(row)
  assert.deepEqual(row.offers.map((offer) => offer.kind), ["cancel"])
})

test("rows: a partial download offers resume, never a fresh download", () => {
  const [paused] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed: [],
    jobs: [job({ modelId: CAPTURED_VARIANT.id, phase: "absent", resumable: true, receivedBytes: 400_000_000 })],
    activeModelId: null,
  })
  assert.ok(paused)
  assert.deepEqual(paused.offers.map((offer) => offer.kind), ["resume"])

  const [failedResumable] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed: [],
    jobs: [job({ modelId: CAPTURED_VARIANT.id, phase: "failed", resumable: true, error: "Connection reset." })],
    activeModelId: null,
  })
  assert.ok(failedResumable)
  assert.deepEqual(failedResumable.offers.map((offer) => offer.kind), ["resume"])
  // The known cause has an owned remedy; a job's arbitrary text is never UI.
  assert.equal(failedResumable.errorMessage, "Check your connection and available disk space, then try again. The speech engine download did not finish. (CV-VOICE-E10)")

  const [failedFresh] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed: [],
    jobs: [job({ modelId: CAPTURED_VARIANT.id, phase: "failed", resumable: false, error: "Checksum did not match." })],
    activeModelId: null,
  })
  assert.ok(failedFresh)
  assert.deepEqual(failedFresh.offers.map((offer) => offer.kind), ["retry"])
})

test("rows: an installed engine offers remove, and offers activation only when it is not already in use", () => {
  const installed = [{ modelId: CAPTURED_VARIANT.id, sizeBytes: 500_000_000, installedAt: "2026-08-01T00:00:00.000Z" }]

  const [idle] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed,
    jobs: [],
    activeModelId: null,
  })
  assert.ok(idle)
  assert.deepEqual(idle.offers.map((offer) => offer.kind), ["activate", "remove"])
  assert.equal(idle.statusLabel, "Installed")

  const [active] = buildCodevalancheVoiceVariantRows({
    variants: [CAPTURED_VARIANT],
    installed,
    jobs: [],
    activeModelId: CAPTURED_VARIANT.id,
  })
  assert.ok(active)
  assert.deepEqual(active.offers.map((offer) => offer.kind), ["remove"])
  assert.equal(active.statusLabel, "In use")
  assert.equal(active.offers[0]?.destructive, true)
})

test("installed summary: a withdrawn catalog entry is still named and still counted", () => {
  const summary = summarizeCodevalancheVoiceInstalledEngines({
    installed: [
      { modelId: "whisper-from-an-older-build", sizeBytes: 200_000_000, installedAt: "2026-07-04T00:00:00.000Z" },
      { modelId: CAPTURED_VARIANT.id, sizeBytes: 500_000_000, installedAt: "2026-08-01T00:00:00.000Z" },
    ],
    variants: [CAPTURED_VARIANT],
    activeModelId: CAPTURED_VARIANT.id,
  })
  assert.equal(summary.rows.length, 2)
  assert.equal(summary.rows[0]?.label, "whisper-from-an-older-build")
  assert.equal(summary.rows[0]?.installedAtLabel, "Jul 4, 2026")
  assert.equal(summary.rows[1]?.isActive, true)
  assert.equal(summary.totalLabel, "700 MB")
})

test("installed summary: nothing installed reports no disk cost rather than '0 B'", () => {
  const summary = summarizeCodevalancheVoiceInstalledEngines({ installed: [], activeModelId: null })
  assert.deepEqual(summary.rows, [])
  assert.equal(summary.totalLabel, null)
})

// ---------------------------------------------------------------------------
// Per-provider support — the list that answers "why is there no microphone"
// ---------------------------------------------------------------------------

test("providers: every registered text-model provider appears, including the ones that cannot hear", () => {
  const rows = listCodevalancheVoiceProviderSupportRows()
  assert.equal(rows.length, SUPPORTED_AI_PROVIDER_IDS.length)
  for (const providerId of SUPPORTED_AI_PROVIDER_IDS) {
    assert.ok(
      rows.some((row) => row.providerId === providerId),
      `${providerId} is missing from the dictation support list`,
    )
  }
  for (const row of rows) {
    assert.ok(row.detail.trim().length > 0, `${row.providerId} has a status with no reason`)
    assert.ok(row.label.trim().length > 0, `${row.providerId} has no label`)
  }
})

test("providers: 'not checked' is never collapsed into 'not supported'", () => {
  const rows = listCodevalancheVoiceProviderSupportRows()
  const byId = new Map(rows.map((row) => [row.providerId, row]))
  assert.equal(byId.get("openai")?.statusLabel, "Available")
  assert.equal(byId.get("anthropic")?.statusLabel, "Not supported")
  assert.match(byId.get("anthropic")?.detail ?? "", /not audio/)
  assert.equal(byId.get("zai")?.statusLabel, "Not checked")
  assert.equal(byId.get("creator-local")?.statusLabel, "Not supported")
  // A local text model has no audio input; saying "not checked" there would
  // imply a future in which it might work.
  assert.match(byId.get("creator-local")?.detail ?? "", /cannot process audio/)
})

test("providers: labels come from the shipped provider catalog, not a second hand-written map", () => {
  const byId = new Map(listCodevalancheVoiceProviderSupportRows().map((row) => [row.providerId, row]))
  assert.equal(byId.get("openai")?.label, "OpenAI")
  assert.equal(byId.get("zai-plan")?.label, "Z.ai Coding Plan")
})

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

test("refusal: only the explicit unavailable-engine cause claims the service is missing", () => {
  assert.match(
    describeCodevalancheVoiceEngineFailure({ status: 503, message: null, reason: "engine-unavailable" }),
    /not available in this build/,
  )
  assert.match(
    describeCodevalancheVoiceEngineFailure({ status: null, message: null }),
    /Could not reach/,
  )
  assert.match(
    describeCodevalancheVoiceEngineFailure({ status: 500, message: "Model store is locked." }),
    /CV-VOICE-E99/,
  )
  assert.match(describeCodevalancheVoiceEngineFailure({ status: 404, message: null }), /CV-VOICE-E99/)
  assert.match(describeCodevalancheVoiceEngineFailure({ status: 503, message: "   " }), /CV-VOICE-E99/)
})

// ---------------------------------------------------------------------------
// Rendered markup
// ---------------------------------------------------------------------------

/**
 * A minimal, ACCESSIBILITY-FAITHFUL stand-in for the Radix select primitives.
 *
 * `@/components/ui/select` builds on Radix, which mounts its list in a portal
 * and needs a DOM; rendering it through react-dom/server proves nothing about
 * this section. What the section's users depend on is the ARIA the control
 * exposes, so this stub renders exactly that shape — a combobox trigger, a
 * listbox, one option per item, and `aria-selected` on the chosen one — and the
 * case below asserts on it. It renders the whole option list where the real
 * control renders it only when open; that is the one difference, and it is why
 * this file's header says it proves content and structure, not click behaviour.
 */
function selectPrimitives() {
  const ValueContext = createContext<string | undefined>(undefined)
  return {
    Select: (props: Record<string, unknown>) =>
      createElement(
        ValueContext.Provider,
        { value: props.value as string | undefined },
        createElement("div", { "data-select": "true" }, props.children as never),
      ),
    SelectTrigger: (props: Record<string, unknown>) =>
      createElement(
        "button",
        {
          type: "button",
          role: "combobox",
          "aria-expanded": "false",
          "aria-labelledby": props["aria-labelledby"],
          "data-testid": props["data-testid"],
          disabled: props.disabled,
          className: props.className,
        },
        props.children as never,
      ),
    SelectValue: () =>
      createElement(SelectValueProbe, {}),
    SelectContent: (props: Record<string, unknown>) =>
      createElement("div", { role: "listbox" }, props.children as never),
    SelectItem: (props: Record<string, unknown>) =>
      createElement(SelectItemProbe, { value: props.value, children: props.children }),
  }

  function SelectValueProbe() {
    const value = useContext(ValueContext)
    return createElement("span", { "data-select-value": value ?? "" })
  }
  function SelectItemProbe(props: { value: unknown; children: unknown }) {
    const value = useContext(ValueContext)
    return createElement(
      "div",
      {
        role: "option",
        "data-value": String(props.value),
        "aria-selected": String(props.value === value),
      },
      props.children as never,
    )
  }
}

/**
 * Loads the real section by transpiling its TSX against a controlled resolver.
 *
 * The view model and the shared voice contract are passed through UNMOCKED, so
 * every string asserted below is produced by production code. Only the design-
 * system primitives are stubbed, because a Radix dialog and a `cva` button prove
 * nothing about this section and drag a browser's worth of assumptions in.
 */
function loadCodevalancheDesktopSettingsVoiceSection(): {
  CodevalancheDesktopSettingsVoiceSectionView: (input: Record<string, unknown>) => unknown
} {
  const load = (relativePath: string) => {
    const source = readFileSync(path.join(process.cwd(), relativePath), "utf8")
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: relativePath,
    }).outputText
    const moduleRecord = { exports: {} as Record<string, unknown> }
    new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
    return moduleRecord.exports
  }

  const icon = (name: string) => (props: Record<string, unknown>) =>
    createElement("span", { "data-icon": name, "aria-hidden": props["aria-hidden"] })

  const runtimeRequire = (specifier: string) => {
    if (specifier === "react" || specifier === "react/jsx-runtime") return nodeRequire(specifier)
    if (specifier === "@/components/ui/checkbox" || specifier === "@/components/ui/range") return load(`${specifier.slice(2)}.tsx`)
    if (specifier === "../../../../lib/generated/contracts/workspace-routes/settings-reads.ts") return { readVoiceSettings }
    if (specifier === "./codevalancheDesktopSettingsVoiceSectionModel") return voiceSectionModel
    if (specifier === "./CodevalancheVoiceEngineList") return load("app/studio/settings/_components/CodevalancheVoiceEngineList.tsx")
    if (specifier === "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts") {
      return { CODEVALANCHE_NATURAL_VOICES: [
        { id: "local:F1", displayName: "Natural — Female", language: "en-US" },
        { id: "local:M1", displayName: "Natural — Male", language: "en-US" },
      ] }
    }
    if (specifier === "@/lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts") {
      return { toCodevalancheVoiceHostVoiceURI: (id: string) => `host:${id}` }
    }
    if (specifier === "./CodevalancheNaturalVoicePanel") {
      return { CodevalancheNaturalVoicePanel: () => createElement("section", { "aria-label": "Natural voices" }, "Natural voices") }
    }
    if (specifier === "@/lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts") {
      return nodeRequire("../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts")
    }
    if (specifier === "@/components/ui/icons") {
      return {
        Check: icon("check"),
        ChevronDown: icon("chevron-down"),
        Download: icon("download"),
        Mic: icon("mic"),
        RefreshCw: icon("refresh"),
        Trash2: icon("trash"),
      }
    }
    if (specifier === "@/components/ui/select") return selectPrimitives()
    if (specifier === "@/app/_components/Spinner") {
      return { Spinner: () => createElement("span", { "data-spinner": "true" }) }
    }
    if (specifier === "@/components/ui/button") {
      return {
        Button: (props: Record<string, unknown>) =>
          createElement(
            "button",
            {
              type: "button",
              disabled: props.disabled === true,
              "aria-label": props["aria-label"],
            },
            props.children as never,
          ),
      }
    }
    if (specifier === "@/components/ui/confirm-dialog") {
      return {
        ConfirmDialog: (props: Record<string, unknown>) =>
          createElement(
            "div",
            { "data-testid": props.testId, "data-open": String(props.open === true) },
            props.title as never,
          ),
      }
    }
    // The Groq speech-key row: the secret store is absent under node, so the
    // section renders without the row, as it does on a machine without custody.
    if (specifier === "@/app/studio/settings/_components/ApiKeysSection") {
      return {
        ApiKeyRow: () => null,
        findCodevalancheDesktopApiKeyRef: () => null,
        useCodevalancheDesktopApiKeys: () => ({ status: "unsupported", refs: [], refresh: async () => {}, markEncryptionUnavailable: () => {} }),
      }
    }
    if (specifier === "@/lib/desktop/codevalancheDesktopSecretsClient") return { CODEVALANCHE_DESKTOP_SECRET_PROVIDERS: [] }
    // Added with the 2026-09-23 layout. Pure modules pass through unmocked;
    // the ones that reach the machine (keymap store, system voices) and the
    // design primitives (switch, shortcut recorder) are stubbed like the rest.
    if (specifier === "@/lib/desktop/voice/codevalancheDesktopVoiceSettings") {
      return nodeRequire("../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts")
    }
    if (specifier === "@/lib/ui/keyboard-keymap.ts") return nodeRequire("../../lib/ui/keyboard-keymap.ts")
    if (specifier === "@/lib/ui/keyboard-shortcuts.ts") return nodeRequire("../../lib/ui/keyboard-shortcuts.ts")
    if (specifier === "@/app/studio/_components/codevalancheVoiceModeShortcut") {
      return nodeRequire("../../app/studio/_components/codevalancheVoiceModeShortcut.ts")
    }
    if (specifier === "@/lib/ui/codevalancheKeymapRuntime") {
      return {
        useCodevalancheKeymap: () => ({}),
        setCodevalancheKeymapBinding: () => ({}),
        clearCodevalancheKeymapBinding: () => ({}),
      }
    }
    if (specifier === "@/app/studio/_components/useCodevalancheVoiceSystemVoices") {
      return { useCodevalancheVoiceSystemVoices: () => [] }
    }
    if (specifier === "@/components/ui/switch") {
      return {
        Switch: (props: Record<string, unknown>) =>
          createElement("button", {
            type: "button",
            role: "switch",
            "aria-checked": String(props.checked === true),
            "aria-labelledby": props["aria-labelledby"],
            "data-testid": props["data-testid"],
            disabled: props.disabled === true,
          }),
      }
    }
    if (specifier === "@/app/studio/settings/_components/CodevalancheKeyboardShortcutRecorder") {
      return {
        CodevalancheKeyboardShortcutRecorder: (props: Record<string, unknown>) =>
          createElement("div", { "data-testid": "codevalanche-shortcut-recorder", "aria-label": props.label }),
      }
    }
    if (specifier === "@/lib/ui/interaction-styles") return { PLATFORM_FOCUS_RING_INSET_CLASS: "focus-ring" }
    if (specifier === "@/lib/ui/settings-layout-styles") return nodeRequire("../../lib/ui/settings-layout-styles.ts")
    if (specifier === "@/lib/utils") {
      return { cn: (...values: unknown[]) => values.filter((value) => typeof value === "string" && value).join(" ") }
    }
    if (specifier === "@/lib/localization/codevalancheSettingsLocalization") {
      const translator = createCodevalancheTranslator("en")
      return {
        createCodevalancheSettingsMessage: (key: string, values?: Record<string, unknown>) => ({ key, values }),
        translateCodevalancheSettings: translator.t,
        translateCodevalancheSettingsMessage: (message: { key: string; values?: Record<string, unknown> }) => translator.t(message.key, message.values),
      }
    }
    if (specifier === "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts") return nodeRequire("../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts")
    if (specifier === "@/lib/localization/codevalancheLocalizationRuntime") return { useCodevalancheLocalization: () => ({ resolution: { resolvedLocale: "en" } }) }
    // The failure text of the shortcut recorder: a pure text table.
    if (specifier === "@/lib/localization/codevalancheShortcutMessages") return nodeRequire("../../lib/localization/codevalancheShortcutMessages.ts")
    // 5 Dec 2026 (P18): the section asks the voice engine through the route client with a time limit.
    if (/(?:^|\/)lib\/client-runtime\/codevalancheRouteRequest(?:\.ts)?$/u.test(specifier)) return nodeRequire("../../lib/client-runtime/codevalancheRouteRequest.ts")
    // Linux 1.1.85.2: the section asks which platform it runs on (pure reader of the desktop marker).
    if (specifier === "@/lib/desktop/codevalancheDesktopModeClient") return nodeRequire("../../lib/desktop/codevalancheDesktopModeClient.ts")
    throw new Error(`Unmocked dictation settings dependency: ${specifier}`)
  }

  return load("app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx") as {
    CodevalancheDesktopSettingsVoiceSectionView: (input: Record<string, unknown>) => unknown
  }
}

function statusPayload(overrides: Partial<VoiceSettingsStatus> = {}): VoiceSettingsStatus {
  return {
    ok: true,
    available: false,
    engineLabel: null,
    engineKind: null,
    unavailableReason: "No speech engine is installed on this machine.",
    variants: [CAPTURED_VARIANT, ...CODEVALANCHE_VOICE_MODEL_VARIANTS],
    installed: [],
    jobs: [],
    activeModelId: null,
    providerRouteAvailable: false,
    ...overrides,
  }
}

/**
 * The view's inputs since 2026-09-23: the voice block of the settings file
 * replaced the separate `preference` / `dictationLanguage` props, and the
 * spoken-reply controls, the voice list and the shortcut joined them.
 * `voice` is a partial voice block laid over the shipped defaults.
 */
function renderVoiceSection(props: Record<string, unknown> & { voice?: Record<string, unknown> }): string {
  const { CodevalancheDesktopSettingsVoiceSectionView } = loadCodevalancheDesktopSettingsVoiceSection()
  const { voice, ...rest } = props
  return renderToStaticMarkup(
    createElement(CodevalancheDesktopSettingsVoiceSectionView as never, {
      voiceSettings: { ...createDefaultCodevalancheDesktopVoiceSettings(), ...(voice ?? {}) },
      canSaveVoiceSettings: true,
      onVoiceSettingsChange: () => {},
      voices: [],
      shortcut: {
        platform: "other",
        chord: { modifiers: ["mod", "shift"], key: "Space" },
        label: "Ctrl+Shift+Space",
        customised: false,
      },
      onShortcutChange: () => {},
      onShortcutReset: () => {},
      isLoading: false,
      error: null,
      notice: null,
      pendingModelIds: [],
      onOffer: () => {},
      onRetryLoad: () => {},
      ...rest,
    }),
  )
}

test("render: the section carries the anchor id the composer deep-links to", () => {
  const markup = renderVoiceSection({ status: statusPayload() })
  assert.ok(
    markup.includes(`id="${CODEVALANCHE_VOICE_SETTINGS_SECTION_ID}"`),
    "the shared section id is the link target another surface depends on",
  )
})

test("render: natural voice controls sit with spoken replies, beside the saved voice selector", () => {
  const markup = renderVoiceSection({
    status: statusPayload(),
    naturalVoicePanel: createElement("section", { "aria-label": "Natural voices" }, "Download natural voices"),
  })
  assert.ok(markup.includes("Download natural voices"))
  assert.ok(markup.indexOf("Download natural voices") > markup.indexOf("codevalanche-voice-voice-heading"))
  assert.ok(markup.indexOf("Download natural voices") < markup.indexOf("codevalanche-voice-advanced"))
})

test("render: a saved natural voice remains named while its download is missing", () => {
  const markup = renderVoiceSection({ status: statusPayload(), voice: { voiceURI: "host:local:F1" } })
  assert.ok(markup.includes("Natural, female"))
  assert.ok(!markup.includes(">host:local:F1<"))
})

test("render: the spoken language is its own labelled listbox, defaulting to detection", () => {
  // THE INCIDENT (owner, 2026-09-04): Romanian dictation arrived as English
  // prose because the composer sent the INTERFACE language as the decoding
  // language. The fix is this control plus a default that asks for nothing,
  // and what a user can see of it is pinned here.
  const languages = describeCodevalancheVoiceDictationLanguageOptions()
  // The language now lives in the settings file's voice block (2026-09-23).
  const markup = renderVoiceSection({ status: statusPayload(), voice: { dictationLanguage: "ro" } })

  assert.ok(
    markup.includes('aria-labelledby="codevalanche-voice-language-heading"'),
    "the language control is unlabelled, so a screen reader announces a bare combobox",
  )
  assert.equal(languages[0]?.value, "auto", "detection must be the first thing offered")
  // Renamed in the approved wireframe: "Detect from what I say" -> "Detect automatically".
  assert.ok(markup.includes("Detect automatically"))
  assert.ok(markup.includes("Language you speak"))
  // Endonyms, not translated names: the row a Romanian speaker scans for.
  assert.ok(markup.includes("Română"))
  assert.ok(markup.includes("日本語"))
  for (const language of languages) {
    assert.ok(
      markup.includes(`data-value="${language.value}"`),
      `${language.value} is not offered`,
    )
  }

  const language = markup.split('id="codevalanche-voice-language-heading"')[1] ?? ""
  const selected = language.match(/data-value="([a-z]+)" aria-selected="true"/g) ?? []
  assert.equal(selected.length, 1, `exactly one language must be selected, got ${selected.length}`)
  assert.ok(
    selected[0]?.includes('data-value="ro"'),
    `the selected language is not the one asked for: ${selected[0]}`,
  )
})

test("render: speech routing uses a compact labelled selector with the chosen route hint", () => {
  const options = describeCodevalancheVoiceRouteOptions()
  const markup = renderVoiceSection({ status: statusPayload(), voice: { route: "groq" } })

  assert.ok(markup.includes('data-testid="codevalanche-voice-route-select"'))
  assert.ok(markup.includes('role="combobox"'), "the routing choice is not exposed as a selector")
  assert.ok(
    markup.includes('aria-labelledby="codevalanche-voice-route-question"'),
    "the routing choice is unlabelled, so a screen reader announces a bare control",
  )
  assert.ok(markup.includes("Where should your voice be turned into text?"))
  assert.doesNotMatch(markup, /<input[^>]*type="radio"[^>]*name="codevalanche-voice-route"/)
  assert.equal(options.length, 3, "a route was added or dropped without this case noticing")
  assert.ok(markup.includes('data-select-value="groq"'), "the saved route is not selected")

  for (const option of options) {
    assert.ok(markup.includes(`data-value="${option.route}"`), `${option.route} is not offered`)
    assert.ok(markup.includes(option.label), `${option.route} has no visible label`)
  }
  const selectedHint = options.find((option) => option.route === "groq")!.hint
  assert.ok(markup.includes(`data-testid="codevalanche-voice-route-hint"`))
  assert.ok(markup.includes(selectedHint), "the selected destination explains its privacy or key requirement")
  for (const option of options.filter((option) => option.route !== "groq")) {
    assert.ok(!markup.includes(option.hint), `${option.route} hint should be shown only when that route is selected`)
  }
  // The retired words are gone from the page.
  assert.ok(!markup.includes("Automatic"), "the retired Automatic route is still on screen")
  assert.ok(!markup.includes("Through the model"), "the retired provider route is still on screen")
})

test("render: an unverifiable engine shows its reason and no control", () => {
  const markup = renderVoiceSection({
    status: statusPayload({ variants: [UNCAPTURED_VARIANT] }),
  })
  assert.ok(markup.includes("no verified checksum yet"))
  assert.ok(markup.includes("Unavailable"))
  // No download control may exist for a row that cannot be downloaded.
  assert.ok(!markup.includes("Download ·"), "an unverifiable engine offered a download button")
})

test("render: a download in flight is announced as a progressbar with real values", () => {
  const markup = renderVoiceSection({
    status: statusPayload({
      variants: [CAPTURED_VARIANT],
      jobs: [
        job({
          modelId: CAPTURED_VARIANT.id,
          phase: "downloading",
          receivedBytes: 125_000_000,
          totalBytes: 500_000_000,
          bytesPerSecond: 4_200_000,
          etaSeconds: 90,
        }),
      ],
    }),
  })
  assert.ok(markup.includes('role="progressbar"'))
  assert.ok(markup.includes("rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)]"))
  assert.ok(markup.includes("rounded-[var(--cv-radius-control)] bg-[var(--cv-accent)]"))
  assert.ok(markup.includes('aria-valuenow="25"'))
  assert.ok(markup.includes('aria-valuemax="100"'))
  assert.ok(markup.includes("125 MB of 500 MB"))
  assert.ok(markup.includes("4.2 MB/s"))
  assert.ok(markup.includes("1m 30s left"))
  assert.ok(markup.includes("Cancel"))
})

test("render: an installed engine exposes a labelled Remove and a confirmation dialog", () => {
  const markup = renderVoiceSection({
    status: statusPayload({
      variants: [CAPTURED_VARIANT],
      installed: [{ modelId: CAPTURED_VARIANT.id, sizeBytes: 500_000_000, installedAt: "2026-08-01T00:00:00.000Z" }],
      activeModelId: CAPTURED_VARIANT.id,
      available: true,
      engineLabel: "Local · Whisper",
      engineKind: "local",
      unavailableReason: null,
    }),
  })
  assert.ok(markup.includes(`aria-label="Remove ${CAPTURED_VARIANT.label}"`))
  assert.ok(markup.includes("installed Aug 1, 2026"))
  // One engines list since 2026-09-23 (audit V-8): the separate "Speech
  // engines installed on this machine" list is gone, and the one list — under
  // Advanced — carries its facts (install date, Remove, disk use).
  assert.ok(markup.includes("Speech engine on this computer"))
  assert.ok(!markup.includes("Speech engines installed on this machine"), "the duplicate installed list is back")
  assert.equal(
    (markup.match(new RegExp(`aria-label="Remove ${CAPTURED_VARIANT.label}"`, "g")) ?? []).length,
    1,
    "the engine offers Remove twice, from two lists",
  )
  assert.ok(markup.includes("Speech engines use 500 MB"))
  // Remove never fires straight from the row.
  assert.ok(markup.includes('data-testid="codevalanche-voice-remove-confirm"'))
  assert.ok(markup.includes('data-open="false"'))
})

test("render: the provider list names every provider and its verdict", () => {
  const markup = renderVoiceSection({ status: statusPayload() })
  // Renamed in the approved wireframe and moved under Advanced.
  assert.ok(markup.includes("Which AI providers can transcribe audio"))
  for (const row of listCodevalancheVoiceProviderSupportRows()) {
    assert.ok(
      markup.includes(`data-voice-provider="${row.providerId}"`),
      `${row.providerId} is absent from the rendered support list`,
    )
  }
  assert.ok(markup.includes("Not supported"))
  assert.ok(markup.includes("Not checked"))
  assert.ok(markup.includes("Available"))
})

test("render: a failed engine service shows its cause and a retry, not an empty catalog", () => {
  const markup = renderVoiceSection({
    status: null,
    error: createCodevalancheVoiceEngineFailureMessage({ status: 503, message: null, reason: "engine-unavailable" }),
  })
  assert.ok(markup.includes("Update or reinstall Codevalanche, then try again. The speech engine service is not available in this build. (CV-VOICE-E02)"))
  assert.ok(markup.includes("bg-[var(--cv-danger-subtle)]"))
  assert.ok(markup.includes("text-[var(--cv-danger)]"))
  assert.ok(markup.includes("Retry"))
})

// ---------------------------------------------------------------------------
// The approved layout (audit C section g, owner "aprob", 2026-09-23)
// ---------------------------------------------------------------------------

test("status line: says ready or not, and where the voice goes, in words", () => {
  const variant = CODEVALANCHE_VOICE_MODEL_VARIANTS.find((entry) => entry.id === "whisper-large-v3-turbo-q5")!
  const local = describeCodevalancheVoiceStatusLine({
    route: "local",
    status: statusPayload({ available: true, engineKind: "local", destination: "local", activeModelId: variant.id, unavailableReason: null }),
  })
  assert.equal(local.text, "Ready — speech runs on this computer (Balanced)")
  assert.equal(local.tone, "success")

  const stopped = describeCodevalancheVoiceStatusLine({
    route: "local",
    status: statusPayload({
      available: true, engineKind: "local", destination: "local", activeModelId: null,
      selectedModelId: variant.id, localEngineResidency: "installed-stopped", unavailableReason: null,
    }),
  })
  assert.equal(stopped.text, "Ready — speech runs on this computer (Balanced)")
  assert.equal(stopped.detail, "It starts when you first speak.")

  const groq = describeCodevalancheVoiceStatusLine({
    route: "groq",
    status: statusPayload({ available: true, engineKind: "provider", destination: "groq", unavailableReason: null }),
  })
  assert.equal(groq.text, "Ready — speech goes to Groq, using your key")

  // The visible fallback: route "this computer", no engine, a Groq key.
  const fallback = describeCodevalancheVoiceStatusLine({
    route: "local",
    status: statusPayload({ available: true, engineKind: "provider", destination: "groq", unavailableReason: null }),
  })
  assert.equal(fallback.text, "Ready — no speech engine on this computer, so speech goes to Groq with your key")

  const noKey = describeCodevalancheVoiceStatusLine({
    route: "groq",
    status: statusPayload({ unavailableCode: "no-groq-key", unavailableReason: "Add your Groq key in Settings, under Voice." }),
  })
  assert.equal(noKey.text, "Not ready — add your Groq key")
  assert.equal(noKey.tone, "muted")
  assert.equal(noKey.offerDownloadModelId, null, "a missing key is not answered with an engine download")

  const openAiModel = describeCodevalancheVoiceStatusLine({
    route: "openai",
    status: statusPayload({ unavailableCode: "openai-needs-openai-model", unavailableReason: "x" }),
  })
  assert.equal(openAiModel.text, "Not ready — OpenAI works only while an OpenAI model is selected")
})

test("status line: no engine on this computer offers the recommended download in one click", () => {
  const recommended = CODEVALANCHE_VOICE_MODEL_VARIANTS.find((entry) => entry.recommended)!
  const status = statusPayload({
    variants: CODEVALANCHE_VOICE_MODEL_VARIANTS,
    unavailableCode: "no-local-engine",
    unavailableReason: "No local speech engine is selected.",
  })
  const line = describeCodevalancheVoiceStatusLine({ route: "local", status })
  assert.equal(line.text, "Not ready — no speech engine on this computer yet")
  assert.equal(line.offerDownloadModelId, recommended.id)

  const markup = renderVoiceSection({ status })
  assert.ok(markup.includes('data-testid="codevalanche-voice-status-line"'))
  assert.ok(markup.includes("Download Balanced (574 MB)"), "the status line does not offer the recommended engine")

  // Already downloading: the offer goes away instead of starting a second one.
  const downloading = describeCodevalancheVoiceStatusLine({
    route: "local",
    status: { ...status, jobs: [job({ modelId: recommended.id, phase: "downloading", receivedBytes: 1, totalBytes: 2 })] },
  })
  assert.equal(downloading.offerDownloadModelId, null)
})

test("render: the cloud fallback checkbox appears only when a cloud key exists", () => {
  const withoutKey = renderVoiceSection({ status: statusPayload({ cloudKeys: { groq: false, openai: false } }) })
  assert.ok(!withoutKey.includes('data-testid="codevalanche-voice-cloud-fallback"'), "a fallback with no key could change nothing")

  const withKey = renderVoiceSection({ status: statusPayload({ cloudKeys: { groq: true, openai: false } }) })
  assert.ok(withKey.includes('data-testid="codevalanche-voice-cloud-fallback"'))
  assert.ok(withKey.includes("If this computer can&#x27;t, use my cloud key instead"))
  // Maintainer, 24 Nov 2026: off until the person turns it on. A key added for chat
  // is not a choice to send one's voice to that provider.
  assert.doesNotMatch(withKey, /<input[^>]*type="checkbox"[^>]*checked=""/, "the fallback is off by default")

  const on = renderVoiceSection({ status: statusPayload({ cloudKeys: { groq: true, openai: true } }), voice: { cloudFallback: true, cloudFallbackChosen: true } })
  assert.match(on, /<input[^>]*type="checkbox"[^>]*checked=""/, "the person's own choice shows as on")

  assert.ok(on.includes("Groq is tried first, then OpenAI while an OpenAI model is selected."), "the switch states its own order")

  // 24 Nov 2026 (voice audit P1): accepted for one provider in the composer's
  // warning, the hint names that provider and no order it does not follow.
  const accepted = renderVoiceSection({ status: statusPayload({ cloudKeys: { groq: true, openai: true } }), voice: { cloudFallback: true, cloudFallbackChosen: true, cloudFallbackTo: "openai" } })
  assert.match(accepted, /<input[^>]*type="checkbox"[^>]*checked=""/)
  assert.ok(accepted.includes("Your voice then goes to OpenAI only, as you accepted."), "the accepted provider is named")
  assert.ok(!accepted.includes("Groq is tried first"), "no order that would not be followed")

  // Only "On this computer" can fall back; a cloud route is already the cloud.
  const groqRoute = renderVoiceSection({ status: statusPayload({ cloudKeys: { groq: true, openai: true } }), voice: { route: "groq" } })
  assert.ok(!groqRoute.includes('data-testid="codevalanche-voice-cloud-fallback"'))
})

test("render: spoken replies live in Settings > Voice and show their real state", () => {
  // Audit V-4 and V-5: these were reachable only from a menu on the voice-mode
  // strip after starting it, and "Speak replies" showed a crossed-out
  // microphone when replies were muted. Here "Read replies aloud" is a switch
  // whose state IS the setting.
  const on = renderVoiceSection({ status: statusPayload() })
  assert.ok(on.includes("Spoken replies (voice mode)"))
  assert.match(on, /role="switch" aria-checked="true" aria-labelledby="codevalanche-voice-read-aloud"/)
  assert.ok(on.includes("Read replies aloud"))
  assert.ok(on.includes("Stop talking when I interrupt"))
  assert.match(on, /role="switch" aria-checked="true" aria-labelledby="codevalanche-voice-barge-in"/)
  assert.ok(on.includes("Same language"))
  assert.match(on, /data-testid="codevalanche-voice-rate"[^>]*min="0.5"[^>]*max="2"/)
  assert.ok(on.includes(">Normal<"))

  const muted = renderVoiceSection({ status: statusPayload(), voice: { readRepliesAloud: false, speakingRate: 1.25 } })
  assert.match(muted, /role="switch" aria-checked="false" aria-labelledby="codevalanche-voice-read-aloud"/)
  assert.ok(muted.includes("1.25×"))

  // Only the natural voice is a choice (owner, 11 Nov 2026: only the quality voice). The list the section is
  // given is the speaker's, and the speaker lists no system voice.
  const voices = [
    { voiceURI: "host:local:F1", name: "Natural — Female", lang: "en-US", localService: true, isDefault: true },
    { voiceURI: "host:local:M1", name: "Natural — Male", lang: "en-US", localService: true, isDefault: false },
  ]
  const chosen = renderVoiceSection({ status: statusPayload(), voices, voice: { voiceURI: "host:local:M1" } })
  assert.match(chosen, /data-value="host:local:M1" aria-selected="true"/)
  // A system voice stored before that day reads as "match my language" and is never shown by its raw id; the
  // stored setting itself is not rewritten.
  const stale = renderVoiceSection({ status: statusPayload(), voices, voice: { voiceURI: "andrei" } })
  assert.doesNotMatch(stale, /andrei/u)
  assert.doesNotMatch(stale, /data-value="host:local:[FM]1" aria-selected="true"/)
  assert.ok(stale.includes("Same language"))
})

test("render: Advanced holds the engines, the pause, the shortcut and the provider list, collapsed", () => {
  const markup = renderVoiceSection({ status: statusPayload() })
  const advanced = markup.split('data-testid="codevalanche-voice-advanced"')[1] ?? ""
  assert.ok(advanced.length > 0, "there is no Advanced disclosure")
  assert.doesNotMatch(markup, /data-testid="codevalanche-voice-advanced"[^>]*\bopen\b/, "Advanced must start collapsed")
  assert.ok(advanced.includes("Speech engine on this computer"))
  assert.ok(advanced.includes("Pause that ends your turn (voice mode)"))
  assert.match(advanced, /data-testid="codevalanche-voice-pause"[^>]*min="400"[^>]*max="3000"/)
  assert.ok(advanced.includes("0.7 s"), "hands-free stage 2: the default pause is 700 ms")
  assert.ok(advanced.includes("Voice mode shortcut"))
  assert.match(advanced, /data-testid="codevalanche-voice-shortcut"[^>]*>Ctrl\+Shift\+Space</)
  assert.ok(advanced.includes("Which AI providers can transcribe audio"))
  // Everything a first-time user needs sits above it.
  const above = markup.split('data-testid="codevalanche-voice-advanced"')[0] ?? ""
  assert.ok(above.includes("Where should your voice be turned into text?"))
  assert.ok(above.includes("Language you speak"))
  assert.ok(above.includes("Read replies aloud"))
})

test("render: a removed voice-mode shortcut says so instead of printing nothing", () => {
  const markup = renderVoiceSection({
    status: statusPayload(),
    shortcut: { platform: "other", chord: null, label: null, customised: true },
  })
  assert.match(markup, /data-testid="codevalanche-voice-shortcut"[^>]*>None</)
  assert.ok(markup.includes("Reset"), "a customised shortcut offers Reset")
})

test("render: nothing the user can set is editable while the settings file cannot be written", () => {
  const markup = renderVoiceSection({ status: statusPayload(), canSaveVoiceSettings: false })
  assert.match(markup, /<fieldset[^>]*disabled=""/)
  assert.match(markup, /role="switch" aria-checked="true" aria-labelledby="codevalanche-voice-read-aloud"[^>]*disabled=""/)
})

test("render: an incomplete voice inventory shows the installed engine, retry and no destructive controls", async () => {
  const item = CAPTURED_VARIANT
  const installed = [{ modelId: item.id, sizeBytes: 500_000_000, installedAt: "2026-08-01T00:00:00.000Z" }]
  const full = statusPayload({ variants: [item], installed })
  const result = await readVoiceSettings(Response.json({ ...full, jobs: [{ modelId: "broken", phase: "future" }] }))
  assert.equal(result.status, null)
  for (const status of [null, full]) {
    const markup = renderVoiceSection({
      status, inventoryIncomplete: true, installedPreview: status ? undefined : result.partial,
      error: createCodevalancheVoiceEngineFailureMessage({ status: 503, message: null }),
    })
    assert.ok(markup.includes("Retry"))
    assert.ok(markup.includes('data-voice-variant="' + item.id + '"'))
    assert.ok(markup.includes("installed Aug 1, 2026"))
    assert.ok(!markup.includes('aria-label="Remove '))
    assert.ok(!markup.includes('data-testid="codevalanche-voice-status-download"'))
    assert.ok(!markup.includes('data-voice-variant="broken"'))
  }
})
