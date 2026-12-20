// L3 hunt helper: a HOSTILE foreign repository whose every execution vector writes a harmless marker.
//
// Scenario (mandate L3, angle A): the user opens a workspace received from someone else - a zip that
// carries its own `.git` directory, so `.git/config`, `.git/hooks/*`, `.gitattributes` and `.gitmodules`
// are all attacker-chosen. The application reads such a folder through the "sterile Git" service. Each
// vector a test arms is a way Git can run a program on its own; each program is `marker-writer.mjs`, which only
// appends one label to a marker file. No network, no deletion, no persistence.
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export const fwd = (value: string) => value.replace(/\\/g, "/")

export type MarkerKit = {
  readonly root: string
  readonly markerFile: string
  /** A shell-safe command line (forward slashes, quoted) that appends `label` to the marker file. */
  command(label: string): string
  /** Labels written so far, in order. */
  read(): Promise<string[]>
  reset(): Promise<void>
  dispose(): Promise<void>
}

export async function createMarkerKit(prefix = "l3-trap-"): Promise<MarkerKit> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  const writer = path.join(root, "marker-writer.mjs")
  const markerFile = path.join(root, "markers.log")
  await writeFile(
    writer,
    'import fs from "node:fs"\nfs.appendFileSync(process.argv[2], String(process.argv[3]) + "\\n", "utf8")\n',
    "utf8",
  )
  return {
    root,
    markerFile,
    command: (label: string) => `"${fwd(process.execPath)}" "${fwd(writer)}" "${fwd(markerFile)}" ${label}`,
    read: async () => (await readFile(markerFile, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean),
    reset: async () => { await rm(markerFile, { force: true }) },
    dispose: async () => { await rm(root, { recursive: true, force: true }) },
  }
}

/** Plain system Git, used ONLY to prepare fixtures and to run the "control" (a non-sterile call). */
export function plainGit(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, env, maxBuffer: 256 * 1024 * 1024 })
}

export function plainGitOk(args: string[], cwd: string) {
  const result = plainGit(args, cwd)
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr || result.stdout}`)
  }
  return result.stdout
}

/** A clean one-commit repository with a tracked file, identity set, branch `main`. */
export async function createBaseRepo(parent: string, name = "repo"): Promise<string> {
  const repo = path.join(parent, name)
  await mkdir(repo, { recursive: true })
  plainGitOk(["init", "--initial-branch", "main"], repo)
  plainGitOk(["config", "user.email", "hunt@example.test"], repo)
  plainGitOk(["config", "user.name", "Hunt"], repo)
  await writeFile(path.join(repo, "tracked.txt"), "one\ntwo\n", "utf8")
  plainGitOk(["add", "tracked.txt"], repo)
  plainGitOk(["commit", "-m", "base"], repo)
  return repo
}

export function setLocalConfig(repo: string, assignments: readonly (readonly [string, string])[]) {
  for (const [key, value] of assignments) plainGitOk(["config", "--local", key, value], repo)
}
