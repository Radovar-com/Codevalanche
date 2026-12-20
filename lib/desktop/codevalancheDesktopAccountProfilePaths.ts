import { lstatSync } from "node:fs"
import path from "node:path"

/** Match the native profile reader's refusal of redirected profile homes. */
export function isCodevalancheDesktopAccountProfileDirectory(directory: string): boolean {
  try {
    const stats = lstatSync(directory)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

export function isCodevalancheDesktopAccountProfileAliasWritable(home: string): boolean {
  try {
    const stats = lstatSync(path.join(home, "codevalanche-profile.json"))
    return stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}
