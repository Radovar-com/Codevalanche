/**
 * Runs a file in a child process whose ambient user locations are poisoned, and
 * reports every path that file resolved through the ambient fall-back.
 *
 * The verdict is FILESYSTEM RESIDUE, collected after the child has exited. See
 * codevalancheTestSandboxAmbientPoison.mjs for why residue rather than an fs patch.
 *
 * A residue entry is never a guess. Each one is a real path a real run really
 * created, inside a poison directory that was EMPTY when the child started, and
 * each one maps back to the exact absolute path the same code would have written
 * to on a machine where nobody had poisoned anything.
 */
import { spawn, spawnSync } from "node:child_process"
import { type Dirent, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { unsetCodevalancheRealProfileLocators } from "../../scripts/codevalanche-e2e-profile-isolation.mjs"

const HELPERS_DIR = import.meta.dirname
export const REPO_ROOT = path.resolve(HELPERS_DIR, "..", "..")

const POISON_PRELOAD = pathToFileURL(path.join(HELPERS_DIR, "codevalancheTestSandboxAmbientPoison.mjs")).href

/**
 * The flags every Codevalanche test suite is launched with (package.json test
 * scripts, scripts/test-uncovered.mjs). Lot G — G2: module mocks included;
 * without the flag a file that installs one died at load, ran nothing, and still
 * got a residue verdict.
 */
const RUNTIME_FLAGS = [
  "--experimental-strip-types",
  "--experimental-specifier-resolution=node",
  "--experimental-test-module-mocks",
]

export type CodevalancheSandboxEscape = {
  /** Which ambient locator the leaking path was resolved through. */
  readonly locator: string
  /** The path relative to the poisoned locator root — the shape of the leak. */
  readonly relativePath: string
  /** What this same run would have written to on an unpoisoned machine. */
  readonly realEquivalent: string
}

export type CodevalancheSandboxProbeResult = {
  readonly escapes: readonly CodevalancheSandboxEscape[]
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly timedOut: boolean
  /**
   * How many tests the child actually executed, or null when the child was not
   * run as a test file.
   *
   * This exists because of a measured false green. When this probe is itself
   * called from inside a `node --test` process, Node sees NODE_TEST_CONTEXT in
   * the inherited environment, prints "run() is being called recursively within
   * a test file. skipping running files", RUNS NOTHING, and exits 0. A clean
   * exit and an empty poison directory then look exactly like a test that
   * isolates itself perfectly. Every file in the corpus would have been cleared
   * without a single line of it being evaluated.
   *
   * The environment variable is now stripped below, and this count is the proof
   * that the strip worked. A caller that does not check it can be lied to again
   * by the next thing that stops the child early.
   */
  readonly testsRun: number | null
  readonly stdout: string
  readonly stderr: string
  /**
   * Directories the child left under the repository root (its cwd) that did not
   * exist when it started — today only `.creator-workspaces`, the workspace
   * registry's fallback when CODEVALANCHE_WORKSPACE_ROOT is unset, which this
   * probe strips on purpose. An EMPTY one is removed here, because it is this
   * probe's own side effect and it fails the repository-hygiene pin for the next
   * lane; a non-empty one is left in place and named, because then the file
   * wrote product state beside the sources and that is the finding.
   */
  readonly cwdResidue: readonly string[]
}

/** Root-level fallbacks product code reaches for when its own locators are unset. */
const CWD_FALLBACK_DIRECTORIES = [".creator-workspaces"] as const

function snapshotCwdFallbacks(): ReadonlySet<string> {
  const present = new Set<string>()
  for (const name of CWD_FALLBACK_DIRECTORIES) {
    try {
      if (statSync(path.join(REPO_ROOT, name)).isDirectory()) present.add(name)
    } catch {
      // Absent, which is the normal state.
    }
  }
  return present
}

function collectCwdResidue(before: ReadonlySet<string>): string[] {
  const residue: string[] = []
  for (const name of CWD_FALLBACK_DIRECTORIES) {
    if (before.has(name)) continue
    const absolute = path.join(REPO_ROOT, name)
    let entries: string[]
    try {
      entries = readdirSync(absolute)
    } catch {
      continue
    }
    residue.push(entries.length === 0 ? name : `${name} (${entries.length} entries, left in place)`)
    if (entries.length === 0) {
      try {
        rmSync(absolute, { recursive: false, force: true })
      } catch {
        // Another concurrent child may be using it; the next probe will see it.
      }
    }
  }
  return residue
}

/** Reads the test count out of node:test output, spec reporter or TAP. */
function parseTestsRun(stdout: string): number | null {
  const match = /(?:^|\n)\s*(?:ℹ|#)\s*tests\s+(\d+)/.exec(stdout)
  return match ? Number(match[1]) : null
}

function collectFiles(root: string, out: string[] = [], prefix = ""): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    const absolute = path.join(root, entry.name)
    if (entry.isDirectory()) {
      // A directory is itself residue: mkdir of a wrongly-resolved root is how
      // the leaked `codevalanche-models` / `codevalanche-engine` trees get created, and an
      // empty one is invisible to `git status` because git does not track empty
      // directories. Record it, then descend for the files underneath.
      out.push(relative)
      collectFiles(absolute, out, relative)
    } else {
      out.push(relative)
    }
  }
  return out
}

/**
 * Executes `target` under poisoned ambient locations.
 *
 * `asTestFile` runs it through `node --test`, which is how the suites run; a
 * plain script is run directly. Either way the child inherits the real
 * environment apart from the four poisoned locators, because "what this process
 * would have done on this machine" is exactly the question being asked, and
 * replacing the whole environment would invent a different machine.
 */
export function runUnderPoisonedAmbient(
  target: string,
  options: { readonly asTestFile?: boolean; readonly timeoutMs?: number } = {},
): CodevalancheSandboxProbeResult {
  const sandbox = openSandbox()
  try {
    const cwdBefore = snapshotCwdFallbacks()
    const result = spawnSync(process.execPath, childArgs(target, options.asTestFile === true), {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: childEnv(sandbox.root, sandbox.tempRoot),
      maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeoutMs ?? 180_000,
    })

    return {
      escapes: collectEscapes(sandbox.ambientRoot),
      cwdResidue: collectCwdResidue(cwdBefore),
      testsRun: options.asTestFile ? parseTestsRun(result.stdout ?? "") : null,
      exitCode: result.status,
      signal: result.signal,
      // spawnSync reports a timeout by killing the child with a signal and
      // surfacing the reason on `error`; both are checked so a timeout can never
      // be mistaken for a clean run.
      timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || result.signal === "SIGTERM",
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    }
  } finally {
    sandbox.dispose()
  }
}

/**
 * The same observation, driven asynchronously so a sweep can keep several files
 * in flight at once.
 *
 * It deliberately shares childArgs/childEnv/collectEscapes with the synchronous
 * runner above: two independent detectors would be two things to keep honest,
 * and the one nobody runs would rot into a false green.
 */
export async function runUnderPoisonedAmbientAsync(
  target: string,
  options: { readonly asTestFile?: boolean; readonly timeoutMs?: number } = {},
): Promise<CodevalancheSandboxProbeResult> {
  const sandbox = openSandbox()
  try {
    const cwdBefore = snapshotCwdFallbacks()
    const child = spawn(process.execPath, childArgs(target, options.asTestFile === true), {
      cwd: REPO_ROOT,
      env: childEnv(sandbox.root, sandbox.tempRoot),
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>(
      (resolve) => {
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          child.kill("SIGKILL")
        }, options.timeoutMs ?? 180_000)
        child.on("error", () => {
          clearTimeout(timer)
          resolve({ code: null, signal: null, timedOut })
        })
        child.on("close", (code, signal) => {
          clearTimeout(timer)
          resolve({ code, signal, timedOut })
        })
      },
    )

    return {
      escapes: collectEscapes(sandbox.ambientRoot),
      cwdResidue: collectCwdResidue(cwdBefore),
      testsRun: options.asTestFile ? parseTestsRun(stdout) : null,
      exitCode: exit.code,
      signal: exit.signal,
      timedOut: exit.timedOut,
      stdout,
      stderr,
    }
  } finally {
    sandbox.dispose()
  }
}

/**
 * The ONE directory every sandbox this harness mints lives under.
 *
 * Sandboxes used to be minted straight into `os.tmpdir()`, next to whatever
 * else the machine keeps there. Naming a parent buys two things: the harness's
 * whole footprint can be pointed at in one sentence, and the disposer below has
 * something to check a path against before it deletes recursively.
 */
// Git for Windows rejects a checkpoint GIT_DIR when the disposable prefix alone
// pushes the path over its limit. Keep the sandbox inside OS TEMP but short.
export const CODEVALANCHE_TEST_SANDBOX_PARENT = path.join(os.tmpdir(), "c")

/**
 * The confinement rule, as a function, so a test can assert it rather than read
 * it. `true` only for a path strictly inside the sandbox parent.
 *
 * `rmSync(..., { recursive: true, force: true })` is the single most dangerous
 * call in this file, and its argument is composed at runtime. This is what
 * stands between a composition mistake and a recursive delete of somebody's
 * `%TEMP%` — or, one path separator further wrong, of their profile.
 */
export function isCodevalancheSandboxPathConfined(candidate: string): boolean {
  const parent = path.resolve(CODEVALANCHE_TEST_SANDBOX_PARENT)
  const resolved = path.resolve(candidate)
  if (resolved === parent) return false
  const relative = path.relative(parent, resolved)
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * A disposable sandbox: the four poison directories' parent, and the child's
 * own TEMP.
 *
 * WHY TEMP IS IN HERE. Measured 2026-09-04, before this change: a child spawned
 * by this probe reported `os.tmpdir()` as `C:\Users\dev\AppData\Local\Temp` —
 * the machine's own, the same one the installed app uses at runtime — and the
 * directory it created there OUTLIVED the sandbox's disposal. That machine's
 * `%TEMP%` held 1,745 stale `codevalanche-sterile-git-*` directories at the time
 * of the measurement, left by test children over previous runs.
 *
 * That sharing is what made 2026-09-04's D18 possible: the running app's live
 * sterile-Git runtime sat in the same directory a thousand test processes were
 * writing to and cleaning up in, its three EMPTY subdirectories went away, and
 * every git call in the app threw ENOENT until restart. Whatever removed them,
 * a test harness has no business in the directory at all. The child's TEMP now
 * lives and dies with its sandbox.
 */
function openSandbox(): { root: string; ambientRoot: string; tempRoot: string; dispose: () => void } {
  mkdirSync(CODEVALANCHE_TEST_SANDBOX_PARENT, { recursive: true })
  const root = mkdtempSync(path.join(CODEVALANCHE_TEST_SANDBOX_PARENT, "p-"))
  const ambientRoot = path.join(root, "ambient")
  const tempRoot = path.join(root, "temp")
  mkdirSync(ambientRoot, { recursive: true })
  mkdirSync(tempRoot, { recursive: true })
  return {
    root,
    ambientRoot,
    tempRoot,
    // Windows grandchildren can release PowerShell/Rust cache handles a few
    // milliseconds after the observed child closes. Retry the exact sandbox
    // root instead of failing the whole evidence sweep or leaving residue.
    dispose: () => {
      // FAIL CLOSED. If the path being deleted is not inside the harness's own
      // parent, something composed it wrong, and the correct behaviour is to
      // leave a directory behind and say so — never to widen the delete.
      if (!isCodevalancheSandboxPathConfined(root)) {
        throw new Error(
          `codevalancheTestSandboxProbe: refusing to remove ${root}: it is not inside ` +
            `${CODEVALANCHE_TEST_SANDBOX_PARENT}. A recursive delete outside the harness's own sandbox ` +
            "parent is never correct.",
        )
      }
      try {
        rmSync(root, {
          recursive: true,
          force: true,
          maxRetries: 50,
          retryDelay: 100,
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // Evidence was collected before disposal. A long-lived Windows tool
        // handle may keep only this minted OS-temp sandbox busy after the child
        // closes; that is cleanup debt, not a user-location escape.
        if (code !== "EPERM" && code !== "EBUSY") throw error
        // ...but it must not be SILENT cleanup debt. Measured 2026-09-05: a run
        // of the isolation pin left `codevalanche-isolation-probe-En73BH` in the
        // parent and printed nothing, so the first version of this lane's
        // integrator checklist told the reader that any leftover meant a REFUSAL
        // and that a refusal message would name it. There was no message, and
        // there had been no refusal. Say what actually happened instead.
        console.warn(
          `codevalancheTestSandboxProbe: could not remove ${root} (${code}); a Windows handle outlived `
            + "the child. This sandbox is leftover cleanup debt inside "
            + `${CODEVALANCHE_TEST_SANDBOX_PARENT}, not an escape — nothing outside that parent was `
            + "touched, and nothing was left in the user's real locations.",
        )
      }
    },
  }
}

function childArgs(target: string, asTestFile: boolean): string[] {
  const args = [...RUNTIME_FLAGS, "--import", POISON_PRELOAD]
  if (asTestFile) args.push("--test", "--test-concurrency=1")
  args.push(target)
  return args
}

function childEnv(sandboxRoot: string, tempRoot: string): NodeJS.ProcessEnv {
  // Playwright's browser binary is a read-only tool dependency. Keep its
  // installed location explicit while LOCALAPPDATA is poisoned for state writes.
  const playwrightBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
    ?? (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "ms-playwright") : undefined)
  // Rust's launcher and installed toolchain are also external test tools.
  // Their default discovery uses USERPROFILE, which the probe intentionally
  // poisons; name the real installation explicitly without restoring any
  // Codevalanche state locator.
  const rustHome = process.platform === "win32" ? process.env.USERPROFILE : undefined
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(playwrightBrowsersPath ? { PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath } : {}),
    ...(rustHome ? {
      CARGO_HOME: process.env.CARGO_HOME ?? path.join(rustHome, ".cargo"),
      RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(rustHome, ".rustup"),
      CODEVALANCHE_RUST_CARGO: process.env.CODEVALANCHE_RUST_CARGO
        ?? path.join(rustHome, ".cargo", "bin", "cargo.exe"),
    } : {}),
    CODEVALANCHE_TEST_SANDBOX_ROOT: sandboxRoot,
    // Children of the probe must not run the corpus layer of the pin again.
    CODEVALANCHE_TEST_SANDBOX_CHILD: "1",
    // The child's scratch, inside the sandbox that is about to be thrown away.
    // All three names, because `os.tmpdir()` reads TMPDIR then TMP then TEMP on
    // POSIX and TEMP then TMP on Windows, and every spawned tool — git, cargo,
    // PowerShell — reads one of them too. Setting two of three would leave the
    // machine's directory reachable through the third.
    TEMP: tempRoot,
    TMP: tempRoot,
    TMPDIR: tempRoot,
  }
  // The lane preload (scripts/prepare-contained-fs-test-probe.mjs) sets Codevalanche's
  // own locators for every lane. A probe observes what a file does WITHOUT them —
  // that is the whole question — so they are stripped again here; a file that
  // isolates itself sets them back through codevalancheTestSandboxIsolate.mts.
  delete env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  delete env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH
  delete env.CODEVALANCHE_WORKSPACE_ROOT
  // A shell started inside the app also hands down the sidecar's other profile
  // locators (event log, audit chain, settings, the `CREATOR_*` spellings). Nothing is
  // poisoned behind those: a file that honours one would write straight into the
  // the reference profile, out of this detector's sight. Every one that names it goes too.
  unsetCodevalancheRealProfileLocators(env)
  // Node's test runner refuses to run files when it finds this inherited from a
  // parent test process — it warns about recursion and exits 0 having run
  // NOTHING. Inheriting it turns this whole probe into a false green. See
  // `testsRun` above.
  delete env.NODE_TEST_CONTEXT
  return env
}

/** Everything that appeared inside the four poison directories, with attribution. */
function collectEscapes(ambientRoot: string): CodevalancheSandboxEscape[] {
  const escapes: CodevalancheSandboxEscape[] = []
  for (const locator of ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"]) {
    const poisonedRoot = path.join(ambientRoot, locator)
    let exists = false
    try {
      exists = statSync(poisonedRoot).isDirectory()
    } catch {
      exists = false
    }
    if (!exists) continue
    const real = process.env[locator]
    for (const relative of collectFiles(poisonedRoot)) {
      escapes.push({
        locator,
        relativePath: relative,
        realEquivalent: real ? path.join(real, ...relative.split("/")) : `<${locator} unset on this machine>/${relative}`,
      })
    }
  }
  return escapes
}

/** Renders escapes for an assertion message that names the defect precisely. */
export function describeEscapes(escapes: readonly CodevalancheSandboxEscape[]): string {
  return escapes
    .map((e) => `    via ${e.locator}: ${e.relativePath}\n      would have written: ${e.realEquivalent}`)
    .join("\n")
}
