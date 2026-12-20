/**
 * Executes EVERY test file in this repository under poisoned ambient user
 * locations and records, per file, what it left behind.
 *
 * This is the evidence generator behind the coverage layer of
 * tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts. The pin cannot run
 * 1000+ test files on every gate, so it runs the files this working tree
 * CHANGED and, for the rest, requires each one to be byte-identical to content
 * that this sweep already executed and cleared. The manifest is therefore keyed
 * by content hash: a test file that changes by one byte stops being covered by
 * its old verdict, and the pin says so. Input identities also bind the observed
 * product/helpers, platform/runtime and native outputs; legacy entries are stale.
 *
 * Usage (from the repository root):
 *   node --experimental-strip-types --experimental-specifier-resolution=node \
 *     tests/_helpers/codevalancheTestSandboxSweep.mjs [--concurrency=6] [--timeout-ms=90000] [--only=<substring>]
 *
 * It writes tests/_helpers/codevalanche-test-isolation-sweep.json. It never writes
 * anywhere else, and every child it spawns has APPDATA, LOCALAPPDATA,
 * USERPROFILE and HOME redirected into a disposable directory, so this sweep is
 * SAFER to run than the ordinary test suite it is sweeping.
 */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { captureSandboxSweepInputs, sandboxSweepInputsMatch } from "./codevalancheTestSandboxInputs.mjs"

const HELPERS_DIR = import.meta.dirname
const REPO_ROOT = path.resolve(HELPERS_DIR, "..", "..")
export const SWEEP_MANIFEST_PATH = path.join(HELPERS_DIR, "codevalanche-test-isolation-sweep.json")

/** Content hash of a test file, normalised for line endings so CRLF checkouts agree. */
export function hashTestFile(absolutePath) {
  const text = readFileSync(absolutePath, "utf8").replace(/\r\n/g, "\n")
  return createHash("sha256").update(text).digest("hex").slice(0, 32)
}

export function listTestFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) listTestFiles(absolute, out)
    else if (entry.name.endsWith(".test.mts")) out.push(absolute)
  }
  return out
}

export function toRepoRelative(absolutePath) {
  return path.relative(REPO_ROOT, absolutePath).split(path.sep).join("/")
}

if (import.meta.filename === process.argv[1] || process.argv[1]?.endsWith("codevalancheTestSandboxSweep.mjs")) {
  const argOf = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
    return hit ? hit.slice(name.length + 3) : fallback
  }
  const concurrency = Number(argOf("concurrency", "6"))
  const timeoutMs = Number(argOf("timeout-ms", "90000"))
  const only = argOf("only", "")
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim()
  if (!/^[a-f0-9]{40}$/u.test(head)) throw new Error("Sweep requires an exact Git HEAD SHA.")

  const probe = await import(pathToFileURL(path.join(HELPERS_DIR, "codevalancheTestSandboxProbe.mts")).href)

  const files = listTestFiles(path.join(REPO_ROOT, "tests"))
    .map(toRepoRelative)
    .filter((file) => file !== "tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts")
    .filter((file) => (only === "" ? true : only.split(",").some((needle) => file.includes(needle))))
    .sort()

  const inputsBefore = captureSandboxSweepInputs({ root: REPO_ROOT })
  const results = {}
  let index = 0
  let done = 0

  async function worker() {
    for (;;) {
      const mine = index++
      if (mine >= files.length) return
      const file = files[mine]
      const testHashBefore = hashTestFile(path.join(REPO_ROOT, file))
      const started = Date.now()
      const result = await probe.runUnderPoisonedAmbientAsync(file, { asTestFile: true, timeoutMs })
      // Execution is a separate proof from filesystem residue. A failed or
      // skipped-only test stays unverified even if it also left tool noise.
      const verdict =
        result.timedOut
          ? "unverified-timeout"
          : result.exitCode !== 0
            ? "unverified-failed"
            : result.testsRun === null
              ? "unverified-no-count"
              : result.testsRun === 0
                ? "unverified-zero-tests"
                : Number(/(?:^|\n)\s*(?:ℹ|#)\s*skipped\s+(\d+)/u.exec(result.stdout)?.[1] ?? 0) === result.testsRun
                  ? "unverified-skipped-only"
                  : result.escapes.length > 0
                    ? "leak"
                    : "clean"
      results[file] = {
        verdict,
        hash: testHashBefore,
        inputs: hashTestFile(path.join(REPO_ROOT, file)) === testHashBefore ? inputsBefore : null,
        testsRun: result.testsRun,
        exitCode: result.exitCode,
        node: process.version,
        platform: process.platform,
        head,
        ms: Date.now() - started,
        escapes: result.escapes.map((e) => `${e.locator}:${e.relativePath}`),
      }
      done += 1
      // Named per file so the directory that used to appear at the repository
      // root after a sweep has an owner; with several workers in flight the
      // attribution is "appeared during", not proof.
      const residue = (result.cwdResidue ?? []).length > 0
        ? ` cwd-residue[${result.cwdResidue.join(", ")}]`
        : ""
      if (verdict !== "clean" || residue !== "") {
        process.stdout.write(`${String(done).padStart(4)}/${files.length} ${verdict}${residue} ${file}\n`)
      } else if (done % 50 === 0) {
        process.stdout.write(`${String(done).padStart(4)}/${files.length} ...\n`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()))

  const inputsAfter = captureSandboxSweepInputs({ root: REPO_ROOT })
  if (!sandboxSweepInputsMatch(inputsBefore, inputsAfter)) {
    for (const entry of Object.values(results)) entry.inputs = null
  }

  // `--merge` updates the entries this run produced and leaves the rest alone,
  // so a targeted re-sweep after editing a handful of files does not throw away
  // evidence for the thousand that were not touched.
  let merged = results
  if (process.argv.includes("--merge")) {
    try {
      const existing = JSON.parse(readFileSync(SWEEP_MANIFEST_PATH, "utf8"))
      merged = { ...existing.files, ...results }
    } catch {
      merged = results
    }
  }
  // Entries for files that no longer exist are dropped: a stale verdict for a
  // deleted path is evidence about nothing.
  const live = new Set(listTestFiles(path.join(REPO_ROOT, "tests")).map(toRepoRelative))
  for (const file of Object.keys(merged)) if (!live.has(file)) delete merged[file]

  const ordered = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]))
  writeFileSync(
    SWEEP_MANIFEST_PATH,
    `${JSON.stringify({ sweptAt: new Date().toISOString(), files: ordered }, null, 2)}\n`,
    "utf8",
  )
  const tally = {}
  for (const entry of Object.values(ordered)) tally[entry.verdict] = (tally[entry.verdict] ?? 0) + 1
  process.stdout.write(`\nswept ${Object.keys(ordered).length} files: ${JSON.stringify(tally)}\n`)
}
