// node scripts/codevalanche-recovery-diagnostic.mjs <list|restore|profile> <helper-exit-code>
// Feed the helper's stdout on stdin. No access to the profile, no replay of the operation.
// The portable protocol doesn't identify import vs export. Never infer that distinction.
import { readPortableProfileReceipt } from "../lib/desktop/codevalanchePortableProfileContract.ts"
import { readStoreRestoreReceipt } from "../lib/desktop/codevalancheStoreRestoreContract.ts"

const reasons = new Set([
  "already_open", "not_our_database", "schema_too_new", "invalid_input", "unrecoverable",
  "unavailable", "conflict", "sqlite", "io", "json", "writer_gone", "writer_panicked",
])

async function readReceipt() {
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 1024 * 1024) return null
    chunks.push(chunk)
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
  // JSON.parse collapses repeated keys, even escaped ones. Count every field in
  // the wire object and compare with the keys preserved by parsing, at all depths.
  let keys = 0
  const receipt = JSON.parse(raw, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) keys += Object.keys(value).length
    return value
  })
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    if (quoted && raw[i] === "\\") i++
    else if (raw[i] === '"') quoted = !quoted
    else if (!quoted && raw[i] === ":") keys--
  }
  return keys === 0 ? receipt : null
}

function summarize(operation, exit, value) {
  if (operation === "profile") {
    const profile = readPortableProfileReceipt(value)
    if (!profile || exit !== (profile.ok ? "0" : "1")) return null
    return { operation, status: profile.ok ? "ok" : "refused", format: profile.format }
  }
  const store = readStoreRestoreReceipt(value)
  if (!store) return null
  if (operation === "list" && store.ok && "copies" in store && exit === "0") {
    return { operation, status: "ok", copies: store.copies.length }
  }
  if (operation !== "restore") return null
  if (!store.ok) {
    const reason = store.code.slice("store.error.".length)
    if (exit !== (reason === "already_open" ? "3" : "2")) return null
    return { operation, status: "refused", reason: reasons.has(reason) ? reason : "other" }
  }
  if (exit === "0" && "report" in store) {
    return { operation, status: "ok", replaced: store.report.replaced.length }
  }
  return null
}

const [, , operation, exit] = process.argv
let summary = null
if (process.argv.length === 4 && ["list", "restore", "profile"].includes(operation) && !process.stdin.isTTY) {
  try {
    summary = summarize(operation, exit, await readReceipt())
  } catch {
    // Parsing errors can contain private paths and fragments of the original JSON.
  }
}
process.stdout.write(JSON.stringify(summary ?? { status: "invalid" }) + "\n")
process.exitCode = summary ? Number(exit) : 65
