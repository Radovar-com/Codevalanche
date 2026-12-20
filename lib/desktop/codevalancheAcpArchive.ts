import { createScratchWriteStream } from "../../desktop/bridge/durable-file-io.mjs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { fromBuffer, type Entry } from "yauzl"
import * as tar from "tar"

export function codevalancheAcpArchivePath(root: string, member: string): string {
  const normalized = member.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "")
  if (!normalized || normalized.startsWith("/") || normalized.includes(":") || normalized.split("/").includes("..")
    || [...normalized].some(character => character.charCodeAt(0) < 32)) throw new Error("acp_archive_invalid")
  const target = path.resolve(root, normalized), relative = path.relative(root, target)
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) throw new Error("acp_archive_invalid")
  return target
}
const MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024
const MAX_ENTRIES = 4096

/** Reuses shipped ZIP/tar libraries; archives never supply symlinks, hardlinks or outside paths. */
export async function extractCodevalancheAcpArchive(input: { bytes: Buffer; file: string; root: string; kind: "zip" | "tar" }): Promise<void> {
  let total = 0, entries = 0
  const check = (member: string, size: number) => {
    if (++entries > MAX_ENTRIES || !Number.isSafeInteger(size) || size < 0 || (total += size) > MAX_EXTRACTED_BYTES) throw new Error("acp_archive_invalid")
    return codevalancheAcpArchivePath(input.root, member)
  }
  if (input.kind === "tar") {
    let invalid = false
    await tar.t({ file: input.file, strict: true, onReadEntry: entry => {
      try {
        check(entry.type === "Directory" && /^\.\/?$/u.test(entry.path) ? "." : entry.path, entry.size)
        if (entry.type !== "File" && entry.type !== "Directory") invalid = true
      } catch { invalid = true }
    } })
    if (invalid) throw new Error("acp_archive_invalid")
    await tar.x({ file: input.file, cwd: input.root, strict: true, preservePaths: false, noMtime: true })
    return
  }
  await new Promise<void>((resolve, reject) => {
    fromBuffer(input.bytes, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) { reject(new Error("acp_archive_invalid")); return }
      let settled = false
      const fail = () => { if (!settled) { settled = true; zip.close(); reject(new Error("acp_archive_invalid")) } }
      zip.on("error", fail)
      zip.on("end", () => { if (!settled) { settled = true; resolve() } })
      zip.on("entry", (entry: Entry) => {
        void (async () => {
          const target = check(entry.fileName, entry.uncompressedSize), type = (entry.externalFileAttributes >>> 16) & 0o170000
          if (type !== 0 && type !== 0o100000 && type !== 0o040000) throw new Error("acp_archive_invalid")
          if (entry.fileName.endsWith("/")) await mkdir(target, { recursive: true, mode: 0o700 })
          else {
            await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
            const stream = await new Promise<import("node:stream").Readable>((accept, refuse) => {
              zip.openReadStream(entry, (streamError, source) => streamError || !source ? refuse(new Error("acp_archive_invalid")) : accept(source))
            })
            await pipeline(stream, createScratchWriteStream(target, { flags: "wx", mode: 0o600 }))
          }
          if (!settled) zip.readEntry()
        })().catch(fail)
      })
      zip.readEntry()
    })
  })
}
