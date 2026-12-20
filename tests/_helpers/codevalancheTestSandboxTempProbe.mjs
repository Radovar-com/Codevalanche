/**
 * Reports where a probe child's SCRATCH really lands, and leaves a canary there.
 *
 * The ambient poison (codevalancheTestSandboxAmbientPoison.mjs) redirects the four
 * locators production code falls back to for USER STATE — APPDATA, LOCALAPPDATA,
 * USERPROFILE, HOME. It says nothing about TEMP, so until this probe was written
 * every child the isolation harness spawned did its scratch work in the same
 * `%TEMP%` the installed app uses at runtime.
 *
 * That shared directory is not hypothetical. On 2026-09-04 the running app died
 * because the three empty subdirectories of its live sterile-Git runtime
 * (`<TEMP>\codevalanche-sterile-git-<pid>-*\{hooks,template,home}`) were gone;
 * every git call afterwards threw ENOENT on `lstat`, the provider classified it
 * as `claude_cli_not_installed`, and every run in the app failed until restart.
 * 1,739 stale `codevalanche-sterile-git-*` directories were sitting in that same
 * `%TEMP%`, left there by test children — one shared directory, the app's live
 * runtime and a thousand test processes writing into it.
 *
 * This child answers one question: given a sandbox, does the code running
 * inside it resolve its temporary directory to that sandbox, or to the
 * machine's? It creates a directory of exactly the shape that mattered — a
 * mkdtemp root with an EMPTY subdirectory inside it — and does NOT clean it up,
 * because the point is what a child leaves behind on the machine when nobody
 * tidies after it.
 */
import { mkdirSync, mkdtempSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export const CODEVALANCHE_TEMP_CANARY_PREFIX = "codevalanche-confinement-canary-"

const canaryRoot = mkdtempSync(path.join(os.tmpdir(), CODEVALANCHE_TEMP_CANARY_PREFIX))
// The empty subdirectory is the shape that killed the app: git tracks no empty
// directory, so nothing in the product recreated it, and nothing in `git status`
// showed it missing.
const canaryEmptyChild = path.join(canaryRoot, "hooks")
mkdirSync(canaryEmptyChild, { recursive: true })

process.stdout.write(`${JSON.stringify({
  tmpdir: os.tmpdir(),
  env: {
    TEMP: process.env.TEMP ?? null,
    TMP: process.env.TMP ?? null,
    TMPDIR: process.env.TMPDIR ?? null,
  },
  canaryRoot,
  canaryEmptyChild,
  sandboxRoot: process.env.CODEVALANCHE_TEST_SANDBOX_ROOT ?? null,
})}\n`)
