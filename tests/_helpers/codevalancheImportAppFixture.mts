import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// Match the native discovery tuples by protocol ID. Never probe an actual profile.
const imports = new URL("../../desktop/native/rust/codevalanche-conversations/src/imports/", import.meta.url)
const discovery = readFileSync(new URL("apps.rs", imports), "utf8")
const documentation = readFileSync(new URL("IMPORT-APPS.md", imports), "utf8")

export function localImportApp(sourceId: string) {
  const rows = [...discovery.matchAll(/\(\s*"([^"]+)",\s*"([^"]+)",/gu)].filter(row => row[1] === sourceId)
  assert.equal(rows.length, 1, `Expected one discovery row for ${sourceId}`)
  const label = rows[0]![2]!
  assert.ok(documentation.includes(`| [${label}](`), `Missing documented import label for ${sourceId}`)
  return { sourceId, label }
}
