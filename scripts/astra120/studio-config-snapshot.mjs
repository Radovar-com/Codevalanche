import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import commentJson from "next/dist/compiled/comment-json/index.js"

export const STUDIO_DIST_DIRECTORY = ".next/astra120-studio"
const generatedIncludes = [`${STUDIO_DIST_DIRECTORY}/types/**/*.ts`, `${STUDIO_DIST_DIRECTORY}/dev/types/**/*.ts`]

export async function snapshotStudioConfiguration(repositoryRoot) {
  return Object.fromEntries(await Promise.all(["tsconfig.json", "next-env.d.ts"].map(async file =>
    [file, await readFile(path.join(repositoryRoot, file), "utf8")],
  )))
}

export function restoreStudioTsconfig(before, current) {
  if (before === current) return current
  const original = commentJson.parse(before)
  const updated = commentJson.parse(current)
  const owned = generatedIncludes.filter(entry => !original.include?.includes(entry))
  if (!Array.isArray(updated.include) || !owned.some(entry => updated.include.includes(entry))) return current

  // Exact Next-only rewrites recover the original bytes. Otherwise modify
  // only this runner's entries, preserving concurrent fields and comments.
  const expected = commentJson.parse(before)
  expected.include ||= []
  for (const entry of generatedIncludes) if (!expected.include.includes(entry)) expected.include.push(entry)
  if (`${commentJson.stringify(expected, null, 2)}\n` === current) return before
  for (let index = updated.include.length - 1; index >= 0; index -= 1) {
    if (owned.includes(updated.include[index])) updated.include.splice(index, 1)
  }
  return `${commentJson.stringify(updated, null, 2)}\n`
}

export function restoreStudioNextEnv(before, current) {
  if (before === current) return current
  const imports = text => [...text.matchAll(/^import\s+["']([^"']+\/(routes|root-params)\.d\.ts)["'];?\r?$/gm)]
    .map(match => ({ specifier: match[1], name: match[2], line: match[0] }))
  const originals = imports(before)
  const originalPaths = new Set(originals.map(entry => entry.specifier))
  const currentPaths = new Set(imports(current).map(entry => entry.specifier))
  const escaped = STUDIO_DIST_DIRECTORY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return current.replace(new RegExp(`^import\\s+["'](\\./${escaped}/(?:dev/)?types/(routes|root-params)\\.d\\.ts)["'];?\\r?$`, "gm"),
    (line, specifier, name) => {
      if (originalPaths.has(specifier)) return line
      const displaced = new Map(originals.filter(entry => entry.name === name && !currentPaths.has(entry.specifier))
        .map(entry => [entry.specifier, entry.line]))
      if (displaced.size === 1) return displaced.values().next().value
      return displaced.size > 1 ? line : ""
    })
}

export async function restoreStudioConfiguration(repositoryRoot, snapshot) {
  const transforms = { "tsconfig.json": restoreStudioTsconfig, "next-env.d.ts": restoreStudioNextEnv }
  for (const [file, transform] of Object.entries(transforms)) {
    const target = path.join(repositoryRoot, file)
    const current = await readFile(target, "utf8")
    const restored = transform(snapshot[file], current)
    if (current !== restored) await writeFile(target, restored)
  }
}
