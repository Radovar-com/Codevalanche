import { getEnvironment } from '../../../config/environment.ts'
import { readCodevalancheBackgroundProcess } from "../../../desktop/platform/codevalancheBackgroundProcess.ts"
import path from "node:path"
import fs from "node:fs/promises"
import os from "node:os"

import {
  buildCodevalancheSterileGitEnv,
  ensureCodevalancheSterileGitRuntime,
  assertCodevalancheSterileGitExecutableUnchanged,
  type CodevalancheSterileGitRuntime,
} from "./codevalancheSterileGitRuntime.ts"

const ALLOWED_CALLER_CONFIG_KEYS = new Set(["core.autocrlf", "user.email", "user.name", "user.useconfigonly"])
const CONFIG_READ_ARGS = {
  scalars: ["--includes", "--show-origin", "--null", "--get-regexp", "^(user\\.(name|email)|core\\.(longpaths|excludesfile|attributesfile)|include\\.path|includeif\\..*\\.path)$"],
  longpaths: ["--type=bool", "--get", "core.longpaths"],
  excludesFile: ["--type=path", "--get", "core.excludesFile"],
  attributesFile: ["--type=path", "--get", "core.attributesFile"],
  autocrlf: ["--get", "core.autocrlf"],
  autocrlfBoolean: ["--type=bool", "--get", "core.autocrlf"],
  filterNames: ["--includes", "--name-only", "--null", "--get-regexp", "^filter\\."],
} as const

/** Read-only Git configuration has its own fixed operations and environment. */
function prepareGitConfigInspection(
  cwd: string,
  runtime: CodevalancheSterileGitRuntime,
  repositoryTargetArgs: string[],
  timeoutMs: number,
  mode: "per-query" | "autocrlf" = "per-query",
) {
  const env = buildEffectiveCodevalancheGitInspectionEnv(runtime)
  const budget = Math.min(timeoutMs, 10_000)
  const deadline = mode === "autocrlf" ? Date.now() + budget : null
  const maxBuffer = mode === "autocrlf" ? 4_096 : 1024 * 1024
  const prefix = [...repositoryTargetArgs, "config"]
  return (query: keyof typeof CONFIG_READ_ARGS): Promise<string> =>
    readCodevalancheBackgroundProcess(runtime.gitExecutable.realPath, [...prefix, ...CONFIG_READ_ARGS[query]], {
      cwd, env, encoding: "utf8", maxBuffer,
      timeout: deadline === null ? budget : Math.max(1, deadline - Date.now()),
    }, false)
}

export type CodevalancheEffectiveGitScalars = {
  name: string | null; email: string | null; longpaths: boolean | null; excludesFile: string; attributesFile: string;
}
const scalarMemo = new Map<string, { value: CodevalancheEffectiveGitScalars; files: string[]; identity: string }>()

export class CodevalancheGitIdentityMissingError extends Error {
  readonly code = "git_identity_missing"
  readonly missing: string[]
  constructor(missing: string[]) {
    super(`Configure ${missing.join(" and ")} in Git before committing. No commit was created.`)
    this.name = "CodevalancheGitIdentityMissingError"
    this.missing = missing
  }
}

/** Import inert scalars only. Origin files are statted on reuse, so changes to
 * local/global/included configuration invalidate the bounded process memo. */
export async function readEffectiveCodevalancheGitScalars(
  cwd: string, runtime: CodevalancheSterileGitRuntime, args: string[], timeoutMs: number,
): Promise<CodevalancheEffectiveGitScalars> {
  const target = codevalancheGitRepositoryTargetArgs(args)
  const read = prepareGitConfigInspection(cwd, runtime, target, timeoutMs)
  const userHome = getEnvironment().HOME || getEnvironment().USERPROFILE || os.homedir()
  const xdg = getEnvironment().XDG_CONFIG_HOME || path.join(userHome, ".config")
  const defaultIgnore = path.join(xdg, "git", "ignore")
  const key = JSON.stringify([path.resolve(cwd), target, ...["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"].map((name) => getEnvironment()[name])])
  const previous = scalarMemo.get(key)
  if (previous && await gitScalarFileIdentity(previous.files) === previous.identity) return previous.value
  const files = new Set<string>([
    getEnvironment().GIT_CONFIG_GLOBAL || path.join(userHome, ".gitconfig"), path.join(xdg, "git", "config"), defaultIgnore,
    ...(getEnvironment().GIT_CONFIG_SYSTEM ? [getEnvironment().GIT_CONFIG_SYSTEM!] : process.platform === "win32"
      ? [path.resolve(path.dirname(runtime.gitExecutable.realPath), "../etc/gitconfig"), path.resolve(path.dirname(runtime.gitExecutable.realPath), "../../etc/gitconfig")]
      : ["/etc/gitconfig"]),
  ])
  // A config with no selected key still matters when a new key/include is added.
  let directory = path.resolve(cwd)
  while (true) {
    const marker = path.join(/*turbopackIgnore: true*/ directory, ".git")
    files.add(marker)
    const stats = await fs.lstat(marker).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error })
    if (stats) {
      files.add(marker)
      let gitDirectory = marker
      if (stats.isFile() && stats.size < 4096) {
        const pointer = await fs.readFile(marker, "utf8")
        if (pointer.startsWith("gitdir: ")) gitDirectory = path.resolve(directory, pointer.slice(8).replace(/\r?\n$/, ""))
      }
      files.add(path.join(gitDirectory, "config"))
      files.add(path.join(gitDirectory, "HEAD"))
      files.add(path.join(gitDirectory, "config.worktree"))
      const common = await fs.readFile(path.join(gitDirectory, "commondir"), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error })
      if (common !== null) files.add(path.join(path.resolve(gitDirectory, common.replace(/\r?\n$/, "")), "config"))
      break
    }
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  const values = new Map<string, string>()
  try {
    const parts = (await read("scalars")).split("\0")
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const origin = parts[i]
      const entry = parts[i + 1]
      const separator = entry.indexOf("\n")
      if (separator < 0) continue
      values.set(entry.slice(0, separator).toLowerCase(), entry.slice(separator + 1))
      if (origin.startsWith("file:")) files.add(path.resolve(cwd, origin.slice(5)))
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw new Error("codevalanche_git_effective_config_inspection_failed", { cause: error })
  }
  let longpaths: boolean | null = null
  const rawLongpaths = values.get("core.longpaths")
  if (rawLongpaths !== undefined) {
    if (["true", "yes", "on", "1"].includes(rawLongpaths.toLowerCase())) longpaths = true
    else if (["false", "no", "off", "0"].includes(rawLongpaths.toLowerCase())) longpaths = false
    else longpaths = (await read("longpaths")).trim() === "true"
  }
  const excludesFile = values.has("core.excludesfile")
    ? (await read("excludesFile")).replace(/\r?\n$/, "")
    : defaultIgnore
  const attributesFile = values.has("core.attributesfile")
    ? (await read("attributesFile")).replace(/\r?\n$/, "")
    : path.join(xdg, "git", "attributes")
  const value = { name: values.get("user.name") ?? null, email: values.get("user.email") ?? null, longpaths, excludesFile, attributesFile }
  const dependencies = [...files]
  // Missing or conditionally inactive includes have no origin record to stat.
  // Re-read those configurations rather than cache a stale author/ignore rule.
  if (![...values.keys()].some((name) => name === "include.path" || name.startsWith("includeif."))) {
    scalarMemo.set(key, { value, files: dependencies, identity: await gitScalarFileIdentity(dependencies) })
  } else scalarMemo.delete(key)
  if (scalarMemo.size > 128) scalarMemo.delete(scalarMemo.keys().next().value!)
  return value
}

async function gitScalarFileIdentity(files: string[]): Promise<string> {
  return (await Promise.all(files.map(async (file) => {
    const stats = await fs.stat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error })
    if (!stats) return `${file}:missing`
    return `${file}:${stats.dev}:${stats.ino}:${stats.birthtimeMs}:${stats.isDirectory() ? "directory" : `${stats.size}:${stats.mtimeMs}`}`
  }))).join("\n")
}

export async function requireCodevalancheUserGitIdentity(cwd: string): Promise<void> {
  const runtime = await ensureCodevalancheSterileGitRuntime()
  await assertCodevalancheSterileGitExecutableUnchanged(runtime.gitExecutable)
  const settings = await readEffectiveCodevalancheGitScalars(cwd, runtime, [], 10_000)
  const missing = [!settings.name?.trim() ? "user.name" : null, !settings.email?.trim() ? "user.email" : null].filter((name): name is string => name !== null)
  if (missing.length) throw new CodevalancheGitIdentityMissingError(missing)
}

/** Copy only Git's effective line-ending scalar; never admit ambient config into the sterile command. */
export async function readEffectiveCodevalancheGitAutocrlf(
  cwd: string,
  runtime: CodevalancheSterileGitRuntime,
  args: string[],
  timeoutMs: number,
): Promise<"true" | "false" | "input" | null> {
  const repositoryTargetArgs = codevalancheGitRepositoryTargetArgs(args)
  const read = prepareGitConfigInspection(cwd, runtime, repositoryTargetArgs, timeoutMs, "autocrlf")
  let stdout: string
  try {
    stdout = await read("autocrlf")
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null
    throw new Error("codevalanche_git_autocrlf_inspection_failed", { cause: error })
  }
  let value = stdout.trim().toLowerCase()
  if (value === "") {
    // Git prints no value for a bare boolean, and also for an explicit empty
    // value. Its bool parser distinguishes true from false for those forms.
    try {
      value = (await read("autocrlfBoolean")).trim().toLowerCase()
    } catch (error) {
      throw new Error("codevalanche_git_autocrlf_inspection_failed", { cause: error })
    }
  }
  if (["true", "yes", "on", "1"].includes(value)) return "true"
  if (["false", "no", "off", "0"].includes(value)) return "false"
  if (value === "input") return "input"
  throw new Error("codevalanche_git_autocrlf_invalid")
}

/** Only read configuration names/scalars here; never run helpers. */
function buildEffectiveCodevalancheGitInspectionEnv(runtime: CodevalancheSterileGitRuntime): NodeJS.ProcessEnv {
  const source = getEnvironment()
  const env = buildCodevalancheSterileGitEnv(source, runtime)
  for (const name of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
    const value = source[name]
    if (typeof value === "string" && value.length > 0) env[name] = value
    else delete env[name]
  }
  return env
}

export async function readEffectiveCodevalancheGitFilterNames(
  cwd: string, runtime: CodevalancheSterileGitRuntime,
  repositoryTargetArgs: string[], timeoutMs: number,
): Promise<string[]> {
  try {
    const read = prepareGitConfigInspection(cwd, runtime, repositoryTargetArgs, timeoutMs)
    return [...new Set((await read("filterNames")).split("\0").filter((name) => /^filter\..+\.(?:clean|smudge|process)$/i.test(name)))]
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return []
    throw new Error("codevalanche_git_effective_filter_inspection_failed", { cause: error })
  }
}

export function codevalancheGitRepositoryTargetArgs(args: string[]): string[] {
  const commandIndex = findGitSubcommand(args)?.index ?? 0
  return args.slice(0, commandIndex)
    .filter((value) => value.startsWith("--git-dir=") || value.startsWith("--work-tree="))
}

export function hasCallerAutocrlfOverride(args: string[]): boolean {
  const commandIndex = findGitSubcommand(args)?.index ?? 0
  for (let index = 0; index < commandIndex; index += 1) {
    const value = args[index] || ""
    const assignment = value === "-c" ? args[++index] : value.startsWith("-c") ? value.slice(2) : null
    if (assignment?.split("=", 1)[0]?.trim().toLowerCase() === "core.autocrlf") return true
  }
  return false
}

export function findGitSubcommand(args: string[]): { name: string; index: number } | null {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index] || ""
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(value)) {
      index += 1
      continue
    }
    if (value.startsWith("--git-dir=") || value.startsWith("--work-tree=") || value.startsWith("--namespace=")) {
      continue
    }
    if (value.startsWith("-")) continue
    return { name: value.toLowerCase(), index }
  }
  return null
}

export function parseCodevalancheSterileGitCommand(args: string[]): { name: string; index: number } {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index] || ""
    if (value === "--config-env" || value.startsWith("--config-env=")) {
      throw new Error("codevalanche_git_config_env_blocked")
    }
    if (value === "-c") {
      assertAllowedCallerGitConfigAssignment(args[index + 1] || "")
      index += 1
      continue
    }
    if (value.startsWith("-c") && value.length > 2) {
      assertAllowedCallerGitConfigAssignment(value.slice(2))
      continue
    }
    if (value.startsWith("--git-dir=") || value.startsWith("--work-tree=")) {
      const configuredPath = value.slice(value.indexOf("=") + 1)
      if (!configuredPath || !path.isAbsolute(configuredPath)) {
        throw new Error("codevalanche_git_non_absolute_repository_path_blocked")
      }
      continue
    }
    if (value.startsWith("-")) {
      throw new Error(`codevalanche_git_global_option_blocked:${value.toLowerCase()}`)
    }
    if (!value) {
      throw new Error("codevalanche_git_subcommand_required")
    }
    return { name: value.toLowerCase(), index }
  }
  throw new Error("codevalanche_git_subcommand_required")
}

function assertAllowedCallerGitConfigAssignment(assignment: string) {
  const separatorIndex = assignment.indexOf("=")
  const key = separatorIndex > 0
    ? assignment.slice(0, separatorIndex).trim().toLowerCase()
    : ""
  if (!ALLOWED_CALLER_CONFIG_KEYS.has(key)) {
    throw new Error(`codevalanche_git_config_override_blocked:${key || "invalid"}`)
  }
}
