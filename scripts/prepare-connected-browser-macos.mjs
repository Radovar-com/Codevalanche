// Run on a private, unsigned bundle after packaging and before code signing.
// The browser's native host is the main executable. These are the agent and MCP helpers.
import { createHash } from "node:crypto"
import {
  chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdtempSync,
  readFileSync, rmSync, unlinkSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

const helpers = ["codevalanche-agent-process-host", "codevalanche-claude-permission-bridge"]
const usage = "node scripts/prepare-connected-browser-macos.mjs --app <Codevalanche.app> --bin-dir <release>"

function directory(path) {
  if (!lstatSync(path).isDirectory()) throw new Error("Expected a real directory at " + path)
  return path
}

function regular(path, stat = lstatSync(path)) {
  if (!stat.isFile() || !stat.size) throw new Error("Expected a non-empty regular file at " + path)
  return stat
}

function executable(path, stat) {
  if (process.platform !== "win32" && !(stat.mode & 0o100)) {
    throw new Error("Missing owner execute permission on " + path)
  }
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function prepare(app, bin) {
  if (!app.endsWith(".app")) throw new Error("Expected an unsigned .app bundle")
  const contents = directory(join(directory(app), "Contents"))
  if (lstatSync(join(contents, "_CodeSignature"), { throwIfNoEntry: false })) {
    throw new Error("Signature directory present. Prepare a fresh unsigned bundle before signing.")
  }
  const dest = directory(join(contents, "MacOS"))
  const shell = join(dest, "Codevalanche")
  executable(shell, regular(shell))
  directory(bin)

  // Validate both inputs and existing destinations before changing the bundle.
  const reused = []
  const pending = []
  for (const name of helpers) {
    const source = join(bin, name)
    const target = join(dest, name)
    regular(source)
    const hash = digest(source)
    const existing = lstatSync(target, { throwIfNoEntry: false })
    if (!existing) {
      pending.push({ name, source, target, hash })
      continue
    }
    regular(target, existing)
    if (digest(target) !== hash) throw new Error("Refusing to overwrite different file: " + target)
    executable(target, existing)
    reused.push(name)
  }
  const copied = []
  if (!pending.length) return { dest, copied, reused }

  // Publish complete copies without replacing any path created after preflight.
  const stage = mkdtempSync(join(dest, ".browser-stage-"))
  try {
    for (const { name, source, hash } of pending) {
      const file = join(stage, name)
      copyFileSync(source, file, constants.COPYFILE_EXCL)
      chmodSync(file, 0o755)
      if (digest(file) !== hash) throw new Error("Source changed during staging: " + name)
    }
    for (const { name, target } of pending) {
      linkSync(join(stage, name), target)
      copied.push(name)
    }
    return { dest, copied, reused }
  } catch (error) {
    for (const name of copied) {
      const target = join(dest, name)
      const staged = lstatSync(join(stage, name), { bigint: true })
      const current = lstatSync(target, { bigint: true, throwIfNoEntry: false })
      if (current?.ino === staged.ino && current.dev === staged.dev) unlinkSync(target)
    }
    throw error
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

try {
  const { values } = parseArgs({
    options: { app: { type: "string" }, "bin-dir": { type: "string" }, help: { type: "boolean" } },
  })
  if (values.help) console.log(usage)
  else {
    if (!values.app || !values["bin-dir"]) throw new Error(usage)
    console.log(JSON.stringify(prepare(resolve(values.app), resolve(values["bin-dir"]))))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
