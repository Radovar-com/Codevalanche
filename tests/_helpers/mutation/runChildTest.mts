import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

/**
 * L8 support: runs ANOTHER node:test file as a child process (optionally with a module/fs mutation
 * applied through a loader hook, never by editing the worktree) and returns its exit status and TAP.
 * Used by the "tests that cannot fail" proofs: if the invariant a test claims to guard is broken
 * (the mutation) and the child still exits 0, the guard is a lie.
 */
const here = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(here, "..", "..", "..")

export type ChildTestResult = {
  status: number | null
  tap: string
  stderr: string
  /** TAP lines that are test points (ok / not ok), with their directive text. */
  points: Array<{ ok: boolean; title: string; directive: string | null }>
}

export function runChildTest(input: {
  testFile: string // repo-relative or absolute
  cwd?: string
  /** repo-relative product-module mutations applied by the `load` hook (module graph). */
  moduleMutations?: Array<{ file: string; find: string; replace: string; all?: boolean }>
  /** repo-relative text mutations applied to fs reads (for tests that read product SOURCE text). */
  fsMutations?: Array<{ file: string; find: string; replace: string; all?: boolean }>
  testNamePattern?: string
  extraEnv?: Record<string, string>
}): ChildTestResult {
  const args = [
    "--experimental-strip-types",
    "--experimental-specifier-resolution=node",
    "--experimental-test-module-mocks",
  ]
  const env: NodeJS.ProcessEnv = { ...process.env, ...(input.extraEnv ?? {}) }
  // The child must not inherit the parent's test-runner plumbing.
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST_")) delete env[key]
  delete env.L8_MUTATIONS
  delete env.L8_FS_MUTATIONS
  if (input.moduleMutations?.length) {
    env.L8_MUTATIONS = JSON.stringify(input.moduleMutations)
    args.push("--import", pathToFileURL(path.join(here, "mutate-register.mjs")).href)
  }
  if (input.fsMutations?.length) {
    env.L8_FS_MUTATIONS = JSON.stringify(input.fsMutations)
    args.push("--import", pathToFileURL(path.join(here, "fs-mutate.mjs")).href)
  }
  args.push("--test", "--test-concurrency=1", "--test-reporter=tap")
  if (input.testNamePattern) args.push(`--test-name-pattern=${input.testNamePattern}`)
  args.push(path.isAbsolute(input.testFile) ? input.testFile : path.join(REPO_ROOT, input.testFile))
  const run = spawnSync(process.execPath, args, {
    cwd: input.cwd ?? REPO_ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    windowsHide: true,
  })
  if (run.error || run.signal) throw run.error ?? new Error(`child test terminated by ${run.signal}`)
  const tap = run.stdout ?? ""
  const points: ChildTestResult["points"] = []
  for (const line of tap.split(/\r?\n/u)) {
    const match = /^(\s*)(not ok|ok) \d+ - (.*?)(?: # (TODO|SKIP)\b.*)?$/u.exec(line)
    if (!match) continue
    points.push({ ok: match[2] === "ok", title: match[3]!, directive: match[4] ?? null })
  }
  return { status: run.status, tap, stderr: run.stderr ?? "", points }
}
