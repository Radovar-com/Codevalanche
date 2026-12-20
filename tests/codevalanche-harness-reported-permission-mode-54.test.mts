import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT,
  buildCodevalancheHarnessPermissionModeEnvelope,
  findLatestCodevalancheHarnessPermissionModeReport,
  readCodevalancheHarnessPermissionModeEnvelope,
  readClaudeInitializePermissionMode,
  readCodexActivePermissionProfileId,
  readCodexConfiguredPermissionMode,
  readCodexThreadPermissionModeReport,
  reportsCodevalancheHarnessPermissionMode,
} from "../lib/agent/codevalancheHarnessPermissionModeReport.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID as HARNESS_DEFAULT } from "../lib/ai/codevalancheNativePermission.ts"
import { createClaudeCliStreamCollector } from "../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts"
import { createEmptyCodevalancheAgentRunState } from "../lib/agent/codevalancheAgentRunStateReducer.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  readCodevalancheStudioRememberedHarnessMode,
  rememberCodevalancheStudioHarnessMode,
  resolveCodevalancheStudioEffectiveHarnessMode,
  resolveCodevalancheStudioNativePermissionPickerView,
} from "../app/studio/_components/codevalancheStudioNativePermissionModel.ts"
import { createCodevalancheTranslator } from "../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../lib/localization/codevalancheLocaleCatalog.ts"
import { CLAUDE_INITIALIZE, CLAUDE_INIT } from "./fixtures/claude-code-2.1.296-permission-protocol.evidence.mts"

/**
 * Owner, 11 Oct 2026 (replacing #54's "Harness default" row): the picker lists
 * only the harness's own modes, and with nothing picked shows the one the
 * harness itself runs under, as the harness says it. Claude Code says it in its
 * `initialize` answer before any run and in `system/init` on each run
 * (evidenced in 2.1.296); Codex in its merged config before any run and in its
 * thread answer (profile + approval policy + reviewer). Only a run launched
 * without a Codevalanche mode reports, so the mode is always the harness's own.
 */

const ROOT = path.resolve(import.meta.dirname, "..")
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/gu, "\n")
const english = createCodevalancheTranslator("en")
const SESSION = CLAUDE_INIT.session_id

function stdoutEvent(seq: number, chunk: string): CodevalancheAgentEvent {
  return { runId: "run_54", seq, kind: "tool.stdout", payload: { chunk }, createdAt: new Date(0).toISOString() } as unknown as CodevalancheAgentEvent
}

function claudeInit(launchPermissionMode: string | null | undefined, permissionMode: unknown = "acceptEdits") {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({
    started() {}, stdout(chunk) { stdout.push(chunk) }, stderr() {}, evidence() {}, exited() {},
  }, {
    publishSubscriptionUsage: false,
    usageEnv: {},
    expectedIdentity: { modelId: "claude-opus-5", sessionId: SESSION, abort: () => {} },
    ...(launchPermissionMode === undefined ? {} : { launchPermissionMode }),
  })
  collector.ingestStdout(`${JSON.stringify({ ...CLAUDE_INIT, permissionMode })}\n`)
  return stdout.map((chunk) => readCodevalancheHarnessPermissionModeEnvelope(chunk)).filter((report) => report !== null)
}

function pickerTrigger(input: { harnessId: string; catalog: unknown; selectedProfileId: string | null; harnessMode: unknown; harnessModeStatus?: "loading" | "ready" }) {
  const view = resolveCodevalancheStudioNativePermissionPickerView({
    harnessId: input.harnessId,
    catalog: input.catalog as never,
    selectedProfileId: input.selectedProfileId,
    policyReady: true,
    harnessMode: input.harnessMode as never,
    harnessModeStatus: input.harnessModeStatus,
  })
  const label = (row: { labelKey: string | null; fallbackLabel: string | null }) => row.labelKey ? english.t(row.labelKey as never) : row.fallbackLabel || ""
  // The picker's own wording: the trigger names one mode, and nothing beside it.
  return { text: label(view.trigger), tone: view.trigger.tone, checked: view.checkedProfileId, rows: view.rows.map((row) => row.id) }
}

const CLAUDE_CATALOG = {
  harnessId: "claude-code",
  providerSupported: true,
  profiles: ["manual", "auto", "acceptEdits", "plan", "bypassPermissions"].map((id) => ({ id, description: id, allowed: true })),
}
const CODEX_CATALOG = {
  harnessId: "codex",
  providerSupported: true,
  profiles: [":read-only", ":workspace", ":danger-full-access"].map((id) => ({ id, description: id, allowed: true })),
}

test("#54: the report is one bounded stdout line; only a run launched with no Codevalanche mode reports", () => {
  const line = buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "claude-code", modeId: "acceptEdits" })
  assert.ok(line?.endsWith("\n") && line.includes(CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT))
  assert.deepEqual(readCodevalancheHarnessPermissionModeEnvelope(line!), { harnessId: "claude-code", modeId: "acceptEdits" })
  assert.deepEqual(readCodevalancheHarnessPermissionModeEnvelope(buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "codex", modeId: ":workspace" })!), { harnessId: "codex", modeId: ":workspace" })
  for (const modeId of ["", "plan\"}\n{", HARNESS_DEFAULT, "x".repeat(80), "a b"]) {
    assert.equal(buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "claude-code", modeId }), null, modeId)
  }
  // Owner, 11 Oct 2026: every harness with a mode of its own reports it; ZCode too (its session `mode`).
  assert.deepEqual(readCodevalancheHarnessPermissionModeEnvelope(buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "zcode", modeId: "build" })!), { harnessId: "zcode", modeId: "build" })
  assert.equal(readCodevalancheHarnessPermissionModeEnvelope(JSON.stringify({ format: CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT, harnessId: "gemini", modeId: "plan" })), null)
  assert.equal(reportsCodevalancheHarnessPermissionMode(null), true, "nothing chosen: the harness's own setting")
  assert.equal(reportsCodevalancheHarnessPermissionMode(HARNESS_DEFAULT), true, "the Harness default row")
  assert.equal(reportsCodevalancheHarnessPermissionMode("plan"), false, "a chosen mode would only be echoed back")
  assert.equal(reportsCodevalancheHarnessPermissionMode(undefined), false, "a caller that does not report")
})

test("#54 Claude Code: the init frame's permissionMode is reported for a run launched on the harness's own setting", () => {
  assert.deepEqual(claudeInit(null), [{ harnessId: "claude-code", modeId: "acceptEdits" }])
  assert.deepEqual(claudeInit(HARNESS_DEFAULT, "default"), [{ harnessId: "claude-code", modeId: "default" }])
  assert.deepEqual(claudeInit("plan", "plan"), [], "launched with a mode: nothing to report")
  assert.deepEqual(claudeInit(undefined), [], "a collector that was not asked reports nothing")
  assert.deepEqual(claudeInit(null, 42), [], "a malformed mode is not reported")
})

test("#54: the run's projection carries the latest report, and none before one exists", () => {
  const state = { ...createEmptyCodevalancheAgentRunState(), runId: "run_54" }
  const first = buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "claude-code", modeId: "plan" })!
  const second = buildCodevalancheHarnessPermissionModeEnvelope({ harnessId: "claude-code", modeId: "acceptEdits" })!
  const events = [stdoutEvent(1, "plain output\n"), stdoutEvent(2, first), stdoutEvent(3, second)]
  assert.deepEqual(findLatestCodevalancheHarnessPermissionModeReport(events), { harnessId: "claude-code", modeId: "acceptEdits" })
  assert.deepEqual(buildCodevalancheAgentStudioProjection({ state, events }).harnessPermissionMode, { harnessId: "claude-code", modeId: "acceptEdits" })
  assert.equal("harnessPermissionMode" in buildCodevalancheAgentStudioProjection({ state, events: [stdoutEvent(1, "plain output\n")] }), false)
  // The composer hands the projection's report to the picker; no new prop, no new layout.
  assert.match(read("app/studio/_components/CodevalancheStudioChatComposerView.tsx"), /reportedMode=\{input\.desktopAgentProjection\?\.harnessPermissionMode \?\? null\}/u)
})

// Owner, 11 Oct 2026: the picker lists exactly the harness's own modes. With
// nothing picked, the row of the mode the harness reports it runs in is the
// checked one, and the trigger names it as that row does; a mode that is no row
// is named the harness's own way and checks nothing; before the harness has
// said, nothing is guessed.
test("picker: only the harness's own modes; with nothing picked, the mode the harness reports is the checked row", () => {
  const claude = (harnessMode: unknown, selectedProfileId: string | null = HARNESS_DEFAULT, harnessModeStatus?: "loading" | "ready") =>
    pickerTrigger({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId, harnessMode, harnessModeStatus })
  assert.deepEqual(claude(null).rows, ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"], "no row of Codevalanche's")
  assert.deepEqual(claude(null), { text: "", tone: "neutral", checked: null, rows: claude(null).rows }, "the harness has not said: the icon alone, no row checked")
  assert.equal(claude(null, HARNESS_DEFAULT, "loading").text, "Checking permissions…", "while it is being asked, the existing checking words")
  assert.deepEqual(claude({ harnessId: "claude-code", modeId: "acceptEdits" }), { text: "Accept edits", tone: "neutral", checked: "acceptEdits", rows: claude(null).rows })
  const manual = claude({ harnessId: "claude-code", modeId: "default" })
  assert.deepEqual([manual.text, manual.checked], ["Manual", "manual"], "Claude Code reports its \"Manual\" mode as `default`")
  assert.deepEqual(claude({ harnessId: "claude-code", modeId: "bypassPermissions" }).tone, "warning", "a risky mode keeps its tone")
  const dontAsk = claude({ harnessId: "claude-code", modeId: "dontAsk" })
  assert.deepEqual([dontAsk.text, dontAsk.checked], ["Don’t ask", null], "a hidden mode is named, and no row is checked")
  assert.equal(claude({ harnessId: "claude-code", modeId: "acceptEdits" }, null).checked, "acceptEdits", "nothing remembered: the same")
  // A picked mode names itself; a report for another harness, or a malformed one, is not this one's.
  assert.deepEqual(claude({ harnessId: "claude-code", modeId: "acceptEdits" }, "plan").checked, "plan")
  assert.equal(claude({ harnessId: "claude-code", modeId: "acceptEdits" }, "plan").text, "Plan")
  assert.deepEqual(claude({ harnessId: "codex", modeId: ":workspace" }).checked, null)
  assert.equal(claude({ harnessId: "claude-code", modeId: "plan\"}" }).text, "")

  // Codex: a built-in row is its profile AND its approval policy AND reviewer.
  const codex = (mode: Record<string, unknown>) => pickerTrigger({ harnessId: "codex", catalog: CODEX_CATALOG, selectedProfileId: HARNESS_DEFAULT, harnessMode: { harnessId: "codex", ...mode } })
  assert.deepEqual(codex({ modeId: ":read-only" }).rows, [":read-only", ":workspace", ":danger-full-access"])
  const readOnly = codex({ modeId: ":read-only", approvalPolicy: "on-request", approvalsReviewer: "user" })
  assert.equal(readOnly.checked, ":read-only")
  assert.equal(readOnly.text, english.t("studio.permission.codex.askApproval.label" as never))
  assert.equal(codex({ modeId: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "auto_review" }).checked, ":workspace")
  assert.equal(codex({ modeId: ":danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" }).checked, ":danger-full-access")
  const ownWorkspace = codex({ modeId: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "user" })
  // Owner, 20 Oct 2026 (1.0.1): other approval settings are not that row (no
  // row checked), but the pill still reads the menu's name for that sandbox.
  assert.deepEqual([ownWorkspace.text, ownWorkspace.checked], ["Approve for me", null])
  assert.deepEqual(codex({ modeId: ":danger-full-access", approvalPolicy: "on-request", approvalsReviewer: "user" }), {
    text: "Full access", tone: "warning", checked: null, rows: [":read-only", ":workspace", ":danger-full-access"],
  })
  assert.deepEqual([codex({ modeId: ":read-only" }).text, codex({ modeId: ":read-only" }).checked], ["Ask for approval", null], "unknown approval settings are not assumed")
  const legacy = codex({ modeId: "workspace-write", approvalPolicy: "never", legacySandbox: true })
  assert.deepEqual([legacy.text, legacy.checked, legacy.tone], ["Approve for me", null, "neutral"], "a legacy sandbox_mode is no profile: no row checked")
  assert.deepEqual(codex({ modeId: "danger-full-access", approvalPolicy: "never", legacySandbox: true }), {
    text: "Full access", tone: "warning", checked: null, rows: [":read-only", ":workspace", ":danger-full-access"],
  })
  assert.equal(codex({ modeId: "read-only", legacySandbox: true }).text, "Ask for approval")
  assert.equal(codex({ modeId: "my-team-profile" }).text, "my-team-profile", "a custom profile's id is the only name it has")

  const picker = read("app/studio/_components/CodevalancheStudioNativePermissionPicker.tsx")
  assert.doesNotMatch(picker, / · |defaultBadge|default-chip/u, "no suffix and no Default chip of Codevalanche's")
  assert.match(picker, /<DropdownMenuRadioGroup value=\{checkedProfileId \?\? ""\}/u)
  assert.match(picker, /if \(idle \|\| view\.hidden\) return null/u)
})

test("picker: the Codex pill reads the menu's own name in every language, never a raw sandbox id (owner, 20 Oct 2026)", () => {
  const RAW = /danger-full-access|workspace-write|read-only|on-request|never|:workspace/u
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const translator = createCodevalancheTranslator(locale)
    for (const harnessMode of [
      { modeId: "danger-full-access", approvalPolicy: "never", legacySandbox: true },
      { modeId: "workspace-write", approvalPolicy: "on-request", legacySandbox: true },
      { modeId: "read-only", legacySandbox: true },
      { modeId: ":danger-full-access", approvalPolicy: "on-request", approvalsReviewer: "user" },
      { modeId: ":workspace", approvalPolicy: "never", approvalsReviewer: "user" },
      { modeId: ":read-only" },
    ]) {
      const view = resolveCodevalancheStudioNativePermissionPickerView({
        harnessId: "codex", catalog: CODEX_CATALOG as never, selectedProfileId: HARNESS_DEFAULT, policyReady: true,
        harnessMode: { harnessId: "codex", ...harnessMode } as never,
      })
      const sandbox = harnessMode.modeId.replace(/^:/u, "").replace("workspace-write", "workspace")
      const row = view.rows.find((candidate) => candidate.id === `:${sandbox}`)!
      assert.ok(view.trigger.labelKey, `${locale} ${harnessMode.modeId}: a localized name`)
      const text = translator.t(view.trigger.labelKey as never)
      assert.equal(text, translator.t(row.labelKey as never), `${locale} ${harnessMode.modeId}: the menu row's name`)
      assert.doesNotMatch(text, RAW, `${locale} ${harnessMode.modeId}`)
    }
  }
})

test("picker: a harness with no modes of its own gets no control, never a mode of Codevalanche's", () => {
  for (const harnessId of ["gemini-cli", "deepseek-harness", "grok"]) {
    const view = resolveCodevalancheStudioNativePermissionPickerView({
      harnessId, catalog: { harnessId, providerSupported: false, profiles: [] }, selectedProfileId: null, policyReady: true,
    })
    assert.equal(view.hidden, true, harnessId)
    assert.deepEqual(view.rows, [])
  }
})

test("the harness's own mode before any run: Claude Code's initialize answer, Codex's merged config", () => {
  for (const sample of CLAUDE_INITIALIZE) {
    const mode = readClaudeInitializePermissionMode(sample.response)
    assert.deepEqual(mode, { harnessId: "claude-code", modeId: sample.mode })
    assert.equal(pickerTrigger({ harnessId: "claude-code", catalog: CLAUDE_CATALOG, selectedProfileId: null, harnessMode: mode }).text, sample.label)
  }
  assert.deepEqual(readClaudeInitializePermissionMode({ commands: [], current_permission_mode: "default" }), { harnessId: "claude-code", modeId: "default" })
  assert.deepEqual(readClaudeInitializePermissionMode({ current_permission_mode: "acceptEdits" }), { harnessId: "claude-code", modeId: "acceptEdits" })
  assert.equal(readClaudeInitializePermissionMode({ commands: [] }), null, "an older CLI says nothing")
  assert.equal(readClaudeInitializePermissionMode({ current_permission_mode: "plan\"}" }), null)

  // Codex 0.156.1 (measured in throwaway homes): a profile set alone runs on-request / user.
  assert.deepEqual(readCodexConfiguredPermissionMode({ default_permissions: ":workspace", sandbox_mode: null, approval_policy: null, approvals_reviewer: null }),
    { harnessId: "codex", modeId: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "user" })
  assert.deepEqual(readCodexConfiguredPermissionMode({ default_permissions: ":workspace", approval_policy: "on-request", approvals_reviewer: "auto_review" }),
    { harnessId: "codex", modeId: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "auto_review" })
  assert.deepEqual(readCodexConfiguredPermissionMode({ default_permissions: null, sandbox_mode: "workspace-write", approval_policy: "never" }),
    { harnessId: "codex", modeId: "workspace-write", approvalPolicy: "never", legacySandbox: true })
  assert.equal(readCodexConfiguredPermissionMode({ default_permissions: null, sandbox_mode: null, approval_policy: null }), null,
    "Codex's built-in default is known only from its thread answer")
  assert.deepEqual(readCodexThreadPermissionModeReport({ activePermissionProfile: { id: ":read-only" }, approvalPolicy: "on-request", approvalsReviewer: "user" }),
    { harnessId: "codex", modeId: ":read-only", approvalPolicy: "on-request", approvalsReviewer: "user" })
  assert.deepEqual(readCodexThreadPermissionModeReport({ activePermissionProfile: { id: "my-team" }, approvalPolicy: { granular: { sandbox_approval: true } } }),
    { harnessId: "codex", modeId: "my-team", approvalPolicy: "granular" })
  assert.equal(readCodexThreadPermissionModeReport({ activePermissionProfile: null, approvalPolicy: "never" }), null)
})

test("which report stands for the harness's own mode, and what is remembered of it", () => {
  const fresh = { harnessId: "codex", modeId: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "auto_review" } as const
  const reported = { harnessId: "codex", modeId: ":read-only", approvalPolicy: "on-request", approvalsReviewer: "user" } as const
  assert.deepEqual(resolveCodevalancheStudioEffectiveHarnessMode({ harnessId: "codex", fresh, reported, remembered: null }), reported, "the actual run report overrides pre-run configuration")
  assert.deepEqual(resolveCodevalancheStudioEffectiveHarnessMode({ harnessId: "codex", fresh: null, reported, remembered: fresh }), reported, "then this conversation's latest run")
  assert.deepEqual(resolveCodevalancheStudioEffectiveHarnessMode({ harnessId: "codex", fresh: undefined, reported: null, remembered: fresh }), fresh, "then the last one remembered")
  assert.equal(resolveCodevalancheStudioEffectiveHarnessMode({ harnessId: "zcode", fresh, reported, remembered: null }), null, "never another harness's")

  const store = new Map<string, string>()
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) } }
  const scope = { harnessId: "zcode", connectionId: "acct-1", workspaceRoot: "C:/work/a" }
  assert.equal(readCodevalancheStudioRememberedHarnessMode(scope, storage), null)
  rememberCodevalancheStudioHarnessMode(scope, { harnessId: "zcode", modeId: "build" }, storage)
  assert.deepEqual(readCodevalancheStudioRememberedHarnessMode(scope, storage), { harnessId: "zcode", modeId: "build" })
  assert.equal(readCodevalancheStudioRememberedHarnessMode({ ...scope, workspaceRoot: "C:/work/b" }, storage), null, "per project")
  assert.equal(readCodevalancheStudioRememberedHarnessMode({ ...scope, connectionId: "acct-2" }, storage), null, "per connection")
  rememberCodevalancheStudioHarnessMode(scope, { harnessId: "codex", modeId: ":workspace" }, storage)
  assert.deepEqual(readCodevalancheStudioRememberedHarnessMode(scope, storage), { harnessId: "zcode", modeId: "build" }, "another harness's report is not kept under this one")
  const throwing = { getItem: () => { throw new Error("denied") }, setItem: () => { throw new Error("denied") } }
  assert.equal(readCodevalancheStudioRememberedHarnessMode(scope, throwing), null)
  assert.doesNotThrow(() => rememberCodevalancheStudioHarnessMode(scope, { harnessId: "zcode", modeId: "plan" }, throwing))
})
