// Preloaded by check-generated.mjs. Reads come from the checkout, with optional
// changed inputs on top. Writes stay in memory, so a generator cannot refresh
// the very file it is being compared with.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
const { readFileSync, writeFileSync } = fs
const changed = JSON.parse(readFileSync(process.argv.at(-1), "utf8"))
const report = process.argv.pop()
const written = {}, read = new Set()
const inside = file => {
  const path = file instanceof URL ? fileURLToPath(file) : typeof file === "string" ? resolve(file) : ""
  return path.startsWith(root) ? path.slice(root.length).replaceAll("\\", "/") : null
}
const shaped = (text, options) => {
  const encoding = typeof options === "string" ? options : options?.encoding
  return encoding ? text : Buffer.from(text)
}

fs.readFileSync = (file, options) => {
  const path = inside(file)
  if (path !== null) read.add(path)
  for (const copy of [written, changed]) if (path !== null && Object.hasOwn(copy, path)) return shaped(copy[path], options)
  return readFileSync(file, options)
}
fs.writeFileSync = (file, data) => {
  const path = inside(file)
  if (path === null) throw new Error("a generator may only write inside the repository")
  written[path] = Buffer.from(data).toString("utf8")
}
fs.renameSync = (from, to) => {
  written[inside(to)] = written[inside(from)]
  delete written[inside(from)]
}
fs.mkdirSync = () => undefined
for (const name of ["appendFileSync", "copyFileSync", "cpSync", "rmSync", "rmdirSync", "unlinkSync", "truncateSync"]) {
  fs[name] = () => { throw new Error("unsupported write in a generator: " + name) }
}
syncBuiltinESMExports()
process.on("exit", () => writeFileSync(report, JSON.stringify({ written, read: [...read] })))
