import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { requiredCodevalancheDesktopPackagedAuthModules } from "../../scripts/verify-codevalanche-accounts-artifact.mjs"
import { isCodevalancheDesktopHostCliUpdateRequest, isCodevalancheDesktopHostCliUpdateResult } from "../../lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"
import { runCodevalancheDesktopCliUpdate } from "../../app/studio/settings/_components/codevalancheDesktopCliMaintenanceActions.ts"

test("every product payload verifies native authentication without retired Node modules", () => {
  for (const profile of [undefined, "full", "native"]) {
    assert.deepEqual(requiredCodevalancheDesktopPackagedAuthModules(profile), ["creator-desktop-auth-config.json"])
  }
})

test("the CLI bridge refuses retired npm requests and result envelopes", () => {
  for (const cliId of ["gemini", "kimi"]) {
    assert.equal(isCodevalancheDesktopHostCliUpdateRequest({ cliId }), false)
    assert.equal(isCodevalancheDesktopHostCliUpdateResult({
      ok: true, outcome: "updated", cliId, routeKind: `${cliId}_npm_global`,
      beforeVersion: "1.0.0", afterVersion: "1.1.0", pendingRestart: false,
    }), false)
  }
  for (const cliId of ["claude", "codex"]) {
    assert.equal(isCodevalancheDesktopHostCliUpdateRequest({ cliId }), true)
  }
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({
    ok: true, outcome: "updated", cliId: "claude", routeKind: "claude_native_self_update",
    beforeVersion: "1.0.0", afterVersion: "1.1.0", pendingRestart: false,
  }), true)
})

test("a stale Settings action cannot invoke an npm updater", async () => {
  const calls: string[] = []
  const bridge = { codevalancheDesktop: { cliUpdates: { update: async (id: string) => {
    calls.push(id)
    return { ok: true, outcome: "updated", beforeVersion: "1.0.0", afterVersion: "1.1.0" }
  } } } }
  for (const cliId of ["gemini", "kimi"] as const) {
    assert.equal((await runCodevalancheDesktopCliUpdate(cliId, bridge)).ok, false)
  }
  assert.deepEqual(calls, [])
  assert.equal((await runCodevalancheDesktopCliUpdate("claude", bridge)).ok, true)
  assert.deepEqual(calls, ["claude"])
})

test("a stale install action cannot install a user-managed JavaScript CLI", async () => {
  const source = readFileSync("app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx", "utf8")
  const tree = ts.createSourceFile("panel.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = tree.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === "runCodevalancheDesktopCliInstall")
  assert.ok(declaration)
  const code = ts.transpileModule(declaration.getText(tree), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const exports: Record<string, any> = {}
  runInNewContext(code, { exports })
  const calls: string[] = []
  const bridge = { codevalancheDesktop: { cliUpdates: { install: async (id: string) => {
    calls.push(id); return { ok: true, afterVersion: "1.0.0" }
  } } } }
  for (const id of ["gemini", "kimi"]) assert.equal((await exports.runCodevalancheDesktopCliInstall(id, bridge)).ok, false)
  assert.deepEqual(calls, [])
  assert.equal((await exports.runCodevalancheDesktopCliInstall("claude", bridge)).ok, true)
  assert.deepEqual(calls, ["claude"])
})
