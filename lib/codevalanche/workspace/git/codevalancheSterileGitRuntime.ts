import { getEnvironment } from '../../../config/environment.ts'
import { constants as fsConstants, rmSync } from "node:fs"
import fs from "node:fs/promises"
import { createExclusiveFile } from "../../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import {
  createCodevalancheTemporaryDirectory,
  writeCodevalancheTemporaryDirectoryOwner,
} from "../../../desktop/codevalancheTemporaryDirectories.ts"

export type CodevalancheSterileGitExecutableIdentity = {
  realPath: string
  device: string
  inode: string
  size: string
  birthtimeMs: string
  mtimeMs: string
}

export type CodevalancheSterileGitRuntime = {
  root: string
  hooksRoot: string
  templateRoot: string
  homeRoot: string
  globalConfigPath: string
  attributesPath: string
  disabledProgramPath: string
  gitExecutable: CodevalancheSterileGitExecutableIdentity
}

let runtimeReady: Promise<CodevalancheSterileGitRuntime> | null = null

export async function ensureCodevalancheSterileGitRuntime(): Promise<CodevalancheSterileGitRuntime> {
  runtimeReady ??= (async () => {
    const gitExecutable = await resolveCodevalancheSterileGitExecutable(getEnvironment())
    // Same name as before -- `codevalanche-sterile-git-<pid>-XXXXXX` -- but
    // now carrying an owner receipt, so a runtime left behind by a crash is
    // reclaimed on the next boot instead of waiting out the age window.
    const root = await createCodevalancheTemporaryDirectory({ family: `sterile-git-${process.pid}` })
    const runtime: CodevalancheSterileGitRuntime = {
      root,
      hooksRoot: path.join(root, "hooks"),
      templateRoot: path.join(root, "template"),
      homeRoot: path.join(root, "home"),
      globalConfigPath: path.join(root, "global.gitconfig"),
      attributesPath: path.join(root, "global.gitattributes"),
      disabledProgramPath: path.join(root, "disabled-program"),
      gitExecutable,
    }
    await materializeCodevalancheSterileGitRuntime(runtime)
    await assertCodevalancheSterileRuntimeHasNoLinks(runtime)
    removeCodevalancheSterileGitRuntimeAtExit(runtime)
    return runtime
  })()
  const runtime = await runtimeReady
  // The runtime lives in the user's temp directory for the whole life of the
  // process, and temp directories get swept: by the OS, by a cleaner, by a test
  // harness on the developer's machine. Measured on 0.2.6475, 2026-09-04: the
  // three empty directories were removed under the running sidecar, every git
  // call after that died on `lstat .../hooks`, and every run in the app failed
  // for the rest of the process -- including runs whose model had already
  // answered. The pieces are cheap to put back, and the link assertion every
  // caller runs afterwards still refuses anything that is not ours.
  await materializeCodevalancheSterileGitRuntime(runtime)
  return runtime
}

async function materializeCodevalancheSterileGitRuntime(runtime: CodevalancheSterileGitRuntime): Promise<void> {
  await fs.mkdir(/*turbopackIgnore: true*/ runtime.root, { recursive: true })
  await Promise.all([
    mkdirIfAbsent(runtime.hooksRoot),
    mkdirIfAbsent(runtime.templateRoot),
    mkdirIfAbsent(runtime.homeRoot),
  ])
  await Promise.all([
    writeEmptyFileIfAbsent(runtime.globalConfigPath),
    writeEmptyFileIfAbsent(runtime.attributesPath),
    writeEmptyFileIfAbsent(runtime.disabledProgramPath, 0o600),
    // Re-materialization also restores the owner receipt: a runtime that was
    // swept out from under us must not come back unowned.
    writeCodevalancheTemporaryDirectoryOwner(runtime.root, "sterile-git"),
  ])
}

async function mkdirIfAbsent(directory: string): Promise<void> {
  try {
    await fs.mkdir(/*turbopackIgnore: true*/ directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error
  }
}

async function writeEmptyFileIfAbsent(filePath: string, mode?: number): Promise<void> {
  try {
    await createExclusiveFile(/*turbopackIgnore: true*/ filePath, "", { mode })
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error
  }
}

/**
 * Nothing removed the runtime when the process ended: 1,739 of them were
 * counted in one user's temp directory on 2026-09-04, one per sidecar and one
 * per test process. Best effort and synchronous, because `exit` allows nothing
 * else; a failure here costs a stray empty directory, not a run.
 */
function removeCodevalancheSterileGitRuntimeAtExit(runtime: CodevalancheSterileGitRuntime): void {
  process.once("exit", () => {
    try {
      rmSync(/*turbopackIgnore: true*/ runtime.root, { recursive: true, force: true, maxRetries: 0 })
    } catch {
      // The directory outlives us; it is empty and named after a dead pid.
    }
  })
}

export function buildCodevalancheSterileGitEnv(
  source: NodeJS.ProcessEnv,
  runtime: CodevalancheSterileGitRuntime,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: source.NODE_ENV || "production" }
  for (const name of [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    const value = source[name]
    if (typeof value === "string" && value.length > 0) env[name] = value
  }
  return {
    ...env,
    HOME: runtime.homeRoot,
    USERPROFILE: runtime.homeRoot,
    XDG_CONFIG_HOME: path.join(runtime.homeRoot, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: runtime.globalConfigPath,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    LC_ALL: "C",
    LANG: "C",
    NO_COLOR: "1",
  }
}

export async function assertCodevalancheSterileRuntimeHasNoLinks(
  runtime: CodevalancheSterileGitRuntime,
): Promise<void> {
  const entries = [
    runtime.root,
    runtime.hooksRoot,
    runtime.templateRoot,
    runtime.homeRoot,
    runtime.globalConfigPath,
    runtime.attributesPath,
    runtime.disabledProgramPath,
  ]
  const realRuntimeRoot = await fs.realpath(/*turbopackIgnore: true*/ runtime.root)
  for (const entry of entries) {
    const stats = await fs.lstat(/*turbopackIgnore: true*/ entry)
    if (stats.isSymbolicLink() || (stats.isFile() && stats.nlink !== 1)) {
      throw new Error(`codevalanche_sterile_git_runtime_link_blocked:${entry}`)
    }
    const relative = path.relative(realRuntimeRoot, await fs.realpath(/*turbopackIgnore: true*/ entry))
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`codevalanche_sterile_git_runtime_escape_blocked:${entry}`)
    }
  }
  const [hooksEntries, templateEntries, globalConfig, attributes, disabledProgram] = await Promise.all([
    fs.readdir(/*turbopackIgnore: true*/ runtime.hooksRoot),
    fs.readdir(/*turbopackIgnore: true*/ runtime.templateRoot),
    fs.readFile(/*turbopackIgnore: true*/ runtime.globalConfigPath, "utf8"),
    fs.readFile(/*turbopackIgnore: true*/ runtime.attributesPath, "utf8"),
    fs.readFile(/*turbopackIgnore: true*/ runtime.disabledProgramPath, "utf8"),
  ])
  if (
    hooksEntries.length > 0
    || templateEntries.length > 0
    || globalConfig !== ""
    || attributes !== ""
    || disabledProgram !== ""
  ) throw new Error("codevalanche_sterile_git_runtime_tampered")
}

export async function assertCodevalancheSterileGitExecutableUnchanged(
  expected: CodevalancheSterileGitExecutableIdentity,
): Promise<void> {
  return assertCodevalancheSterileExecutableIdentityUnchanged(
    expected,
    "codevalanche_git_trusted_executable_changed",
  )
}

export async function resolveCodevalancheSterileGithubCliExecutable(): Promise<CodevalancheSterileGitExecutableIdentity> {
  return resolveCodevalancheSterileExecutable("gh", getEnvironment(), "codevalanche_gh_trusted_executable_not_found")
}

export async function resolveCodevalancheSterileSshExecutable(): Promise<CodevalancheSterileGitExecutableIdentity> {
  return resolveCodevalancheSterileExecutable("ssh", getEnvironment(), "codevalanche_ssh_trusted_executable_not_found")
}

export async function assertCodevalancheSterileExecutableIdentityUnchanged(
  expected: CodevalancheSterileGitExecutableIdentity,
  errorCode: string,
): Promise<void> {
  const realPath = await fs.realpath(/*turbopackIgnore: true*/ expected.realPath)
  const stats = await fs.stat(/*turbopackIgnore: true*/ realPath)
  const current = captureCodevalancheSterileGitExecutableIdentity(realPath, stats)
  if (
    !stats.isFile()
    || normalizeComparableFilePath(current.realPath) !== normalizeComparableFilePath(expected.realPath)
    || current.device !== expected.device
    || current.inode !== expected.inode
    || current.size !== expected.size
    || current.birthtimeMs !== expected.birthtimeMs
    || current.mtimeMs !== expected.mtimeMs
  ) throw new Error(errorCode)
}

async function resolveCodevalancheSterileGitExecutable(
  source: NodeJS.ProcessEnv,
): Promise<CodevalancheSterileGitExecutableIdentity> {
  return resolveCodevalancheSterileExecutable("git", source, "codevalanche_git_trusted_executable_not_found")
}

async function resolveCodevalancheSterileExecutable(
  executable: "git" | "gh" | "ssh",
  source: NodeJS.ProcessEnv,
  notFoundCode: string,
): Promise<CodevalancheSterileGitExecutableIdentity> {
  const pathValue = Object.entries(source)
    .find(([name, value]) => name.toUpperCase() === "PATH" && typeof value === "string" && value.length > 0)?.[1]
  if (!pathValue) throw new Error(notFoundCode)
  const executableName = process.platform === "win32" ? `${executable}.exe` : executable
  const directories = pathValue
    .split(path.delimiter)
    .map((value) => value.trim().replace(/^"|"$/g, ""))
    .filter((value) => value.length > 0 && path.isAbsolute(value))
  for (const directory of directories) {
    const candidate = path.join(/*turbopackIgnore: true*/ directory, executableName)
    try {
      const realPath = await fs.realpath(/*turbopackIgnore: true*/ candidate)
      const stats = await fs.stat(/*turbopackIgnore: true*/ realPath)
      if (!stats.isFile()) continue
      if (process.platform !== "win32") await fs.access(/*turbopackIgnore: true*/ realPath, fsConstants.X_OK)
      return captureCodevalancheSterileGitExecutableIdentity(realPath, stats)
    } catch {
      // Never consult the untrusted command cwd while resolving Git.
    }
  }
  throw new Error(notFoundCode)
}

function captureCodevalancheSterileGitExecutableIdentity(
  realPath: string,
  stats: Awaited<ReturnType<typeof fs.stat>>,
): CodevalancheSterileGitExecutableIdentity {
  return {
    realPath: path.resolve(realPath),
    device: String(stats.dev),
    inode: String(stats.ino),
    size: String(stats.size),
    birthtimeMs: String(stats.birthtimeMs),
    mtimeMs: String(stats.mtimeMs),
  }
}

function normalizeComparableFilePath(value: string): string {
  const normalized = path.resolve(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
