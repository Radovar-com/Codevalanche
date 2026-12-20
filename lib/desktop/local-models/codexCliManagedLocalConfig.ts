import { createHash } from "node:crypto"
import { readdir, readFile, unlink } from "node:fs/promises"
import path from "node:path"
import { writeFileAtomic } from "../../codevalanche/workspace/workspaceAtomicWrite.ts"

type ConfigIo = {
  read: (file: string) => Promise<string | null>
  write: (file: string, content: string) => Promise<void>
  /** Regular-file names directly inside `dir` (no recursion, no links). */
  list?: (dir: string) => Promise<readonly string[]>
  remove?: (file: string) => Promise<void>
}
const pending = new Map<string, Promise<void>>()
const disk: ConfigIo = {
  read: async file => { try { return await readFile(file, "utf8") } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error } },
  write: writeFileAtomic,
  list: async dir => (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name),
  remove: file => unlink(file),
}

/** Exactly the immutable catalogs this module names; nothing else in the home is ever collected. */
const CATALOG_NAME = /^local-model-catalog-[a-f0-9]{64}\.json$/u
const CATALOG_REFERENCE = /local-model-catalog-[a-f0-9]{64}\.json/u

/** Publish one pointer atomically, after its immutable catalog. Old readers remain coherent.
 * Serialization covers same-process writers; immutable names also cover other processes.
 * Failed config publication leaves the previous config/catalog pair intact.
 * After a publication, catalogs other than the current one and the one the
 * previous config named are deleted (best effort: a failed delete never fails
 * the run), so a long-lived conversation home holds at most two. */
export async function publishManagedLocalConfig(input: {
  home: string
  catalog: string
  config: (catalogPath: string) => string
}, io: ConfigIo = disk): Promise<void> {
  const key = path.resolve(input.home)
  const previous = pending.get(key) ?? Promise.resolve()
  const publication = previous.catch(() => undefined).then(async () => {
    const digest = createHash("sha256").update(input.catalog).digest("hex")
    const catalogPath = path.join(input.home, `local-model-catalog-${digest}.json`)
    const catalog = await io.read(catalogPath)
    if (catalog !== null && catalog !== input.catalog) throw new Error("local_catalog_generation_collision")
    if (catalog === null) await io.write(catalogPath, input.catalog)
    const configPath = path.join(input.home, "config.toml")
    const config = input.config(catalogPath)
    const previousConfig = await io.read(configPath)
    if (previousConfig !== config) await io.write(configPath, config)
    await collectManagedLocalCatalogs(input.home, [path.basename(catalogPath), CATALOG_REFERENCE.exec(previousConfig ?? "")?.[0]], io)
  })
  pending.set(key, publication)
  try { await publication } finally { if (pending.get(key) === publication) pending.delete(key) }
}

async function collectManagedLocalCatalogs(home: string, keep: readonly (string | undefined)[], io: ConfigIo): Promise<void> {
  if (!io.list || !io.remove) return
  const kept = new Set(keep.filter((name): name is string => typeof name === "string"))
  let names: readonly string[]
  try { names = await io.list(home) } catch { return }
  for (const name of names) {
    if (!CATALOG_NAME.test(name) || kept.has(name)) continue
    try { await io.remove(path.join(home, name)) } catch { /* A catalog still open elsewhere is collected next time. */ }
  }
}
