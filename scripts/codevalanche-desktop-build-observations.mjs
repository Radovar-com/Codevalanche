import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"

/** Replace the observation journal atomically; never a product/qualification receipt. */
export function writeCodevalancheBuildObservations(filePath, receipt) {
  const destination = path.resolve(filePath)
  mkdirSync(path.dirname(destination), { recursive: true })
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** Stable labels from repository-owned entrypoints; never emit argv or env values. */
export function describeCodevalancheBuildCommand(_command, args) {
  const entry = String(args[0] ?? "").replaceAll("\\", "/")
  if (entry.split("/").at(-1) === "npm-cli.js") {
    const run = args.findIndex((value) => value === "run" || value === "run-script")
    const script = run >= 0 ? args[run + 1] : null
    return typeof script === "string" && /^[a-z0-9:._-]{1,100}$/iu.test(script) ? `npm:${script}` : "npm:command"
  }
  if (/^scripts\/[a-z0-9/._-]+\.[cm]?[jt]s$/iu.test(entry)) return `node:${entry.split("/").at(-1)}`
  return "process:command"
}
