/**
 * Where the plugin registry keeps the VALUES of MCP server secrets.
 *
 * THE DEFECT (audit B, D7). An MCP server's `env` block and HTTP headers are
 * where users put tokens: `GITHUB_TOKEN`, `Authorization: Bearer …`. Import
 * copied them from `~/.claude.json` and `~/.codex/config.toml`, and "Add" took
 * them from the dialog, straight into `plugins-registry.json` beside
 * `settings.json` in the profile root. That root inherits
 * `CodexSandboxUsers:(RX)` on a machine where the Codex sandbox is installed,
 * and the `mode: 0o600` the writer passed is ignored on Windows — so every
 * token was readable by another local account.
 *
 * THE FIX. The registry file keeps every server's SHAPE — the env variable
 * names and header names, with empty values — and the values move to
 * `<profile>/harness-private/plugin-secrets.json`. `harness-private` is on the
 * shell's declared list of profile directories that are made owner-only at
 * boot (`PRIVATE_PROFILE_DIRECTORIES` in
 * `desktop/native/rust/codevalanche-account-credential-authority/src/profile_acl.rs`,
 * logged as "profile directories are private"); it is the same directory the
 * per-run Claude `mcp.json` files, which carry these very values, already use.
 * A test pins the name against that Rust list, so the two cannot drift apart.
 *
 * The registry reader merges the two back together, so every caller — the
 * launch projection, the route's redaction — sees the same document it always
 * did. A registry written by an older build still holds its values in the open
 * file; the reader migrates it the first time it reads it (values to the
 * private file first, then the open file rewritten without them), so the
 * values never exist ONLY in a file that failed to be written.
 */

import type { CodevalancheDesktopPluginRegistryDocument } from "../codevalancheDesktopPluginRegistry.ts"
import {
  CODEVALANCHE_SECRET_AT_REST_FIELD,
  isCodevalancheEncryptedValue,
  protectCodevalancheSecretsVerified,
  type CodevalancheSecretProtector,
} from "../codevalancheDesktopSecretAtRest.ts"
import { isRecord } from "../../isRecord.ts"

const CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FORMAT = "codevalanche.plugin-secrets/1"

/**
 * The profile subdirectory the secret values live in. It MUST be one of the
 * names the shell hardens (see the module comment); the test suite reads the
 * Rust list and fails if it is not.
 */
export const CODEVALANCHE_DESKTOP_PLUGIN_PRIVATE_DIRECTORY_NAME = "harness-private"
export const CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FILE_NAME = "plugin-secrets.json"

type CodevalancheDesktopPluginEntrySecrets = Readonly<{
  env: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  /** Complete launch values: credentials can occur in any URL or argv slot. */
  launch?: Readonly<Record<string, string>>
}>

const PRIVATE_MCP_URL = "https://private-mcp.invalid/"

function readPrivateArguments(raw: string | undefined): string[] | null {
  if (raw === undefined) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.every(value => typeof value === "string") ? parsed : null
  } catch { return null }
}

/** A missing private half must never be mistaken for an empty configuration. */
export function hasCodevalancheDesktopPluginUnopenedLaunch(
  document: CodevalancheDesktopPluginRegistryDocument,
  secrets: CodevalancheDesktopPluginSecrets,
): boolean {
  return document.entries.some(({ id, mcp, privateLaunchValues }) => {
    if (!mcp || privateLaunchValues !== true) return false
    const launch = secrets[id]?.launch
    return mcp.type === "http"
      ? typeof launch?.url !== "string" || !/^https?:\/\//iu.test(launch.url)
      : readPrivateArguments(launch?.args) === null
  })
}

/** entryId -> the secret values of that entry's MCP definition. */
export type CodevalancheDesktopPluginSecrets = Readonly<Record<string, CodevalancheDesktopPluginEntrySecrets>>

function blankValues(record: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(record)) out[key] = ""
  return out
}

/**
 * Whether a document carries any secret VALUE in the open: true for a
 * registry an older build wrote, false once it has been split.
 */
export function hasCodevalancheDesktopPluginPlaintextSecrets(
  document: CodevalancheDesktopPluginRegistryDocument,
): boolean {
  for (const entry of document.entries) {
    const mcp = entry.mcp
    if (!mcp) continue
    if (mcp.type === "http" && entry.privateLaunchValues !== true) return true
    if (mcp.type === "stdio" && mcp.args.length > 0 && entry.privateLaunchValues !== true) return true
    const values = mcp.type === "http" ? Object.values(mcp.headers) : Object.values(mcp.env)
    if (values.some((value) => value !== "")) return true
  }
  return false
}

/**
 * Splits a document into what may sit in the open registry file (every
 * definition with its secret values blanked, names kept) and the values
 * themselves, keyed by entry id.
 */
export function extractCodevalancheDesktopPluginSecrets(
  document: CodevalancheDesktopPluginRegistryDocument,
): { publicDocument: CodevalancheDesktopPluginRegistryDocument; secrets: CodevalancheDesktopPluginSecrets } {
  const secrets: Record<string, CodevalancheDesktopPluginEntrySecrets> = {}
  const entries = document.entries.map((entry) => {
    const mcp = entry.mcp
    if (!mcp) return entry
    if (mcp.type === "http") {
      secrets[entry.id] = { env: {}, headers: { ...mcp.headers }, launch: { url: mcp.url } }
      return { ...entry, privateLaunchValues: true as const, mcp: { ...mcp, url: PRIVATE_MCP_URL, headers: blankValues(mcp.headers) } }
    }
    if (Object.keys(mcp.env).length === 0 && mcp.args.length === 0) return entry
    secrets[entry.id] = { env: { ...mcp.env }, headers: {},
      ...(mcp.args.length ? { launch: { args: JSON.stringify(mcp.args) } } : {}) }
    return { ...entry, ...(mcp.args.length ? { privateLaunchValues: true as const } : {}), mcp: { ...mcp, args: [], env: blankValues(mcp.env) } }
  })
  return { publicDocument: { ...document, entries }, secrets }
}

/**
 * Puts the values back. Only names the open document declares are filled: a
 * value for a variable the definition no longer has is not resurrected, and a
 * name with no stored value keeps whatever the document holds (the legacy
 * plaintext value, or an empty string).
 */
export function applyCodevalancheDesktopPluginSecrets(
  document: CodevalancheDesktopPluginRegistryDocument,
  secrets: CodevalancheDesktopPluginSecrets,
): CodevalancheDesktopPluginRegistryDocument {
  const entries = document.entries.map((entry) => {
    const mcp = entry.mcp
    const stored = secrets[entry.id]
    if (!mcp || !stored) return entry
    const openedEntry = { ...entry }
    delete openedEntry.privateLaunchValues
    if (mcp.type === "http") {
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(mcp.headers)) headers[name] = stored.headers[name] ?? value
      const url = entry.privateLaunchValues ? stored.launch?.url ?? mcp.url : mcp.url
      return { ...openedEntry, mcp: { ...mcp, url, headers } }
    }
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(mcp.env)) env[name] = stored.env[name] ?? value
    const args = entry.privateLaunchValues ? readPrivateArguments(stored.launch?.args) ?? mcp.args : mcp.args
    return { ...openedEntry, mcp: { ...mcp, args, env } }
  })
  return { ...document, entries }
}

function serializeCodevalancheDesktopPluginSecrets(secrets: CodevalancheDesktopPluginSecrets): string {
  return `${JSON.stringify({ format: CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FORMAT, entries: secrets }, null, 2)}\n`
}

// ---------------------------------------------------------------------------
// At rest: the values encrypted with the model keys' custody (Windows)
// ---------------------------------------------------------------------------
//
// `harness-private` keeps other ACCOUNTS out; it does not keep the values out
// of anything that runs as the user (a backup, a synced or copied profile).
// On Windows every value in `plugin-secrets.json` is therefore an OSCrypt /
// DPAPI blob — `{ "encryptedBase64": "…" }` — exactly as the model API keys
// are (see `codevalancheDesktopSecretAtRest.ts`). Off Windows there is no
// protector and the file keeps its plaintext form, as before. A file an older
// build wrote in plaintext is still read, and the registry reader rewrites it
// encrypted (one atomic replace, verified to decrypt back first).

export type CodevalancheDesktopPluginSecretsOpened =
  | Readonly<{ ok: true; secrets: CodevalancheDesktopPluginSecrets; plaintextValues: boolean }>
  | Readonly<{ ok: false; reason: "malformed" | "unreadable" }>

/**
 * Reads the private file, decrypting every sealed value. A value that cannot
 * be decrypted makes the whole file `unreadable`: the registry then refuses to
 * launch rather than launch a server with its credential silently missing.
 */
export async function openCodevalancheDesktopPluginSecrets(
  raw: string,
  protector: CodevalancheSecretProtector | null,
): Promise<CodevalancheDesktopPluginSecretsOpened> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: "malformed" }
  }
  if (!isRecord(parsed) || parsed.format !== CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FORMAT) return { ok: false, reason: "malformed" }
  const out: Record<string, { env: Record<string, string>; headers: Record<string, string>; launch?: Record<string, string> }> = {}
  const sealed: Array<{ target: Record<string, string>; name: string; blob: string }> = []
  let plaintextValues = false
  if (isRecord(parsed.entries)) {
    for (const [entryId, value] of Object.entries(parsed.entries)) {
      if (!isRecord(value)) continue
      const entry = { env: {} as Record<string, string>, headers: {} as Record<string, string>,
        ...(isRecord(value.launch) ? { launch: {} as Record<string, string> } : {}) }
      for (const part of ["env", "headers", "launch"] as const) {
        const record = value[part]
        const target = entry[part]
        if (!isRecord(record) || !target) continue
        for (const [name, stored] of Object.entries(record)) {
          if (typeof stored === "string") {
            target[name] = stored
            if (stored !== "") plaintextValues = true
          } else if (isCodevalancheEncryptedValue(stored)) {
            sealed.push({ target, name, blob: stored.encryptedBase64 })
          }
        }
      }
      out[entryId] = entry
    }
  }
  if (sealed.length > 0) {
    if (!protector) return { ok: false, reason: "unreadable" }
    let clear: string[]
    try {
      clear = await protector.unprotect(sealed.map((slot) => slot.blob))
    } catch {
      return { ok: false, reason: "unreadable" }
    }
    for (const [index, slot] of sealed.entries()) slot.target[slot.name] = clear[index]!
  }
  return { ok: true, secrets: out, plaintextValues }
}

/** The bytes written to disk: every non-empty value sealed when there is a protector. */
export async function sealCodevalancheDesktopPluginSecrets(
  secrets: CodevalancheDesktopPluginSecrets,
  protector: CodevalancheSecretProtector | null,
): Promise<string> {
  if (!protector) return serializeCodevalancheDesktopPluginSecrets(secrets)
  const plaintexts: string[] = []
  const slots: Array<{ target: Record<string, unknown>; name: string }> = []
  const entries: Record<string, { env: Record<string, unknown>; headers: Record<string, unknown>; launch?: Record<string, unknown> }> = {}
  for (const [entryId, entry] of Object.entries(secrets)) {
    const copy = { env: { ...entry.env } as Record<string, unknown>, headers: { ...entry.headers } as Record<string, unknown>,
      ...(entry.launch ? { launch: { ...entry.launch } as Record<string, unknown> } : {}) }
    for (const part of ["env", "headers", "launch"] as const) {
      const target = copy[part]
      if (!target) continue
      for (const [name, value] of Object.entries(entry[part] ?? {})) {
        if (value === "") continue
        plaintexts.push(value)
        slots.push({ target, name })
      }
    }
    entries[entryId] = copy
  }
  const blobs = await protectCodevalancheSecretsVerified(protector, plaintexts)
  for (const [index, slot] of slots.entries()) slot.target[slot.name] = { [CODEVALANCHE_SECRET_AT_REST_FIELD]: blobs[index] }
  return `${JSON.stringify({ format: CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FORMAT, entries }, null, 2)}\n`
}
