import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import ts from "typescript"

const ROOT = path.join(import.meta.dirname, "..", "..")
const COMPONENT_PATH = "app/studio/settings/_components/CodevalancheDesktopSettingsArchiveAutomationSection.tsx"
const nodeRequire = createRequire(import.meta.url)

function loadController(): (input: {
  settings: { autoArchiveInactiveConversations: boolean; archiveAfterDays: number }
  onChange: (next: { autoArchiveInactiveConversations: boolean; archiveAfterDays: number }) => boolean | Promise<boolean>
  eligible: readonly unknown[]
  applySweep: (eligible: readonly unknown[]) => Promise<readonly unknown[]>
}) => Promise<{ ok: true; outcomes: readonly unknown[] } | { ok: false; reason: string }> {
  const source = readFileSync(path.join(ROOT, COMPONENT_PATH), "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: COMPONENT_PATH,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  const runtimeRequire = (specifier: string) => {
    if (specifier === "react" || specifier === "react/jsx-runtime") return nodeRequire(specifier)
    return {}
  }
  new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
  return moduleRecord.exports.confirmCodevalancheArchiveSweep as ReturnType<typeof loadController>
}

test("first-enable confirmation does not sweep when settings persistence resolves false", async () => {
  const confirm = loadController()
  let applyCalls = 0

  const result = await confirm({
    settings: { autoArchiveInactiveConversations: false, archiveAfterDays: 7 },
    onChange: async () => false,
    eligible: [{ conversationId: "conversation-1" }],
    applySweep: async () => {
      applyCalls += 1
      return []
    },
  })

  assert.deepEqual(result, { ok: false, reason: "settings.archive.autoArchive.saveFailed" })
  assert.equal(applyCalls, 0)
})

test("first-enable confirmation does not report success when settings persistence rejects", async () => {
  const confirm = loadController()
  let applyCalls = 0

  const result = await confirm({
    settings: { autoArchiveInactiveConversations: false, archiveAfterDays: 7 },
    onChange: async () => { throw new Error("disk full") },
    eligible: [{ conversationId: "conversation-1" }],
    applySweep: async () => {
      applyCalls += 1
      return []
    },
  })

  assert.deepEqual(result, { ok: false, reason: "settings.archive.autoArchive.saveFailed" })
  assert.equal(applyCalls, 0)
})

function loadModule(): Record<string, unknown> {
  const source = readFileSync(path.join(ROOT, COMPONENT_PATH), "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: COMPONENT_PATH,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  const runtimeRequire = (specifier: string) => {
    if (specifier === "react" || specifier === "react/jsx-runtime") return nodeRequire(specifier)
    return {}
  }
  new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
  return moduleRecord.exports
}

test("R2-11: lowering Archive after while auto-archive is on is previewed first; every other change saves at once", () => {
  const decide = loadModule().resolveCodevalancheArchiveDaysChange as (
    settings: { autoArchiveInactiveConversations: boolean; archiveAfterDays: number },
    days: number,
  ) => "save" | "preview"
  assert.equal(decide({ autoArchiveInactiveConversations: true, archiveAfterDays: 30 }, 7), "preview", "30 -> 7 would archive within a minute")
  assert.equal(decide({ autoArchiveInactiveConversations: true, archiveAfterDays: 7 }, 30), "save", "raising archives nothing new")
  assert.equal(decide({ autoArchiveInactiveConversations: false, archiveAfterDays: 30 }, 7), "save", "with auto-archive off nothing is archived")

  const source = readFileSync(path.join(ROOT, COMPONENT_PATH), "utf8")
  // Both the quick buttons and the custom field go through the same decision.
  assert.match(source, /onValueChange=\{\(value\) => \{[\s\S]*?setCustomDraft\(null\)\s*setCustomError\(null\)\s*changeDays\(Number\(value\)\)/)
  assert.match(source, /setCustomDraft\(null\)\s*changeDays\(validation\.days\)/)
  assert.doesNotMatch(source, /void input\.onChange\(\{ \.\.\.input\.settings, archiveAfterDays: (?:days|validation\.days) \}\)/, "no path saves a lower value unseen")
})

test("R2-11: confirming a lower threshold saves exactly that threshold, then sweeps", async () => {
  const confirm = loadController() as unknown as (input: Record<string, unknown>) => Promise<{ ok: boolean }>
  const saved: unknown[] = []
  let applyCalls = 0
  const result = await confirm({
    settings: { autoArchiveInactiveConversations: true, archiveAfterDays: 30 },
    next: { autoArchiveInactiveConversations: true, archiveAfterDays: 7 },
    onChange: async (next: unknown) => { saved.push(next); return true },
    eligible: [{ conversationId: "conversation-1" }],
    applySweep: async () => { applyCalls += 1; return [] },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(saved, [{ autoArchiveInactiveConversations: true, archiveAfterDays: 7 }])
  assert.equal(applyCalls, 1)
})
