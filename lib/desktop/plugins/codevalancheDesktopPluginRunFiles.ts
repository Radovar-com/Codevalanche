import { randomUUID } from "node:crypto"
import { lstat, readFile, readdir, rm } from "node:fs/promises"
import { createExclusiveFile } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { ensureCodevalancheDesktopPrivateDirectory } from "../codevalancheDesktopPrivateDirectory.ts"

const RUN_NAME = /^codevalanche-plugins-([1-9][0-9]*)-([0-9a-f-]{36})$/u
const SWEEPS = Symbol.for("codevalanche.desktop.pluginOrphanSweep.v1")

/** Only an identified dead owner is collectible. Age never expires a live run. */
export async function cleanupCodevalancheDesktopOrphanPluginRunFiles(privateRoot: string): Promise<number> {
  let removed = 0
  for (const name of await readdir(/*turbopackIgnore: true*/ privateRoot)) {
    const match = RUN_NAME.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid === process.pid) continue
    const directory = path.join(/*turbopackIgnore: true*/ privateRoot, name)
    try {
      const before = await lstat(/*turbopackIgnore: true*/ directory, { bigint: true })
      if (!before.isDirectory() || before.isSymbolicLink()) continue
      const ownerPath = path.join(/*turbopackIgnore: true*/ directory, "owner.json")
      const ownerInfo = await lstat(/*turbopackIgnore: true*/ ownerPath)
      if (!ownerInfo.isFile() || ownerInfo.isSymbolicLink() || ownerInfo.size > 1024) continue
      const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { v?: unknown; pid?: unknown; id?: unknown }
      if (owner.v !== 1 || owner.pid !== pid || owner.id !== match[2]) continue
      try { process.kill(pid, 0); continue } catch (error) {
        // Access-denied or an unrecognized OS error proves no owner death.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue
      }
      const after = await lstat(/*turbopackIgnore: true*/ directory, { bigint: true })
      if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino) continue
      await rm(directory, { recursive: true, force: true })
      removed++
    } catch { /* A live cleanup or an unreadable/unknown directory is left alone. */ }
  }
  return removed
}

export async function prepareCodevalancheDesktopPluginRunDirectory(privateRoot: string): Promise<string> {
  const root = await ensureCodevalancheDesktopPrivateDirectory(privateRoot)
  const cell = globalThis as Record<symbol, Set<string> | undefined>
  const sweeps = cell[SWEEPS] ??= new Set()
  if (!sweeps.has(root)) {
    sweeps.add(root)
    // Not on agent startup's critical path. One scan per private root/process.
    setImmediate(() => { void cleanupCodevalancheDesktopOrphanPluginRunFiles(root).catch(() => undefined) }).unref()
  }
  const id = randomUUID()
  const directory = await ensureCodevalancheDesktopPrivateDirectory(path.join(/*turbopackIgnore: true*/ root, `codevalanche-plugins-${process.pid}-${id}`))
  try {
    // This commit marker precedes every plaintext MCP write. A crash before
    // it leaves no secret. Legacy directories have no proof of owner death
    // and must not be collected by assuming that an old run has expired.
    await createExclusiveFile(path.join(/*turbopackIgnore: true*/ directory, "owner.json"), JSON.stringify({ v: 1, pid: process.pid, id }), { mode: 0o600 })
    return directory
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}
