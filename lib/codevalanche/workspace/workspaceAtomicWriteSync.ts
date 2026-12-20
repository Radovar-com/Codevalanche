import fs from "node:fs"
import path from "node:path"
import { writeFileAtomicDurableSync } from "../../../desktop/bridge/durable-file-io.mjs"

export function writeJsonFileAtomicSync(filePath: string, value: unknown, options: { readonly budgetMs?: number } = {}): void {
  writeFileAtomicDurableSync(filePath, `${JSON.stringify(value, null, 2)}\n`, options)
}

export function removeFileDurablySync(filePath: string): void {
  try {
    fs.rmSync(/*turbopackIgnore: true*/ filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  syncParentDirectory(filePath)
}

function syncParentDirectory(filePath: string): void {
  let descriptor: number | null = null
  try {
    descriptor = fs.openSync(/*turbopackIgnore: true*/ path.dirname(filePath), "r")
    fs.fsyncSync(descriptor)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!["EISDIR", "EINVAL", "ENOTSUP", "EPERM", "EACCES"].includes(code ?? "")) throw error
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor)
  }
}
