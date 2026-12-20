import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import ts from "typescript"

import { unarchiveCodevalancheAppArchiveEntries } from "../../app/studio/settings/_components/codevalancheAppArchiveModel.ts"
import {
  buildCodevalancheDesktopSettingsRestorePlan,
  readCodevalancheDesktopSettingsDefaultsEvidence,
  type CodevalancheDesktopSettingsRestoreScope,
} from "../../lib/desktop/codevalancheDesktopSettingsRestoreDefaults.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { DEFAULT_CODEVALANCHE_THEME_STATE } from "../../lib/ui/theme-state.ts"
import { EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP } from "../../lib/ui/keyboard-keymap.ts"
import { CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES } from "../../lib/ui/activity-inbox-preferences.ts"

const AUTOMATION = "app/studio/settings/_components/CodevalancheDesktopSettingsArchiveAutomationSection.tsx"

/**
 * 16.7 — a recovery that half worked must keep what it could not do.
 *
 * The Undo handler is run as shipped, with the REAL batch helper underneath it
 * and a synthetic transport: one conversation restores, one is refused. No
 * conversation of the user's is read, archived or restored.
 */
async function loadUndoSweep(bindings: Record<string, unknown>) {
  const source = await fs.readFile(AUTOMATION, "utf8")
  const tree = ts.createSourceFile(AUTOMATION, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "undoSweep") declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration, "the automation section must still declare undoSweep")
  const code = ts.transpileModule(declaration, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return new Function(...Object.keys(bindings), `${code};return undoSweep`)(...Object.values(bindings)) as
    () => Promise<void>
}

const RESTORABLE = { workspaceId: "synthetic-workspace", conversationId: "restorable" }
const REFUSED = { workspaceId: "synthetic-workspace", conversationId: "refused" }

const partialFetch = async (url: string) => (url.endsWith("/restorable")
  ? { ok: true, json: async () => ({ ok: true, conversation: { id: "restorable", archived: false } }) }
  : { ok: false, json: async () => ({ ok: false, error: "synthetic_restore_refused" }) })

function undoBindings(summaryHolder: { current: Record<string, unknown> | null }) {
  const errors: unknown[] = []
  const refreshes = { count: 0 }
  return {
    bindings: {
      summary: summaryHolder.current,
      setSummary: (next: unknown) => {
        summaryHolder.current = typeof next === "function"
          ? (next as (current: unknown) => Record<string, unknown> | null)(summaryHolder.current)
          : next as Record<string, unknown> | null
      },
      setBusy: () => {},
      setError: (value: unknown) => { if (value) errors.push(value) },
      translator: { t: (key: string) => key },
      fetchImpl: partialFetch,
      unarchiveCodevalancheAppArchiveEntries,
      input: { onArchiveChanged: () => { refreshes.count += 1 } },
    },
    errors,
    refreshes,
  }
}

test("Undo after a partial restore keeps the refused conversation as the retry target", async () => {
  const summaryHolder = {
    current: {
      archivedCount: 2,
      failedCount: 0,
      thresholdDays: 30,
      projectCount: 1,
      reversible: true,
      undo: [RESTORABLE, REFUSED],
      failures: [],
    } as Record<string, unknown> | null,
  }
  const { bindings, errors, refreshes } = undoBindings(summaryHolder)
  const undoSweep = await loadUndoSweep(bindings)
  await undoSweep()

  const summary = summaryHolder.current
  assert.ok(summary, "a partial Undo must not erase the result the user is looking at")
  assert.deepEqual(summary.undo, [REFUSED], "only what could not be restored may be retried")
  assert.equal(summary.reversible, true, "the retry control stays available for the remaining rows")
  assert.equal(summary.archivedCount, 1, "the partial result says how many are still archived")
  assert.ok(errors.length > 0, "a refused restore is reported, the way the ordinary batch restore reports it")
  assert.equal(refreshes.count, 1, "the archive list still re-reads")
})

test("Undo that fully succeeds still clears the summary and says nothing failed", async () => {
  const summaryHolder = {
    current: {
      archivedCount: 1,
      failedCount: 0,
      thresholdDays: 30,
      projectCount: 1,
      reversible: true,
      undo: [RESTORABLE],
      failures: [],
    } as Record<string, unknown> | null,
  }
  const { bindings, errors, refreshes } = undoBindings(summaryHolder)
  const undoSweep = await loadUndoSweep(bindings)
  await undoSweep()
  assert.equal(summaryHolder.current, null, "nothing is left archived, so nothing is left to undo")
  assert.deepEqual(errors, [])
  assert.equal(refreshes.count, 1)
})

test("a retried Undo restores only the rows that were left, and clears when they land", async () => {
  const summaryHolder = {
    current: {
      archivedCount: 1,
      failedCount: 0,
      thresholdDays: 30,
      projectCount: 1,
      reversible: true,
      undo: [REFUSED],
      failures: [],
    } as Record<string, unknown> | null,
  }
  const requested: string[] = []
  const { bindings, refreshes } = undoBindings(summaryHolder)
  const undoSweep = await loadUndoSweep({
    ...bindings,
    fetchImpl: async (url: string) => {
      requested.push(url)
      return { ok: true, json: async () => ({ ok: true, conversation: { id: "refused", archived: false } }) }
    },
  })
  await undoSweep()
  assert.equal(requested.length, 1, "the retry touches only the rows that are still archived")
  assert.ok(requested[0]?.endsWith("/refused"))
  assert.equal(summaryHolder.current, null)
  assert.equal(refreshes.count, 1)
})

// ---------------------------------------------------------------------------
// Restore Defaults: the Local AI card must say what it actually covers
// ---------------------------------------------------------------------------

test("the Local AI reset names its scope instead of claiming the whole section", () => {
  const scope: CodevalancheDesktopSettingsRestoreScope = {
    desktopSettings: createDefaultCodevalancheDesktopSettings(),
    appearance: DEFAULT_CODEVALANCHE_THEME_STATE,
    shortcuts: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
    voice: { enginePreference: "auto" },
    import: { autosyncEnabled: false },
    activityInbox: CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES,
  }
  const evidence = readCodevalancheDesktopSettingsDefaultsEvidence()
  const localAi = buildCodevalancheDesktopSettingsRestorePlan({ section: "localAi", scope, evidence })
  assert.equal(localAi.canRestore, false, "a default document has nothing for this card to restore")
  const reason = localAi.disabledReason ?? ""
  assert.notEqual(
    reason,
    "This section already matches its defaults.",
    "the blanket sentence claims context, idle unload and guardrails this reset never touches",
  )
  assert.match(reason, /role default/iu)
  assert.match(reason, /coding/iu)
  assert.match(reason, /idle unload|default context|guardrail/iu)

  const general = buildCodevalancheDesktopSettingsRestorePlan({ section: "general", scope, evidence })
  if (general.ownership === "keys" && !general.canRestore) {
    assert.match(
      general.disabledReason ?? "",
      /already matches its defaults|cannot resolve a default/u,
      "sections whose reset does cover them keep their existing wording",
    )
  }
})
