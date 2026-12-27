import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const root = path.resolve(import.meta.dirname, "../..")
const engine = ["desktop/domains", "desktop/native/rust", "desktop/src-tauri/src"]

// Screens that turn an engine code into a sentence. A code renamed only in Rust falls to the general sentence.
// The listed exceptions are written by the app itself or kept for replies of older engines.
const screens: Record<string, readonly string[]> = {
  "lib/desktop/codevalancheDesktopUpdateErrors.ts": [],
  "lib/desktop/codevalancheDesktopLocalAiErrors.ts": [],
  "lib/desktop/codexCliWindowsElevatedSandbox.ts": [],
  "app/studio/_components/codevalancheStudioAutomationsData.ts": [
    "automation_request_unreachable",
    "automation_changed", "automation_disabled", "automation_run_in_flight", "workspace_root_unresolvable",
  ],
}

function rustText(folder: string): string {
  return readdirSync(path.join(root, folder), { withFileTypes: true }).map(entry => {
    const file = `${folder}/${entry.name}`
    if (entry.isDirectory()) return ["target", "tests", "node_modules"].includes(entry.name) ? "" : rustText(file)
    return entry.name.endsWith(".rs") && entry.name !== "tests.rs" ? readFileSync(path.join(root, file), "utf8") : ""
  }).join("\n")
}

const CODE = "[a-z][a-z0-9]*(?:_[a-z0-9]+)+"

test("every code a screen has a sentence for is a code the engine writes", () => {
  const sent = new Set(engine.map(rustText).join("\n").match(new RegExp(CODE, "gu")))
  for (const [file, exceptions] of Object.entries(screens)) {
    const text = readFileSync(path.join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "")
    const codes = new Set([...text.matchAll(new RegExp(`["'](${CODE})["']|^\\s*(${CODE}):`, "gmu"))].map(match => match[1] ?? match[2]!))
    assert.ok(codes.size > 0, file)
    assert.deepEqual([...codes].filter(code => !sent.has(code)).sort(), [...exceptions].sort(), file)
  }
})
