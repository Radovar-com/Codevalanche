// Runs only the live JSON data stager, in a caller-owned build fixture.
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { mock } from "node:test"

const [modulePath, source, mode] = process.argv.slice(2)
if (!modulePath || !source) throw new Error("explicit native fixture paths required")
const originalSource = path.join(path.dirname(path.dirname(modulePath)), "lib", "desktop")
const inside = (file, root) => file === root || file.startsWith(`${root}${path.sep}`)
const mapped = file => inside(String(file), originalSource) ? path.join(source, path.relative(originalSource, String(file))) : file
const originalEntry = file => inside(file, source) ? path.join(originalSource, path.relative(source, file)) : file
const actualCopy = fs.cpSync.bind(fs)
mock.module("node:fs", { exports: {
  ...fs,
  existsSync: file => fs.existsSync(mapped(file)),
  statSync: file => fs.statSync(mapped(file)),
  lstatSync: file => fs.lstatSync(mapped(file)),
  linkSync: (from, to) => fs.linkSync(mapped(from), to),
  cpSync: (from, to, options) => actualCopy(mapped(from), to, { ...options,
    filter: options.filter ? (entry, target) => options.filter(originalEntry(entry), target) : undefined }),
} })
try {
  const payload = await import(pathToFileURL(modulePath).href)
  const destination = payload.stageCodevalancheNativeLibDesktop()
  let cleaned = false
  if (mode === "cleanup") {
    payload.cleanupCodevalancheDesktopTauriPayload()
    payload.cleanupCodevalancheDesktopTauriPayload()
    cleaned = !fs.existsSync(destination)
  }
  process.stdout.write(JSON.stringify({ ok: true, destination, cleaned, parentExists: fs.existsSync(path.dirname(destination)) }))
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
}
