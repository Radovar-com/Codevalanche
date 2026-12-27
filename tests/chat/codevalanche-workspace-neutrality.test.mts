import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { getWorkspaceTemplateFiles } from "../../lib/codevalanche/workspace/workspaceTemplates.ts"

const retiredMarkers = () => [
  ["design", "System"].join(""),
  ["design", "-system"].join(""),
  ["search_", "design_system"].join(""),
  ["search_", "design_templates"].join(""),
  ["sync_", "design_system_surface"].join(""),
  ["components/", "ds"].join(""),
  ["@/components/", "ds"].join(""),
  ["mobile", "-first"].join(""),
]

test("production source passes the Codevalanche neutrality ratchet", () => {
  assert.doesNotThrow(() => execFileSync(process.execPath, ["scripts/verify-codevalanche-neutrality.mjs"], {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: "pipe",
  }))
})

test("the artifact scan admits the pinned upstream sentences only inside the vendored instructions", async () => {
  const { readPinnedUpstreamVendorTexts, scanCodevalancheArtifactNeutrality } = await import("../../scripts/verify-codevalanche-neutrality.mjs")
  const sentence = ["unless the existing ", "design", " system requires otherwise"].join("")
  const vendorTexts: string[] = readPinnedUpstreamVendorTexts()
  const vendor = vendorTexts.find((text) => text.includes(sentence))
  assert.ok(vendor, "the pinned catalog carries the upstream sentence")
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-neutrality-artifact-"))
  try {
    mkdirSync(path.join(root, "server", "chunks"), { recursive: true })
    // The bundler inlines the catalog as an escaped JS/JSON string.
    writeFileSync(path.join(root, "server", "chunks", "vendor-catalog.js"), `const c=JSON.parse(${JSON.stringify(JSON.stringify({ base_instructions: vendor }))})`)
    writeFileSync(path.join(root, "server", "chunks", "app-generated-policy.js"), `export const policy = "Keep the layout tidy ${sentence} and ship."`)
    const findings: string[] = scanCodevalancheArtifactNeutrality(root, { vendorTexts })
    assert.equal(findings.some((finding) => finding.startsWith("server/chunks/vendor-catalog.js")), false, findings.join("\n"))
    assert.equal(findings.some((finding) => finding.startsWith("server/chunks/app-generated-policy.js")), true, "an app file repeating the sentence is refused")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("new workspace scaffold is stack-neutral and contains no product implementation", () => {
  const files = getWorkspaceTemplateFiles({
    name: "Neutral Workspace",
    templateId: "general_code_project",
    brief: "Build a small command-line calculator.",
  })
  assert.deepEqual(files.map((file) => file.path), [".gitignore", "README.md", "docs/codevalanche-intake.md"])
  assert.equal(files.some((file) => /^(?:app|src|components)\//.test(file.path)), false)
  const content = files.map((file) => file.content).join("\n")
  for (const marker of retiredMarkers()) assert.equal(content.includes(marker), false, marker)
})

test("the source scan leaves build output to the artifact scan and still reads every source file", async () => {
  // 5 Oct 2026: a finished EXE build staged the vendored Codex catalog under
  // desktop/src-tauri/target/release/resources/app; the source scan refused that regenerated copy.
  const { scanCodevalancheNeutrality } = await import("../../scripts/verify-codevalanche-neutrality.mjs")
  const marker = ["design", " system"].join("")
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-neutrality-source-"))
  try {
    for (const dir of ["desktop/src-tauri/target/release/resources/app/lib", "desktop/src-tauri/target-main/debug", "desktop/native/rust/target/release", "app/.next/server", "lib/desktop"]) {
      mkdirSync(path.join(root, dir), { recursive: true })
    }
    writeFileSync(path.join(root, "desktop/src-tauri/target/release/resources/app/lib/copy.json"), JSON.stringify({ text: marker }))
    writeFileSync(path.join(root, "desktop/src-tauri/target-main/debug/out.js"), `// ${marker}`)
    writeFileSync(path.join(root, "desktop/native/rust/target/release/out.json"), JSON.stringify({ text: marker }))
    writeFileSync(path.join(root, "app/.next/server/chunk.js"), `// ${marker}`)
    writeFileSync(path.join(root, "lib/desktop/source.ts"), `export const copy = "${marker}"`)
    const findings: string[] = scanCodevalancheNeutrality(root)
    assert.deepEqual(findings.filter((finding) => finding.includes("retired marker")), [`lib/desktop/source.ts: retired marker ${JSON.stringify(marker)}`])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
