import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import picomatch from "picomatch"

// Next 16.3.8's Turbopack instrumentation endpoint passes page_name=None;
// tracing_exclude_glob consequently omits the configured policy for this NFT.
// Apply that same policy at the existing packaging boundary, before its strict
// verifier. Preserve the compiler bytes and hash/file correspondence for audit.
export function applyCodevalancheInstrumentationTracePolicy({ manifest, repoRoot, excludes = {} }) {
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files)
    || manifest.files.some(file => typeof file !== "string" || !file || [...file].some(character => character.charCodeAt(0) < 32))) throw new Error("Invalid instrumentation trace")
  if (manifest.fileHashes !== undefined && (!Array.isArray(manifest.fileHashes)
    || manifest.fileHashes.length !== manifest.files.length
    || manifest.fileHashes.some(hash => typeof hash !== "string"))) throw new Error("Invalid instrumentation hash pairing")
  const root = path.resolve(repoRoot)
  const server = path.join(root, ".next", "server")
  const patterns = []
  for (const [entryGlob, rules] of Object.entries(excludes)) {
    if (!picomatch(entryGlob, { dot: true, contains: true })("instrumentation")) continue
    if (!Array.isArray(rules) || rules.some(rule => typeof rule !== "string")) throw new Error("Invalid instrumentation exclusion policy")
    patterns.push(...rules.map(rule => path.join(root, rule).replaceAll("\\", "/")))
  }
  const matches = picomatch(patterns, { dot: true, contains: true })
  const keep = [], removed = []
  manifest.files.forEach((file, index) => {
    const resolved = path.resolve(server, file)
    if (matches(resolved.replaceAll("\\", "/"))) {
      const relative = path.relative(server, resolved)
      if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) throw new Error("Policy excludes compiled server code")
      removed.push(file)
    } else keep.push(index)
  })
  return {
    manifest: { ...manifest, files: keep.map(index => manifest.files[index]),
      ...(manifest.fileHashes !== undefined ? { fileHashes: keep.map(index => manifest.fileHashes[index]) } : {}) },
    removed,
  }
}

export function stageCodevalancheInstrumentationTracePolicy({ repoRoot, excludes }) {
  const root = realpathSync(repoRoot)
  const evidence = path.join(root, "scratchpad", "instrumentation-trace-policy")
  const reports = []
  for (const relative of [".next/server/instrumentation.js.nft.json", ".next/standalone/.next/server/instrumentation.js.nft.json"]) {
    const file = path.join(root, relative)
    if (!existsSync(file)) continue // The subsequent verifier requires a real build manifest.
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("Instrumentation trace is not a regular file")
    const parent = path.relative(root, realpathSync(path.dirname(file)))
    if (parent === ".." || parent.startsWith(`..${path.sep}`) || path.isAbsolute(parent)) throw new Error("Instrumentation trace escaped the build root")
    const original = readFileSync(file)
    const raw = JSON.parse(original.toString("utf8"))
    const result = applyCodevalancheInstrumentationTracePolicy({ manifest: raw, repoRoot: root, excludes })
    const originalSha256 = createHash("sha256").update(original).digest("hex")
    mkdirSync(evidence, { recursive: true })
    const snapshot = path.join(evidence, `${originalSha256}.raw.json`)
    if (!existsSync(snapshot)) writeFileSync(snapshot, original, { flag: "wx" })
    if (result.removed.length) {
      const temporary = `${file}.${randomUUID()}.tmp`
      writeFileSync(temporary, JSON.stringify(result.manifest), { flag: "wx" })
      renameSync(temporary, file)
    }
    reports.push({ file: relative, originalSha256, originalFiles: raw.files.length, keptFiles: result.manifest.files.length, removedFiles: result.removed, snapshot })
  }
  if (reports.length) writeFileSync(path.join(evidence, "report.json"), JSON.stringify({ schema: "codevalanche.instrumentation-trace-policy@1", reports }, null, 2))
  return reports
}
