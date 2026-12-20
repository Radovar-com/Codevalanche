import { existsSync, lstatSync, realpathSync, readdirSync, rmdirSync, unlinkSync } from "node:fs"
import path from "node:path"

export function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(/*turbopackIgnore: true*/ root), path.resolve(/*turbopackIgnore: true*/ candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

export function removeOwnedRuntimePackTree(target: string, root: string): void {
  if (!isWithin(root, target) || path.resolve(/*turbopackIgnore: true*/ target) === path.resolve(/*turbopackIgnore: true*/ root)) throw new Error("runtime_pack_cleanup_escape")
  if (!existsSync(/*turbopackIgnore: true*/ target)) return
  const entries: Array<{ file: string; directory: boolean }> = []
  const inspect = (file: string) => {
    const stats = lstatSync(/*turbopackIgnore: true*/ file)
    if (stats.isSymbolicLink() || realpathSync.native(/*turbopackIgnore: true*/ file) !== path.resolve(/*turbopackIgnore: true*/ file)) throw new Error("runtime_pack_cleanup_reparse")
    if (stats.isDirectory()) for (const name of readdirSync(/*turbopackIgnore: true*/ file)) inspect(path.join(/*turbopackIgnore: true*/ file, name))
    entries.push({ file, directory: stats.isDirectory() })
  }
  inspect(target)
  for (const { file, directory } of entries) {
    if (lstatSync(/*turbopackIgnore: true*/ file).isSymbolicLink()) throw new Error("runtime_pack_cleanup_reparse")
    if (directory) rmdirSync(/*turbopackIgnore: true*/ file)
    else unlinkSync(/*turbopackIgnore: true*/ file)
  }
}

