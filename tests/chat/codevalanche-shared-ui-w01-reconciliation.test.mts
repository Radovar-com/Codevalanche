// M-FE W01: every audited native position is reconciled against current semantics,
// stale exceptions for removed branches are gone, and a changed position still
// invalidates its exception.
import assert from "node:assert/strict"
import "../_helpers/repair-r13/L14/_loader/register.mts"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { PLATFORM_FOCUS_RING_CLASS } from "../../lib/ui/interaction-styles.ts"
import { analyzeCodevalancheSharedUiSource, scanCodevalancheSharedUi } from "../../scripts/verify-codevalanche-shared-ui.mjs"

const root = path.resolve(import.meta.dirname, "../..")
const contract = JSON.parse(readFileSync(path.join(root, "scripts/codevalanche-shared-ui-contract.json"), "utf8"))
const report = scanCodevalancheSharedUi({ root, contract })

// Local-model settings controls arrived after the audit and belong to that lane's own review.
const OUT_OF_W01_SCOPE = /CodevalancheDesktopLocalAi(ModelSettings|RuntimePane)\.tsx$/u

const AUDITED = [
  "app/studio/_components/CodevalancheResponseTimelineRunRows.tsx",
  "app/studio/_components/CodevalancheStudioAssistantVideoFilePlayer.tsx",
  "app/studio/_components/CodevalancheStudioEffortPicker.tsx",
  "app/studio/_components/CodevalancheStudioModelPicker.tsx",
  "app/studio/_components/CodevalancheStudioPromptTimeline.tsx",
  "app/studio/_components/CodevalancheStudioSearchReplacePanel.tsx",
  "app/studio/settings/_components/CodevalancheAppArchiveSection.tsx",
  "app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsBrowserHistoryPage.tsx",
  "app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx",
]

test("W01 none of the 16 audited positions is a current finding", () => {
  const stray = report.findings.filter((item: { path: string }) => AUDITED.includes(item.path))
  assert.deepEqual(stray.map((item: { path: string; line: number; rule: string }) => `${item.path}:${item.line} ${item.rule}`), [])
})

test("W01 the only remaining findings are the post-audit local-model controls, reported rather than excepted", () => {
  const rest = report.findings.filter((item: { path: string }) => !OUT_OF_W01_SCOPE.test(item.path))
  assert.deepEqual(rest, [])
})

test("W01 no exception is stale: every named exception matches a current position", () => {
  assert.deepEqual(
    [...report.exceptions, ...report.interactionExceptions].filter((item: { matched: boolean }) => !item.matched).map((item: { id: string }) => item.id),
    [],
  )
  // native-54 was the voice routing radio; the route is a labelled Select since lot 22 (owner, 16 Oct 2026).
  for (const gone of ["native-28", "native-38", "native-50", "native-53", "native-54"]) {
    assert.equal(contract.exceptions.some((item: { id: string }) => item.id === gone), false, `${gone} described a removed branch`)
  }
})

// Tipar 12: this used to slice the row's source and look for `focus-visible:ring-0` (a fingerprint). It now
// renders the real row and reads the link a keyboard user lands on.
test("W01 the background-work link keeps the shared visible focus ring", async () => {
  const { BackgroundWorkRow } = await import("../../app/studio/_components/CodevalancheResponseTimelineRunRows.tsx")
  const part = { kind: "background_work", id: "background_work:run_1:running", row: { state: "running", tone: "neutral", label: "npm run dev is still running", closure: null, hint: null, actions: [{ kind: "move_to_preview", label: "Move to preview" }] } }
  const markup = renderToStaticMarkup(createElement(BackgroundWorkRow as never, { part, pendingAction: null, onRunAction: () => {}, onAction: () => {} } as never))
  const link = /<button[^>]*class="([^"]*)"[^>]*>Move to preview<\/button>/u.exec(markup)
  assert.ok(link, markup)
  const classes = new Set(link[1].split(/\s+/u))
  for (const ring of PLATFORM_FOCUS_RING_CLASS.split(/\s+/u)) assert.ok(classes.has(ring), `focus ring class ${ring} reaches the link`)
  assert.equal(classes.has("focus-visible:ring-0"), false)
})

test("W01 control: replacing the adopted Archive checkbox with a local input is flagged", () => {
  const file = "app/studio/settings/_components/CodevalancheAppArchiveSection.tsx"
  const source = readFileSync(path.join(root, file), "utf8")
  const options = { path: file, exceptions: contract.exceptions, reachability: "module-reachable", mountingEvidence: [] }
  const before = analyzeCodevalancheSharedUiSource({ ...options, source }).findings.length
  const changed = analyzeCodevalancheSharedUiSource({ ...options, source: source.replace("<Checkbox", '<input type="checkbox"') }).findings.length
  assert.ok(changed > before, "the guarded Archive row must keep consuming the shared Checkbox")
})

test("common settings forms use the library's checkbox or file field", () => {
  const names = ["CodevalancheOnboardingCards.tsx", "codevalancheStudioAutomationForm.tsx",
    "CodevalancheGuestAdoptionDialog.tsx", "CodevalancheDesktopSafeResetSection.tsx",
    "CodevalancheDesktopSettingsGeneralSection.tsx", "CodevalancheProfileSettingsPanel.tsx",
    "CodevalancheProvideFeedbackPanel.tsx", "ProviderSubscriptionShared.tsx", "CodevalancheDesktopSettingsBrowserHistoryPage.tsx"]
  const targets = report.nativeControls.filter(item => names.includes(path.basename(item.path)))
  assert.deepEqual(targets.filter(item => /(?:file|checkbox)/.test(item.exception?.context ?? "")
    || ["native-2", "native-18", "native-19", "native-32", "native-70", "native-71"].includes(item.exception?.id ?? ""))
    .map(item => `${item.path}:${item.line}`), [])
})

test("a failed run uses the common error mark instead of a working animation", async () => {
  const { LiveRow } = await import("../../app/studio/_components/CodevalancheResponseTimelineRunRows.tsx")
  const part = { kind: "live", id: "live:failed", label: "Run failed", detail: null, durationLabel: null,
    tone: "danger", canCancel: false, cancelRequested: false, headline: null, activity: null } as const
  const markup = renderToStaticMarkup(createElement(LiveRow, { part, providerDriverId: null }))
  assert.match(markup, /data-app-icon="ErrorNotice"/u)
  assert.doesNotMatch(markup, /data-app-icon="(?:LoaderCircle|WorkingVerbMark)"/u)
})
