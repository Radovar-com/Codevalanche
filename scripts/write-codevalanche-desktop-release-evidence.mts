import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  assertCodevalancheDesktopReleaseEvidenceBundleSecretSafe,
  summarizeCodevalancheDesktopReleaseEvidenceBundle,
  validateCodevalancheDesktopReleaseEvidenceBundle,
  type CodevalancheDesktopReleaseEvidenceBundleValidationMode,
} from "../lib/desktop/updates/codevalancheDesktopReleaseEvidenceBundle.ts"
import {
  buildCodevalancheDesktopReleaseEvidenceFromWorkspace,
} from "../lib/desktop/updates/codevalancheDesktopReleaseEvidenceWorkspace.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const target = process.argv.includes("--macos") ? "macos" : "windows"
const validationMode = resolveValidationMode(process.argv)
const snapshot = buildCodevalancheDesktopReleaseEvidenceFromWorkspace({
  rootDir: repoRoot,
  target,
  env: process.env,
})
const bundle = snapshot.bundle
const safety = assertCodevalancheDesktopReleaseEvidenceBundleSecretSafe(bundle)
const validation = validateCodevalancheDesktopReleaseEvidenceBundle(bundle, validationMode)

for (const line of summarizeCodevalancheDesktopReleaseEvidenceBundle(bundle)) {
  console.log(`[release-evidence] ${line}`)
}
for (const warning of validation.warnings) {
  console.log(`[release-evidence] warning: ${warning}`)
}

if (!safety.ok) {
  throw new Error(`[release-evidence] unsafe bundle: ${safety.errors.join(",")}`)
}
if (!validation.ok) {
  throw new Error(`[release-evidence] ${validation.mode} validation failed: ${validation.errors.join("; ")}`)
}

mkdirSync(path.dirname(snapshot.paths.outputPath), { recursive: true })
writeFileSync(snapshot.paths.outputPath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8")
console.log(`[release-evidence] Wrote ${snapshot.paths.outputPath}`)

function resolveValidationMode(argv: string[]): CodevalancheDesktopReleaseEvidenceBundleValidationMode {
  if (argv.includes("--require-final")) return "final"
  if (argv.includes("--require-internal")) return "internal"
  return "informational"
}
