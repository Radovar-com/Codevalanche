/**
 * Secret values at rest: connector sign-ins and MCP secret values.
 *
 * THE DEFECT. `harness-private/connector-tokens.json` and
 * `harness-private/plugin-secrets.json` held OAuth access/refresh tokens,
 * client secrets and MCP `env`/header values as plaintext JSON. The directory
 * is owner-only, but anything that runs as the user (a backup tool, a copied
 * profile, a sync folder, a stray `type` in a terminal) read them verbatim —
 * while the model API keys beside them have always been encrypted.
 *
 * THE FIX: the SAME custody the model keys use. Model keys are Chromium
 * OSCrypt blobs (`secrets_store.rs` / `secrets_custody.rs`):
 *
 *   value = "v10" ++ nonce[12] ++ AES-256-GCM(plaintext) ++ tag[16]
 *   key   = <userData>/Local State -> os_crypt.encrypted_key
 *         = base64("DPAPI" ++ CryptProtectData(key[32]))
 *
 * This module writes exactly that blob with exactly that key, read from the
 * very `Local State` the shell reads (`CODEVALANCHE_DESKTOP_USER_DATA_DIR` is
 * the shell's `user_data_path`, see `sidecar.rs`). When a profile has no
 * `Local State` yet, the value is a raw DPAPI blob — Chromium's legacy Windows
 * form, which `encrypt_v10` in the account-credential authority also falls
 * back to. Node has no DPAPI binding, so the one DPAPI call (unwrapping the
 * key, once per process; or the raw form) goes through
 * `System.Security.Cryptography.ProtectedData` in Windows PowerShell, started
 * by absolute path with the data on stdin — never on a command line.
 *
 * macOS and Linux use the shared native custody authority (Keychain and
 * Secret Service). Missing or locked native custody refuses writes.
 *
 * On disk an encrypted value is `{ "encryptedBase64": "<blob>" }` in place of
 * the string. An older build (0.2.9426) reads that as "no value" — its
 * connector shows "sign in again" and its MCP value is blank — it never sends
 * the blob anywhere as if it were a token.
 */

import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"

import { resolveCodevalancheWindowsSystemExecutable } from "./codevalancheWindowsExecutablePaths.ts"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"
import { createCodevalancheNativeSecretBatch, createCodevalancheNativeSecretProtector } from "./platform/codevalancheNativeSecretProtector.ts"

export const CODEVALANCHE_SECRET_AT_REST_FIELD = "encryptedBase64"
const OSCRYPT_PREFIX = Buffer.from("v10", "latin1")
const WRAPPED_KEY_PREFIX = Buffer.from("DPAPI", "latin1")
const NONCE_LEN = 12
const TAG_LEN = 16
const KEY_LEN = 32
const POWERSHELL_TIMEOUT_MS = 30_000

export type CodevalancheEncryptedValue = Readonly<{ encryptedBase64: string }>

/**
 * Encrypts and decrypts batches of values. `protect` returns one base64 blob
 * per plaintext; `unprotect` one plaintext per blob, and REJECTS when any blob
 * cannot be decrypted — a caller must never mistake an unreadable value for
 * an absent one.
 */
export type CodevalancheSecretProtector = Readonly<{
  protect: (plaintexts: readonly string[]) => Promise<string[]>
  unprotect: (blobs: readonly string[]) => Promise<string[]>
  /**
   * Like `unprotect`, but a value this account's key definitively cannot
   * decrypt (another user's DPAPI blob, a v10 blob failing authentication
   * under the key that WAS found) comes back `null` instead of rejecting the
   * batch. A failure that says nothing about the value (DPAPI unavailable,
   * timed out, backing off, no key yet) still rejects.
   */
  unprotectEach?: (blobs: readonly string[]) => Promise<Array<string | null>>
}>

export function isCodevalancheEncryptedValue(value: unknown): value is CodevalancheEncryptedValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  const blob = (value as Record<string, unknown>)[CODEVALANCHE_SECRET_AT_REST_FIELD]
  return keys.length === 1 && typeof blob === "string" && blob.length > 0
}

// ---------------------------------------------------------------------------
// DPAPI through Windows PowerShell
// ---------------------------------------------------------------------------

/** Runs DPAPI (CurrentUser scope) over a batch. Exported for the test seam only. */
export type CodevalancheDpapiBatch = (mode: "protect" | "unprotect", inputs: readonly Buffer[]) => Promise<Buffer[]>

// The assembly is loaded by name, not with Add-Type: resolving a cmdlet makes a
// PowerShell started without a module path scan every installed module first,
// which took tens of seconds per call on a hosted Windows runner.
const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[void][System.Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
  "$mode = [Console]::In.ReadLine()",
  "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  if ($line -eq '') { continue }",
  "  if ($mode -eq 'protect') {",
  "    $out = [System.Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($line), $null, $scope)",
  "    [Console]::Out.WriteLine([Convert]::ToBase64String($out))",
  "    continue",
  "  }",
  // One value this account cannot decrypt is reported on its own line ('!'),
  // so the other values of the batch are still answered.
  "  try { $out = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($line), $null, $scope) }",
  "  catch { [Console]::Out.WriteLine('!'); continue }",
  "  [Console]::Out.WriteLine([Convert]::ToBase64String($out))",
  "}",
].join("\n")

/** Only what Windows PowerShell needs to start: no token-bearing variable is inherited. */
function powershellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: Record<string, string> = {}
  for (const name of ["SystemRoot", "SYSTEMROOT", "windir", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "USERNAME", "USERDOMAIN", "ComSpec", "PATHEXT"]) {
    const value = env[name]
    if (typeof value === "string" && value.length > 0) out[name] = value
  }
  // Typed as ProcessEnv for spawn; it deliberately carries no NODE_ENV and no token.
  return out as NodeJS.ProcessEnv
}

export function createCodevalanchePowerShellDpapiBatch(env: NodeJS.ProcessEnv = process.env): CodevalancheDpapiBatch {
  return (mode, inputs) => new Promise<Buffer[]>((resolve, reject) => {
    if (inputs.length === 0) {
      resolve([])
      return
    }
    const encoded = Buffer.from(DPAPI_SCRIPT, "utf16le").toString("base64")
    const child = spawnCodevalancheBackgroundProcess(
      // The absolute system path (never PATH or a workspace cwd).
      resolveCodevalancheWindowsSystemExecutable("powershell.exe", env),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { env: powershellEnvironment(env), stdio: ["pipe", "pipe", "pipe"] },
    )
    const stdout: Buffer[] = []
    let settled = false
    const finish = (error: Error | null, value?: Buffer[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value ?? [])
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new Error("secret_at_rest_dpapi_timeout"))
    }, POWERSHELL_TIMEOUT_MS)
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
    // stderr is drained and dropped: it can only describe a failure, and the
    // typed error below is what callers act on.
    child.stderr.on("data", () => undefined)
    child.on("error", () => finish(new Error("secret_at_rest_dpapi_unavailable")))
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error("secret_at_rest_dpapi_failed"))
        return
      }
      const lines = Buffer.concat(stdout).toString("ascii").split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0)
      if (lines.length !== inputs.length) {
        finish(new Error("secret_at_rest_dpapi_failed"))
        return
      }
      // '!' = this value could not be decrypted: an empty buffer, which no
      // sealed value (never an empty string) can decrypt to.
      finish(null, lines.map((line) => (line === "!" ? Buffer.alloc(0) : Buffer.from(line, "base64"))))
    })
    child.stdin.on("error", () => undefined)
    child.stdin.end(`${mode}\n${inputs.map((input) => input.toString("base64")).join("\n")}\n`)
  })
}

// ---------------------------------------------------------------------------
// The OSCrypt-compatible protector
// ---------------------------------------------------------------------------

export type CodevalancheOsCryptProtectorOptions = Readonly<{
  userDataDir: string
  dpapi: CodevalancheDpapiBatch
  readText?: (filePath: string) => Promise<string>
  /** How long a failed DPAPI call is remembered (no new PowerShell meanwhile). Default 60 s. */
  failureBackoffMs?: number
  /** A DPAPI call pending longer than this makes new calls fail at once instead of queueing a PowerShell each. Default 3 s. */
  slowCallMs?: number
  now?: () => number
}>

const DPAPI_FAILURE_BACKOFF_MS = 60_000
const DPAPI_SLOW_CALL_MS = 3_000

/**
 * DPAPI is a PowerShell process. One that failed (or hangs until its 30 s
 * timeout, as when AMSI/Defender stalls PowerShell's start) must not be paid
 * again by every read: a failure is remembered for a bounded interval, and
 * while one call is already stuck no further process is started. Callers get
 * an immediate error, which the stores answer the way they answer any DPAPI
 * failure (a plaintext file stays readable and is migrated later).
 */
function guardDpapi(options: CodevalancheOsCryptProtectorOptions): CodevalancheDpapiBatch {
  const backoffMs = options.failureBackoffMs ?? DPAPI_FAILURE_BACKOFF_MS
  const slowMs = options.slowCallMs ?? DPAPI_SLOW_CALL_MS
  const now = options.now ?? Date.now
  let failedAt: number | null = null
  const pending = new Map<number, number>()
  let sequence = 0
  return async (mode, inputs) => {
    const started = now()
    if (failedAt !== null && started - failedAt < backoffMs) throw new Error("secret_at_rest_dpapi_backoff")
    for (const since of pending.values()) {
      if (started - since >= slowMs) throw new Error("secret_at_rest_dpapi_busy")
    }
    const call = ++sequence
    pending.set(call, started)
    try {
      const out = await options.dpapi(mode, inputs)
      failedAt = null
      return out
    } catch (error) {
      failedAt = now()
      throw error
    } finally {
      pending.delete(call)
    }
  }
}

async function readMasterKey(options: CodevalancheOsCryptProtectorOptions): Promise<Buffer | null> {
  let raw: string
  try {
    raw = await (options.readText ?? ((filePath: string) => readFile(filePath, "utf8")))(
      path.join(/*turbopackIgnore: true*/ options.userDataDir, "Local State"),
    )
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw new Error("secret_at_rest_key_unreadable")
  }
  let encoded: unknown
  try {
    encoded = (JSON.parse(raw) as { os_crypt?: { encrypted_key?: unknown } } | null)?.os_crypt?.encrypted_key
  } catch {
    throw new Error("secret_at_rest_key_unreadable")
  }
  if (encoded === undefined) return null
  if (typeof encoded !== "string") throw new Error("secret_at_rest_key_unreadable")
  const wrapped = Buffer.from(encoded, "base64")
  if (!wrapped.subarray(0, WRAPPED_KEY_PREFIX.length).equals(WRAPPED_KEY_PREFIX)) throw new Error("secret_at_rest_key_unreadable")
  const [key] = await options.dpapi("unprotect", [wrapped.subarray(WRAPPED_KEY_PREFIX.length)])
  if (!key || key.length !== KEY_LEN) throw new Error("secret_at_rest_key_unreadable")
  return key
}

function encryptV10(key: Buffer, plaintext: string): Buffer {
  const nonce = randomBytes(NONCE_LEN)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return Buffer.concat([OSCRYPT_PREFIX, nonce, body, cipher.getAuthTag()])
}

function decryptV10(key: Buffer, blob: Buffer): string {
  if (blob.length < OSCRYPT_PREFIX.length + NONCE_LEN + TAG_LEN) throw new Error("secret_at_rest_value_unreadable")
  const nonce = blob.subarray(OSCRYPT_PREFIX.length, OSCRYPT_PREFIX.length + NONCE_LEN)
  const tag = blob.subarray(blob.length - TAG_LEN)
  const body = blob.subarray(OSCRYPT_PREFIX.length + NONCE_LEN, blob.length - TAG_LEN)
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8")
  } catch {
    throw new Error("secret_at_rest_value_unreadable")
  }
}

function isV10(blob: Buffer): boolean {
  return blob.subarray(0, OSCRYPT_PREFIX.length).equals(OSCRYPT_PREFIX)
}

export function createCodevalancheOsCryptSecretProtector(protectorOptions: CodevalancheOsCryptProtectorOptions): CodevalancheSecretProtector {
  const options: CodevalancheOsCryptProtectorOptions = { ...protectorOptions, dpapi: guardDpapi(protectorOptions) }
  // Only a key that was found is kept: a profile with no `Local State` yet may
  // get one from the shell later, and the next call should then use it.
  let key: Promise<Buffer | null> | null = null
  const masterKey = async (): Promise<Buffer | null> => {
    if (!key) key = readMasterKey(options)
    try {
      const value = await key
      if (!value) key = null
      return value
    } catch (error) {
      key = null
      throw error
    }
  }
  // Raw-DPAPI blobs decrypted in this process, so a launch does not start
  // PowerShell for every read of an unchanged file.
  const rawPlaintexts = new Map<string, string>()
  const unprotectEach = async (encodedBlobs: readonly string[]): Promise<Array<string | null>> => {
    const out = new Array<string | null>(encodedBlobs.length)
    const raw: Array<{ index: number; encoded: string }> = []
    let found: Buffer | null | undefined
    for (const [index, encoded] of encodedBlobs.entries()) {
      const blob = Buffer.from(encoded, "base64")
      if (isV10(blob)) {
        if (found === undefined) found = await masterKey()
        if (!found) throw new Error("secret_at_rest_key_unavailable")
        try {
          out[index] = decryptV10(found, blob)
        } catch {
          out[index] = null
        }
      } else {
        const cached = rawPlaintexts.get(encoded)
        if (cached !== undefined) out[index] = cached
        else raw.push({ index, encoded })
      }
    }
    if (raw.length > 0) {
      const clear = await options.dpapi("unprotect", raw.map((entry) => Buffer.from(entry.encoded, "base64")))
      if (clear.length !== raw.length) throw new Error("secret_at_rest_dpapi_failed")
      for (const [position, entry] of raw.entries()) {
        const bytes = clear[position]!
        if (bytes.length === 0) {
          out[entry.index] = null
          continue
        }
        const plaintext = bytes.toString("utf8")
        rawPlaintexts.set(entry.encoded, plaintext)
        out[entry.index] = plaintext
      }
    }
    return out
  }
  return {
    async protect(plaintexts) {
      if (plaintexts.length === 0) return []
      const found = await masterKey()
      if (found) return plaintexts.map((plaintext) => encryptV10(found, plaintext).toString("base64"))
      const blobs = await options.dpapi("protect", plaintexts.map((plaintext) => Buffer.from(plaintext, "utf8")))
      // Only a successful DECRYPT may populate rawPlaintexts. Seeding it from
      // encryption input made protectCodevalancheSecretsVerified compare the
      // plaintext with itself, allowing an unreadable ciphertext onto disk.
      return blobs.map(blob => blob.toString("base64"))
    },
    async unprotect(encodedBlobs) {
      let opened: Array<string | null>
      try {
        opened = await unprotectEach(encodedBlobs)
      } catch (error) {
        if (error instanceof Error && error.message === "secret_at_rest_key_unavailable") throw error
        throw new Error("secret_at_rest_value_unreadable")
      }
      if (opened.some((value) => value === null)) throw new Error("secret_at_rest_value_unreadable")
      return opened as string[]
    },
    unprotectEach,
  }
}

// ---------------------------------------------------------------------------
// The default for this process
// ---------------------------------------------------------------------------

const PROTECTORS_KEY = Symbol.for("codevalanche.desktop.secretAtRest.protectors")

function protectorTable(): Map<string, CodevalancheSecretProtector> {
  const holder = globalThis as unknown as Record<symbol, Map<string, CodevalancheSecretProtector> | undefined>
  let table = holder[PROTECTORS_KEY]
  if (!table) {
    table = new Map()
    holder[PROTECTORS_KEY] = table
  }
  return table
}

/**
 * Windows shares the profile's unwrapped DPAPI key across route bundles.
 * macOS and Linux share the native authority with the shell. Missing profile,
 * executable, keyring or bus refuses; null would permit plaintext storage.
 */
export function resolveCodevalancheSecretProtector(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CodevalancheSecretProtector | null {
  const custody = codevalancheDesktopPlatform(platform).secretCustody
  if (custody === "keychain" || custody === "secret_service") {
    const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
    if (!userDataDir || !path.isAbsolute(userDataDir)) {
      const unavailable = async (): Promise<never> => { throw new Error("secret_at_rest_profile_unavailable") }
      return { protect: unavailable, unprotect: unavailable, unprotectEach: unavailable }
    }
    const root = path.resolve(userDataDir)
    // Platform and packaged resource root are part of the backend identity.
    const cacheKey = `${platform}:${root}:${env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH ?? ""}`
    const table = protectorTable()
    let protector = table.get(cacheKey)
    if (!protector) {
      protector = createCodevalancheNativeSecretProtector({ userDataDir: root, run: createCodevalancheNativeSecretBatch({ env, platform }) })
      table.set(cacheKey, protector)
    }
    return protector
  }
  if (custody !== "dpapi") return null
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  const root = path.resolve(userDataDir)
  const table = protectorTable()
  let protector = table.get(root)
  if (!protector) {
    // PowerShell starts from THIS process's system variables, not from the profile
    // env a caller passed (often a partial object naming only the profile).
    protector = createCodevalancheOsCryptSecretProtector({ userDataDir: root, dpapi: createCodevalanchePowerShellDpapiBatch(process.env) })
    table.set(root, protector)
  }
  return protector
}

// ---------------------------------------------------------------------------
// Helpers the stores share
// ---------------------------------------------------------------------------

/**
 * Encrypts then decrypts, and only returns the blobs when every value comes
 * back identical: a store never replaces a readable value with one it could
 * not read back.
 */
export async function protectCodevalancheSecretsVerified(
  protector: CodevalancheSecretProtector,
  plaintexts: readonly string[],
): Promise<string[]> {
  const blobs = await protector.protect(plaintexts)
  if (blobs.length !== plaintexts.length) throw new Error("secret_at_rest_protect_failed")
  const back = await protector.unprotect(blobs)
  for (const [index, plaintext] of plaintexts.entries()) {
    if (back[index] !== plaintext) throw new Error("secret_at_rest_protect_failed")
  }
  return blobs
}
