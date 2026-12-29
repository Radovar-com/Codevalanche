import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheDesktopCliUnavailableUpdateRoute, fetchCodevalancheDesktopCliQualification,
} from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import { readCodevalancheDesktopRuntimeInventory } from "../../lib/desktop/codevalancheDesktopRuntimeInventoryClient.ts"

const updateRoute = buildCodevalancheDesktopCliUnavailableUpdateRoute({
  cliId: "claude", executablePath: null, detectedVersion: null, reason: "legacy_unverified", detail: "",
})
const cli = { cliId: "claude", executablePath: null, detectedVersion: null, updateRoute }
const known = { providerId: "anthropic-cli", label: "Claude Code", cli }
const inventory = (providers: unknown[]) => ({
  schema: "codevalanche.desktop.runtime-inventory@2", observedAt: "2026-12-26T19:00:00.000Z", freshness: {}, settings: {}, providers,
})

test("a tool from a newer engine does not hide the other providers", () => {
  const read = readCodevalancheDesktopRuntimeInventory(inventory([
    known, { providerId: "future", label: "Future", cli: { ...cli, cliId: "future" } }, { providerId: "local", label: "Local", cli: null },
  ]))
  assert.deepEqual(read?.providers.map(row => row.providerId), ["anthropic-cli", "local"])
  // Damage is still a failed read, not a shorter list.
  assert.equal(readCodevalancheDesktopRuntimeInventory(inventory([known, { providerId: "codex", label: "Codex", cli: {} }])), null)
  assert.equal(readCodevalancheDesktopRuntimeInventory(inventory([{ ...known, cli: { ...cli, updateRoute: null } }])), null)
})

test("a tool from a newer engine does not hide the other installed tools", async () => {
  const row = { ...cli, label: "Claude Code", state: "missing" }
  const read = (clis: unknown[]) => fetchCodevalancheDesktopCliQualification(async () => Response.json({ ok: true, report: {
    schema: "codevalanche.desktop.cli-qualification@2", platform: "win32", checkedAt: "2026-12-26T19:00:00.000Z", clis,
  } }))
  const mixed = await read([{ ...row, cliId: "future", label: "Future" }, row])
  assert.equal(mixed.ok, true)
  assert.deepEqual(mixed.report?.clis.map(entry => entry.cliId), ["claude"])
  assert.equal((await read([{ ...row, updateRoute: null }])).ok, false)
})
