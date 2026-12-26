/**
 * Owner, 26 Dec 2026: the Claude models included with Antigravity were in its
 * own window and limits, but missing from the app's list. The list is exactly
 * what `agy` offers the account.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import type { CodevalancheDesktopAcpConnection } from "../../lib/desktop/codevalancheDesktopAcpConnections.ts"
import { projectCodevalancheDesktopAcpConfiguredConnection } from "../../lib/desktop/codevalancheDesktopAcpConfiguredConnections.ts"

test("Antigravity's list holds every model agy offers, Claude and GPT included", () => {
  const row = JSON.parse(readFileSync(new URL("../fixtures/antigravity/auto-connection-row.json", import.meta.url), "utf8")) as CodevalancheDesktopAcpConnection
  const offered = (row.probe?.configOptions as { options: { value: string }[] }[])[0]!.options.map(model => `acp:${model.value}`)
  assert.ok(offered.some(id => id.startsWith("acp:claude-")))
  const entry = projectCodevalancheDesktopAcpConfiguredConnection(row, "2026-12-26T10:00:00.000Z")
  assert.deepEqual(entry.modelReferences.map(model => model.modelId), offered)
})
