// Verify the exact versioned inputs consumed by Cargo before Studio builds.
// Use the Studio builder as the authority, never the committed files.
import { readFileSync } from "node:fs"
import { buildCodevalanchePreviewInspectorOverlayScript } from "../../../../lib/codevalanche/workspace/workspacePreviewInspector.ts"

const header = "// Conserved page-side inspector from workspacePreviewInspector.ts; regenerate with tests/git/fn6-preview-inspector-asset.mjs --write."
const read = file => readFileSync(new URL("./src/" + file, import.meta.url), "utf8")

export function verifyPreviewInspectorAssets() {
  const expected = header + "\n" + buildCodevalanchePreviewInspectorOverlayScript() + "\n"
  const diagnostics = read("diagnostic_runtime.cjs").trimEnd()
  const prefix = "module.exports = String.raw`"
  if (!diagnostics.startsWith(prefix) || !diagnostics.endsWith("`;")) {
    throw new Error("Invalid preview diagnostics wrapper")
  }
  const runtime = diagnostics.slice(prefix.length, -2)
  const actual = read("inspector.js")
    .replace("/* @preview-capture */", () => read("inspector_capture.js"))
    .replace("/* @preview-details */", () => read("inspector_details.js"))
    .replace("/* @preview-diagnostics-runtime */", () => `const installConsoleDiagnostics = (${runtime})(post, sanitizeText);`)
  if (actual !== expected) {
    throw new Error("Preview inspector differs from Studio. Regenerate with tests/git/fn6-preview-inspector-asset.mjs --write.")
  }
  return `<script data-codevalanchev2-preview-inspector>${expected.replaceAll("</script", "<\\/script")}</script>`
}

if (import.meta.main) process.stdout.write(verifyPreviewInspectorAssets())
