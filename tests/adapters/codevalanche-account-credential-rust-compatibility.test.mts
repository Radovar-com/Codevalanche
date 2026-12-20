import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

/**
 * RETIRED at the 2026-08-30 Electron deletion — the half that had no subject.
 *
 * This file used to prove ENVELOPE COMPATIBILITY in both directions: an
 * account vault sealed by Electron's `safeStorage` opens in the Rust
 * credential authority, and one sealed by Rust opens again in Electron if the
 * migration were rolled back. It did that by packaging a real Electron app
 * with `electron-builder` and running it.
 *
 * `34a76e934` deleted `desktop/electron` whole in an owner-approved atomic
 * cutover, and `electron` and `electron-builder` left package.json with it, so
 * the file could not even be imported: every run died on
 * ERR_MODULE_NOT_FOUND before the first assertion. There is no Electron to be
 * compatible with and no shell to roll back to, so the cross-shell claim is
 * retired rather than repaired.
 *
 * What is NOT retired is the property underneath it that still has a subject:
 * the Rust authority is the sole owner of the account vault, it round-trips its
 * own envelope at a given binding, and what lands on disk is ciphertext. That
 * is what this file proves now, against the real binary.
 */

const ROOT = process.cwd()
const RUST_ROOT = path.join(ROOT, "desktop", "native", "rust")
const HOST = path.join(
  RUST_ROOT,
  "target",
  "debug",
  process.platform === "win32"
    ? "codevalanche-account-credential-authority.exe"
    : "codevalanche-account-credential-authority",
)

/**
 * Builds the authority, or explains why it cannot be built.
 *
 * A missing toolchain must SKIP with a reason, never hang and never pass: a
 * silent green here would mean "the vault is sealed" on a machine that never
 * opened it.
 */
function ensureCredentialAuthority(): string | null {
  if (existsSync(HOST)) return null
  const probe = spawnSync("cargo", ["--version"], { encoding: "utf8", windowsHide: true, timeout: 30_000 })
  if (probe.error || probe.status !== 0) {
    return "cargo is not available, so the Rust account-credential authority cannot be built or observed"
  }
  try {
    execFileSync("cargo", ["build", "-p", "codevalanche-account-credential-authority"], {
      cwd: RUST_ROOT,
      stdio: "ignore",
      windowsHide: true,
      timeout: 600_000,
    })
  } catch (error) {
    return `the Rust account-credential authority failed to build: ${(error as Error).message}`
  }
  return existsSync(HOST) ? null : "cargo reported success but produced no account-credential authority binary"
}

function runRust(request: Record<string, unknown>) {
  const result = spawnSync(HOST, [], {
    input: JSON.stringify(request),
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  })
  assert.equal(result.error, undefined, `${result.error?.message ?? ""}`)
  const response = JSON.parse(result.stdout) as Record<string, never>
  return { result, response }
}

test("the Rust authority round-trips its own account vault and writes only ciphertext", (t) => {
  const blocked = ensureCredentialAuthority()
  if (blocked) {
    t.skip(blocked)
    return
  }

  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-account-credential-compat-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const userDataPath = path.join(root, "profile")
  const authRoot = path.join(userDataPath, "auth")
  mkdirSync(authRoot, { recursive: true })

  const binding = {
    userDataPath,
    installId: "install-a",
    issuer: "https://issuer.example",
    clientId: "desktop",
    applicationName: "Codevalanche Desktop",
    nowMs: 1_800_000_000_000,
  }

  const written = runRust({
    operation: "save",
    ...binding,
    payload: {
      refreshToken: "rust-refresh",
      idToken: "rust-id",
      identitySnapshot: { sub: "subject-a", email: "rust@example.test" },
      lastOnlineAuthAt: "2026-08-02T10:00:00.000Z",
    },
  })
  assert.equal(written.result.status, 0, `${written.result.stderr}\n${written.result.stdout}`)

  // The store is the vault's only on-disk form. If either secret is readable
  // here, the envelope is decorative.
  const stored = readFileSync(path.join(authRoot, "creator-account-tokens.json"), "utf8")
  assert.doesNotMatch(stored, /rust-refresh|rust@example\.test/u)

  const opened = runRust({ operation: "load", ...binding })
  assert.equal(opened.result.status, 0, `${opened.result.stderr}\n${opened.result.stdout}`)
  assert.equal((opened.response as { tokens: { refreshToken: string } }).tokens.refreshToken, "rust-refresh")
  assert.equal(
    (opened.response as { tokens: { identitySnapshot: { email: string } } }).tokens.identitySnapshot.email,
    "rust@example.test",
  )

  // A different install must not open it. Without this the round trip proves
  // only that the authority can read a file it just wrote.
  const foreign = runRust({ operation: "load", ...binding, installId: "install-b" })
  assert.notEqual(
    (foreign.response as { tokens?: unknown }).tokens?.["refreshToken" as never],
    "rust-refresh",
    "a vault bound to one install opened under another install id",
  )
})
