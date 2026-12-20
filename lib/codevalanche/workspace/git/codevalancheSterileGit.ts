import {
  isMaterializingGitCommand,
  assertCodevalancheSterileGitInvocationAllowed,
  assertCodevalancheGitNamedArgument,
} from "./codevalancheSterileGitInvocations.ts"
export { assertCodevalancheGitNamedArgument } from "./codevalancheSterileGitInvocations.ts"
import { spawn } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import {
  assertCodevalancheSterileGitExecutableUnchanged,
  assertCodevalancheSterileExecutableIdentityUnchanged,
  assertCodevalancheSterileRuntimeHasNoLinks,
  buildCodevalancheSterileGitEnv,
  ensureCodevalancheSterileGitRuntime,
  resolveCodevalancheSterileSshExecutable,
  type CodevalancheSterileGitRuntime,
} from "./codevalancheSterileGitRuntime.ts"
import {
  codevalancheGitRepositoryTargetArgs,
  findGitSubcommand,
  hasCallerAutocrlfOverride,
  readEffectiveCodevalancheGitAutocrlf,
  readEffectiveCodevalancheGitFilterNames,
  readEffectiveCodevalancheGitScalars,
  type CodevalancheEffectiveGitScalars,
} from "./codevalancheSterileGitConfig.ts"
import { stopCodevalancheWorkspaceProcessTree } from "../workspaceProcessTree.ts"
import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER,
  buildCodevalancheSterileGitArgs,
  runCodevalancheGithubBoundRemoteHelper,
  codevalancheGitNullDevice,
  isGitTransportCommand,
  normalizePositiveInteger,
  type CodevalancheSterileGitResult,
  type CodevalancheSterileGitOptions,
  type CodevalancheGithubCredentialAuthority,
  type CodevalancheGithubCredentialAuthorityRecord,
  type CodevalancheGithubObjectDirectory,
  type CodevalancheGithubRepositoryConfigSnapshot,
} from "./codevalancheGithubBoundRemoteHelper.ts"
import {
  prepareCodevalancheCheckpointGitOperation,
  type CodevalancheCheckpointGitOperation,
} from "./codevalancheSterileGitCheckpoint.ts"
import {
  assertCodevalancheGithubCredentialAuthoritySealedMaterialUnchanged,
  assertCodevalancheGithubRepositoryConfigUnchanged,
  captureVerifiedContainedFileIdentity,
  captureVerifiedContainedDirectoryIdentity,
  assertCodevalancheGithubObjectDirectoryUnchanged,
  normalizeComparablePath,
} from "./codevalancheGithubCredentialIntegrity.ts"
import {
  createCodevalancheGithubCredentialAuthority,
  resolveCodevalancheGithubCredentialRepositoryPath,
  assertCodevalancheGithubNameWithOwner,
  assertCodevalancheGithubCredentialAuthorityInvocation,
  requireCodevalancheGithubCredentialAuthority,
  quoteCredentialHelperExecutable,
} from "./codevalancheGithubCredentialAuthority.ts"
import {
  CodevalancheSterileGitError,
  CodevalancheGitExternalFilterBlockedError,
  describeUnsupportedGitFilters,
  CodevalancheGitVersionUnsupportedError,
} from "./codevalancheSterileGitErrors.ts"
export {
  CodevalancheSterileGitError,
  CodevalancheGitExternalFilterBlockedError,
  CodevalancheGitVersionUnsupportedError,
} from "./codevalancheSterileGitErrors.ts"
export {
  createCodevalancheGithubCloneCredentialAuthority,
  assertCodevalancheGithubCredentialAuthorityInvocation,
  describeCodevalancheGithubCredentialAuthority,
  disposeCodevalancheGithubCredentialAuthority,
} from "./codevalancheGithubCredentialAuthority.ts"
export type { CodevalancheCheckpointGitOperation } from "./codevalancheSterileGitCheckpoint.ts"
export type {
  CodevalancheSterileGitResult,
  CodevalancheSterileGitOptions,
  CodevalancheGithubCredentialAuthority,
} from "./codevalancheGithubBoundRemoteHelper.ts" // Lot G — G2 (REL-12)
const FILTER_CONFIG_RE = /^filter\..+\.(?:clean|smudge|process)$/i
const supportedGitVersions = new Map<string, Promise<void>>()
const TRACKED_PATCH_FINGERPRINT = Symbol("tracked-patch-fingerprint")
/** The answer of a sterile git call its caller abandoned (`signal`). */
export const CODEVALANCHE_STERILE_GIT_ABORTED: Readonly<CodevalancheSterileGitResult> = Object.freeze({ exitCode: 130, stdout: "", stderr: "git_aborted" })

export async function createCodevalancheGithubPushCredentialAuthority(input: {
  readonly nameWithOwner: string
  readonly repositoryPath: string
}): Promise<CodevalancheGithubCredentialAuthority> {
  const repositoryPath = await resolveCodevalancheGithubCredentialRepositoryPath(input.repositoryPath)
  assertCodevalancheGithubNameWithOwner(input.nameWithOwner)
  const repositoryState = await captureValidatedCodevalancheGithubRepositoryConfigs({
    nameWithOwner: input.nameWithOwner,
    repositoryPath,
  })
  return createCodevalancheGithubCredentialAuthority({
    purpose: "push",
    nameWithOwner: input.nameWithOwner,
    repositoryPath,
    repositoryConfigs: repositoryState.configs,
    objectDirectory: repositoryState.objectDirectory,
  })
}

async function captureValidatedCodevalancheGithubRepositoryConfigs(input: {
  nameWithOwner: string
  repositoryPath: string
}): Promise<{
  readonly configs: readonly CodevalancheGithubRepositoryConfigSnapshot[]
  readonly objectDirectory: CodevalancheGithubObjectDirectory
}> {
  const gitCommonDir = await runCodevalancheSterileGit(["rev-parse", "--git-common-dir"], {
    cwd: input.repositoryPath,
    timeoutMs: 10_000,
  })
  if (gitCommonDir.exitCode !== 0 || !gitCommonDir.stdout.trim()) {
    throw new Error("codevalanche_github_credential_origin_inspection_failed")
  }
  const commonRootCandidate = path.resolve(input.repositoryPath, gitCommonDir.stdout.trim())
  const commonRoot = await fs.realpath(/*turbopackIgnore: true*/ commonRootCandidate)
  if (!(await fs.stat(/*turbopackIgnore: true*/ commonRoot)).isDirectory()) {
    throw new Error("codevalanche_github_credential_origin_inspection_failed")
  }
  const configPath = path.join(commonRoot, "config")
  const commonConfig = await captureCodevalancheGithubRepositoryConfigSnapshot(commonRoot, configPath, true)
  const worktreeConfigEnabledResult = await runCodevalancheSterileGit(
    ["config", "--local", "--no-includes", "--get", "extensions.worktreeConfig"],
    { cwd: input.repositoryPath, timeoutMs: 10_000 },
  )
  const worktreeConfigValue = worktreeConfigEnabledResult.stdout.trim().toLowerCase()
  const worktreeConfigEnabled = worktreeConfigEnabledResult.exitCode === 0
    && worktreeConfigValue === "true"
  if (
    worktreeConfigEnabledResult.exitCode !== 1
    && !(worktreeConfigEnabledResult.exitCode === 0 && worktreeConfigValue === "false")
    && !worktreeConfigEnabled
  ) throw new Error("codevalanche_github_credential_local_config_invalid")

  const snapshots: CodevalancheGithubRepositoryConfigSnapshot[] = [commonConfig]
  if (worktreeConfigEnabled) {
    const gitDirResult = await runCodevalancheSterileGit(["rev-parse", "--absolute-git-dir"], {
      cwd: input.repositoryPath,
      timeoutMs: 10_000,
    })
    if (gitDirResult.exitCode !== 0 || !gitDirResult.stdout.trim()) {
      throw new Error("codevalanche_github_credential_origin_inspection_failed")
    }
    const gitDir = await fs.realpath(/*turbopackIgnore: true*/ path.resolve(input.repositoryPath, gitDirResult.stdout.trim()))
    snapshots.push(await captureCodevalancheGithubRepositoryConfigSnapshot(
      gitDir,
      path.join(gitDir, "config.worktree"),
      false,
    ))
  }
  await assertCodevalancheGithubRepositoryConfigPolicy({
    nameWithOwner: input.nameWithOwner,
    repositoryPath: input.repositoryPath,
    worktreeConfigEnabled,
  })
  for (const snapshot of snapshots) await assertCodevalancheGithubRepositoryConfigUnchanged(snapshot)
  const objectDirectory = await captureVerifiedContainedDirectoryIdentity(
    commonRoot,
    path.join(commonRoot, "objects"),
  )
  return { configs: snapshots, objectDirectory }
}

async function captureCodevalancheGithubRepositoryConfigSnapshot(
  root: string,
  configPath: string,
  required: boolean,
): Promise<CodevalancheGithubRepositoryConfigSnapshot> {
  try {
    const identity = await captureVerifiedContainedFileIdentity(root, configPath)
    return { path: configPath, root, exists: true, identity, content: await fs.readFile(/*turbopackIgnore: true*/ configPath) }
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: configPath, root, exists: false }
    }
    throw error
  }
}

async function assertCodevalancheGithubRepositoryConfigPolicy(input: {
  nameWithOwner: string
  repositoryPath: string
  worktreeConfigEnabled: boolean
}) {
  const expectedUrl = `https://github.com/${input.nameWithOwner}.git`
  const origin = await runCodevalancheSterileGit(
    ["config", "--local", "--no-includes", "--get", "remote.origin.url"],
    { cwd: input.repositoryPath, timeoutMs: 10_000 },
  )
  if (origin.exitCode !== 0 || origin.stdout.trim() !== expectedUrl) {
    throw new Error("codevalanche_github_credential_origin_blocked")
  }
  const pushUrl = await runCodevalancheSterileGit(
    ["config", "--local", "--no-includes", "--get-all", "remote.origin.pushurl"],
    { cwd: input.repositoryPath, timeoutMs: 10_000 },
  )
  if (pushUrl.exitCode === 0 || pushUrl.stdout.trim()) {
    throw new Error("codevalanche_github_credential_origin_pushurl_blocked")
  }
  if (pushUrl.exitCode !== 1) {
    throw new Error("codevalanche_github_credential_origin_inspection_failed")
  }
  const listed = await runCodevalancheSterileGit(
    ["config", "--local", "--no-includes", "--null", "--list"],
    { cwd: input.repositoryPath, timeoutMs: 10_000 },
  )
  if (listed.exitCode !== 0) throw new Error("codevalanche_github_credential_origin_inspection_failed")
  const entries = listed.stdout.split("\0").filter(Boolean).map(parseCodevalancheGitConfigEntry)
  assertCodevalancheGithubConfigEntriesAllowed(entries, expectedUrl, true)
  if (input.worktreeConfigEnabled) {
    const worktree = await runCodevalancheSterileGit(
      ["config", "--worktree", "--no-includes", "--null", "--list"],
      { cwd: input.repositoryPath, timeoutMs: 10_000 },
    )
    if (worktree.exitCode !== 0) throw new Error("codevalanche_github_credential_origin_inspection_failed")
    assertCodevalancheGithubConfigEntriesAllowed(
      worktree.stdout.split("\0").filter(Boolean).map(parseCodevalancheGitConfigEntry),
      expectedUrl,
      false,
    )
  }
}

function assertCodevalancheGithubConfigEntriesAllowed(
  entries: readonly (readonly [string, string])[],
  expectedUrl: string,
  requireOrigin: boolean,
) {
  const originEntries = entries.filter(([key]) => key.startsWith("remote.origin."))
  const allowedOriginEntries = new Map([
    ["remote.origin.url", expectedUrl],
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
  ])
  for (const [key, value] of originEntries) {
    if (!requireOrigin) throw new Error(`codevalanche_github_credential_local_config_blocked:${key}`)
    if (allowedOriginEntries.get(key) !== value) {
      throw new Error(`codevalanche_github_credential_local_config_blocked:${key}`)
    }
  }
  if (requireOrigin && originEntries.filter(([key]) => key === "remote.origin.url").length !== 1) {
    throw new Error("codevalanche_github_credential_origin_blocked")
  }
  for (const [key] of entries) {
    if (
      key.startsWith("credential.")
      || key.startsWith("url.")
      || key.startsWith("http.")
      || key === "core.askpass"
      || key === "include.path"
      || key.startsWith("includeif.")
    ) throw new Error(`codevalanche_github_credential_local_config_blocked:${key}`)
  }
}

function parseCodevalancheGitConfigEntry(entry: string): readonly [string, string] {
  const separator = entry.indexOf("\n")
  if (separator < 1) throw new Error("codevalanche_github_credential_local_config_invalid")
  const key = entry.slice(0, separator).replace(/\r$/, "").toLowerCase()
  const value = entry.slice(separator + 1).replace(/^\r/, "")
  return [key, value]
}

export async function readCodevalancheGithubRemoteBranchOid(input: {
  readonly repositoryPath: string
  readonly branch: string
  readonly credentialAuthority: CodevalancheGithubCredentialAuthority
}): Promise<string | null> {
  assertCodevalancheGitNamedArgument(input.branch, "branch")
  const ref = `refs/heads/${input.branch}`
  const result = await runCodevalancheSterileGit(
    [
      "ls-remote",
      "--exit-code",
      "--heads",
      `https://github.com/${requireCodevalancheGithubCredentialAuthority(input.credentialAuthority).nameWithOwner}.git`,
      ref,
    ],
    {
      cwd: input.repositoryPath,
      timeoutMs: 30_000,
      githubCredentialAuthority: input.credentialAuthority,
    },
  )
  if (result.exitCode === 2 && !result.stdout.trim()) return null
  if (result.exitCode !== 0) throw new CodevalancheSterileGitError(result)
  const lines = result.stdout.trim().split(/\r?\n/)
  const match = lines.length === 1
    ? lines[0]?.match(/^([a-f0-9]{40})\t(refs\/heads\/[A-Za-z0-9._/-]+)$/)
    : null
  if (!match || match[2] !== ref) {
    throw new Error("codevalanche_github_remote_branch_payload_invalid")
  }
  return match[1] ?? null
}

export type CodevalancheCheckpointSterileGitOptions = Omit<CodevalancheSterileGitOptions, "stdin"> & {
  controlRoot: string
  gitDir: string
  workTree: string
  indexFile: string
}

/**
 * Runs Git without ambient config, hooks, pagers, external diff/textconv
 * helpers, fsmonitor commands, or inherited Git control variables.
 *
 * Commands that can materialize files are additionally refused when the
 * repository has an effective clean/smudge/process filter configured. Git has
 * no universal "disable every filter" switch, so failing closed is the only
 * honest generic boundary for repositories Codevalanche does not own.
 */
export async function runCodevalancheSterileGit(
  args: string[],
  options: CodevalancheSterileGitOptions,
  captureCapability?: typeof TRACKED_PATCH_FINGERPRINT,
): Promise<CodevalancheSterileGitResult> {
  if (options.signal?.aborted) return { ...CODEVALANCHE_STERILE_GIT_ABORTED }
  const runtime = await ensureCodevalancheSterileGitRuntime()
  if (options.githubCredentialAuthority) {
    assertCodevalancheGithubCredentialAuthorityInvocation(
      options.githubCredentialAuthority,
      args,
      options.cwd,
    )
  }
  assertCodevalancheSterileGitInvocationAllowed(args, Boolean(options.githubCredentialAuthority))
  await requireSupportedCodevalancheGitVersion(runtime)

  if (isMaterializingGitCommand(args)) {
    const filterInspection = await inspectCodevalancheGitExternalFiltersAtTarget(options.cwd, {
      timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 10_000),
      windowsHide: options.windowsHide,
    }, codevalancheGitRepositoryTargetArgs(args), gitFilterAttributeTarget(args), writesGitFilteredContent(args))
    if (!filterInspection.ok) {
      return {
        exitCode: 126,
        stdout: "",
        stderr: filterInspection.error,
      }
    }
    if (filterInspection.names.length > 0) {
      return {
        exitCode: 126,
        stdout: "",
        stderr: `codevalanche_git_external_filter_blocked:${filterInspection.names.join(",")}\n${describeUnsupportedGitFilters(filterInspection.names)}`,
      }
    }
  }

  return runPreparedCodevalancheSterileGit(args, options, undefined, captureCapability === TRACKED_PATCH_FINGERPRINT)
}

/** The status token needs the bytes' fingerprint, not a retained binary patch.
 * This sealed shape hashes stdout in flight; normal consumers keep their cap. */
export async function readCodevalancheGitTrackedPatchFingerprint(cwd: string, cached: boolean): Promise<string> {
  const result = await runCodevalancheSterileGit(
    ["diff", ...(cached ? ["--cached"] : []), "--find-renames", "--binary"],
    { cwd, maxBuffer: 1024 * 1024 }, TRACKED_PATCH_FINGERPRINT,
  )
  if (result.exitCode !== 0) {
    if (result.stderr.startsWith("codevalanche_git_external_filter_blocked:")) throw new CodevalancheGitExternalFilterBlockedError(result)
    throw new CodevalancheSterileGitError(result)
  }
  return `sha256:${result.stdout}`
}

/** Worktree compensation only: compare-and-delete the newly owned branch.
 * The raw runner still rejects update-ref; no other namespace or argv shape
 * is admitted through this sealed mechanical operation. */
export async function deleteCodevalancheOwnedWorktreeBranch(input: {
  cwd: string; branch: string; expectedCommit: string;
}): Promise<CodevalancheSterileGitResult> {
  assertCodevalancheGitNamedArgument(input.branch, "branch")
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.expectedCommit)) throw new Error("codevalanche_git_worktree_compensation_commit_invalid")
  const reference = `refs/heads/${input.branch}`
  const symbolic = await runPreparedCodevalancheSterileGit(["symbolic-ref", "-q", reference], { cwd: input.cwd })
  if (symbolic.exitCode !== 1) return { exitCode: symbolic.exitCode || 1, stdout: "", stderr: symbolic.stderr || "The owned branch became a symbolic reference; it was preserved." }
  return runPreparedCodevalancheSterileGit(["update-ref", "--no-deref", "-d", reference, input.expectedCommit], { cwd: input.cwd })
}

export async function execCodevalancheSterileGit(
  args: string[],
  options: CodevalancheSterileGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  const result = await runCodevalancheSterileGit(args, options)
  if (result.exitCode !== 0) {
    if (result.stderr.startsWith("codevalanche_git_external_filter_blocked:")) throw new CodevalancheGitExternalFilterBlockedError(result)
    throw new CodevalancheSterileGitError(result)
  }
  return { stdout: result.stdout, stderr: result.stderr }
}

/**
 * Checkpoint-only Git lane. The operation union is deliberately sealed so a
 * caller cannot smuggle arbitrary subcommands or Git control environment into
 * the generic sterile runner.
 */
export async function runCodevalancheCheckpointSterileGit(
  operation: CodevalancheCheckpointGitOperation,
  options: CodevalancheCheckpointSterileGitOptions,
): Promise<CodevalancheSterileGitResult> {
  assertCodevalancheCheckpointControlPaths(options)
  const prepared = prepareCodevalancheCheckpointGitOperation(operation)
  return runPreparedCodevalancheSterileGit(
    ["-c", "core.longpaths=true", ...prepared.args],
    { ...options, stdin: prepared.stdin },
    {
      GIT_DIR: options.gitDir,
      GIT_WORK_TREE: options.workTree,
      GIT_INDEX_FILE: options.indexFile,
    },
  )
}

export async function inspectCodevalancheGitExternalFilters(
  cwd: string,
  input: Pick<CodevalancheSterileGitOptions, "timeoutMs" | "windowsHide"> = {},
): Promise<{ ok: true; names: string[] } | { ok: false; error: string }> {
  return inspectCodevalancheGitExternalFiltersAtTarget(cwd, input, [])
}

async function requireSupportedCodevalancheGitVersion(runtime: CodevalancheSterileGitRuntime): Promise<void> {
  const key = runtime.gitExecutable.realPath
  let pending = supportedGitVersions.get(key)
  if (!pending) {
    pending = (async () => {
      const version = await runPreparedCodevalancheSterileGit(["--version"], { cwd: runtime.homeRoot, timeoutMs: 10_000, maxBuffer: 4096 })
      if (version.exitCode !== 0) throw new CodevalancheSterileGitError(version)
      const parsed = /git version (\d+)\.(\d+)(?:\.(\d+))?/i.exec(version.stdout)
      if (!parsed || Number(parsed[1]) < 2 || (Number(parsed[1]) === 2 && Number(parsed[2]) < 25)) {
        throw new CodevalancheGitVersionUnsupportedError(parsed ? `${parsed[1]}.${parsed[2]}.${parsed[3] ?? "0"}` : "unknown")
      }
    })()
    supportedGitVersions.set(key, pending)
  }
  try { await pending }
  catch (error) {
    if (!(error instanceof CodevalancheGitVersionUnsupportedError)) supportedGitVersions.delete(key)
    throw error
  }
}

async function inspectCodevalancheGitExternalFiltersAtTarget(
  cwd: string,
  input: Pick<CodevalancheSterileGitOptions, "timeoutMs" | "windowsHide">,
  repositoryTargetArgs: string[],
  attributeTarget: string | null = null,
  inspectAmbientFilters = true,
): Promise<{ ok: true; names: string[] } | { ok: false; error: string }> {
  await ensureCodevalancheSterileGitRuntime()
  const result = await runPreparedCodevalancheSterileGit(
    [
      ...repositoryTargetArgs,
      "config",
      "--includes",
      "--name-only",
      "--null",
      "--get-regexp",
      "^filter\\.",
    ],
    {
      cwd,
      timeoutMs: input.timeoutMs ?? 10_000,
      windowsHide: input.windowsHide,
      maxBuffer: 1024 * 1024,
    },
  )
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    return {
      ok: false,
      error: `codevalanche_git_filter_config_inspection_failed:${result.stderr || result.stdout || result.exitCode}`,
    }
  }
  const names = [...new Set(result.stdout
    .split("\0")
    .map((value) => value.trim())
    .filter((value) => FILTER_CONFIG_RE.test(value)))]
    .sort()
  if (names.length > 0) return { ok: true, names }
  if (!inspectAmbientFilters) return { ok: true, names: [] }
  try {
    const runtime = await ensureCodevalancheSterileGitRuntime()
    await assertCodevalancheSterileGitExecutableUnchanged(runtime.gitExecutable)
    const effective = await readEffectiveCodevalancheGitFilterNames(cwd, runtime, repositoryTargetArgs, input.timeoutMs ?? 10_000)
    if (effective.length === 0) return { ok: true, names: [] }
    const active = await inspectAppliedGitFilterAttributes(cwd, repositoryTargetArgs, attributeTarget, runtime, input)
    return { ok: true, names: effective.filter((name) => active.has(name.match(/^filter\.(.+)\.(?:clean|smudge|process)$/i)?.[1] ?? "")).map((name) => `${name}(user-level)`).sort() }
  } catch (error) {
    return { ok: false, error: `codevalanche_git_filter_config_inspection_failed:${error instanceof Error ? error.message : "unavailable"}` }
  }
}

function gitFilterAttributeTarget(args: string[]): string | null {
  const command = findGitSubcommand(args)
  if (command?.name === "switch") {
    const rest = args.slice(command.index + 1)
    if (["-c", "-C", "--create", "--orphan"].includes(rest[0] ?? "")) return rest[2] ?? "HEAD"
    return rest.at(-1) ?? null
  }
  if (command?.name === "worktree" && args[command.index + 1] === "add") return args.at(-1) ?? "HEAD"
  return null
}

function writesGitFilteredContent(args: string[]): boolean {
  const parsed = findGitSubcommand(args)
  const command = parsed?.name
  if (!command || ["status", "diff", "fetch", "push"].includes(command)) return false
  if (command === "apply" && args.includes("--cached") && args.includes("--reverse")) return false
  if (command === "switch" && parsed) {
    const rest = args.slice(parsed.index + 1)
    if (["-c", "--create"].includes(rest[0] ?? "") && rest.length === 2) return false
  }
  return true
}

/** Git resolves nested attributes, macros and unsetting. Target trees use an
 * ephemeral index in our sterile runtime, never the repository's real index. */
async function inspectAppliedGitFilterAttributes(
  cwd: string, repositoryTargetArgs: string[], attributeTarget: string | null,
  runtime: CodevalancheSterileGitRuntime,
  input: Pick<CodevalancheSterileGitOptions, "timeoutMs" | "windowsHide">,
): Promise<Set<string>> {
  const options = { cwd, timeoutMs: input.timeoutMs ?? 10_000, windowsHide: input.windowsHide, maxBuffer: DEFAULT_MAX_BUFFER }
  const index = attributeTarget ? path.join(runtime.root, `filter-attributes-${randomUUID()}.index`) : null
  const control = index ? { GIT_INDEX_FILE: index } : undefined
  const requireOk = (result: CodevalancheSterileGitResult) => {
    if (result.exitCode !== 0) throw new CodevalancheSterileGitError(result)
    return result.stdout
  }
  try {
    // Attribute files are data. Use Git's effective path only for this fixed
    // read; ordinary reads retain the sterile attributes configuration.
    const scalars = await readEffectiveCodevalancheGitScalars(cwd, runtime, repositoryTargetArgs, options.timeoutMs)
    const paths = requireOk(await runPreparedCodevalancheSterileGit(attributeTarget
      ? [...repositoryTargetArgs, "ls-tree", "-r", "--name-only", "-z", "--end-of-options", attributeTarget]
      : [...repositoryTargetArgs, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], options))
    if (!paths) return new Set()
    if (index) requireOk(await runPreparedCodevalancheSterileGit([...repositoryTargetArgs, "read-tree", "--end-of-options", attributeTarget!], options, control))
    const attributes = requireOk(await runPreparedCodevalancheSterileGit(
      [...repositoryTargetArgs, "-c", `core.attributesFile=${scalars.attributesFile}`, "check-attr", ...(index ? ["--cached"] : []), "-z", "--stdin", "filter"],
      { ...options, stdin: Buffer.from(paths, "utf8") }, control,
    )).split("\0")
    const active = new Set<string>()
    for (let i = 0; i + 2 < attributes.length; i += 3) {
      const value = attributes[i + 2]
      if (value && !["unspecified", "unset", "set"].includes(value)) active.add(value)
    }
    return active
  } finally {
    if (index) await Promise.all([index, `${index}.lock`].map((file) => fs.unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })))
  }
}

async function runPreparedCodevalancheSterileGit(
  args: string[],
  options: CodevalancheSterileGitOptions,
  controlEnvironment?: Readonly<Partial<Record<"GIT_DIR" | "GIT_WORK_TREE" | "GIT_INDEX_FILE", string>>>,
  fingerprintStdout = false,
): Promise<CodevalancheSterileGitResult> {
  const runtime = await ensureCodevalancheSterileGitRuntime()
  await assertCodevalancheSterileRuntimeHasNoLinks(runtime)
  await assertCodevalancheSterileGitExecutableUnchanged(runtime.gitExecutable)
  const timeoutMs = normalizePositiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const maxBuffer = normalizePositiveInteger(options.maxBuffer, DEFAULT_MAX_BUFFER)
  let credential: CodevalancheGithubCredentialAuthorityRecord | null = null
  if (options.githubCredentialAuthority) {
    assertCodevalancheGithubCredentialAuthorityInvocation(options.githubCredentialAuthority, args, options.cwd)
    credential = requireCodevalancheGithubCredentialAuthority(options.githubCredentialAuthority)
    await assertCodevalancheGithubCredentialAuthorityUnchanged(credential)
  }
  if (credential?.purpose === "push" && (args[0] === "push" || args[0] === "ls-remote")) {
    const result = await runCodevalancheGithubBoundRemoteHelper(args, options, runtime, credential)
    await refreshCodevalancheGithubCredentialRepositoryState(credential)
    return result
  }
  const command = findGitSubcommand(args)?.name
  const needsAutocrlf = command && ["status", "diff", "add", "commit", "apply"].includes(command)
    && !(command === "apply" && args.includes("--cached"))
  const effectiveAutocrlf = needsAutocrlf && !hasCallerAutocrlfOverride(args)
    ? await readEffectiveCodevalancheGitAutocrlf(options.cwd, runtime, args, timeoutMs)
    : null
  const parsed = findGitSubcommand(args)
  const needsScalars = command && (["status", "diff", "add", "commit", "apply", "reset", "switch", "clone", "init", "read-tree"].includes(command)
    || (command === "worktree" && args[(parsed?.index ?? 0) + 1] === "add")
    || (command === "ls-files" && args.includes("--exclude-standard")))
  let effectiveScalars: CodevalancheEffectiveGitScalars | undefined
  if (needsScalars) {
    try { effectiveScalars = await readEffectiveCodevalancheGitScalars(options.cwd, runtime, args, timeoutMs) }
    catch (error) {
      // An optional scalar read must not replace the command's timeout/result.
      // Required commit identity and filter inspection use their strict readers.
      if (!(error instanceof Error) || error.message !== "codevalanche_git_effective_config_inspection_failed") throw error
    }
  }
  const invocationArgs = buildCodevalancheSterileGitArgs(
    args,
    runtime,
    credential?.helperCommand,
    effectiveAutocrlf,
    effectiveScalars,
  )

  const environment = buildCodevalancheSterileGitEnv(process.env, runtime)
  if (isGitTransportCommand(args)) {
    // Resolve from absolute PATH entries, never from the repository cwd. A
    // missing SSH installation must not break file/HTTP transports.
    const ssh = await resolveCodevalancheSterileSshExecutable().catch((error) => {
      if (error instanceof Error && error.message === "codevalanche_ssh_trusted_executable_not_found") return null
      throw error
    })
    if (ssh) await assertCodevalancheSterileExecutableIdentityUnchanged(ssh, "codevalanche_ssh_trusted_executable_changed")
    environment.GIT_SSH_COMMAND = quoteCredentialHelperExecutable(ssh?.realPath ?? runtime.disabledProgramPath)
    environment.GIT_SSH_VARIANT = "ssh"
    environment.GIT_ALLOW_PROTOCOL = "file:http:https:ssh:git"
    environment.GIT_ASKPASS = runtime.disabledProgramPath
    environment.SSH_ASKPASS = runtime.disabledProgramPath
    environment.GCM_INTERACTIVE = "Never"
  }
  if (credential) {
    Object.assign(environment, credential.storeEnvironment)
    environment.GIT_CONFIG_GLOBAL = codevalancheGitNullDevice()
    environment.GIT_ASKPASS = runtime.disabledProgramPath
    environment.SSH_ASKPASS = runtime.disabledProgramPath
    environment.GCM_INTERACTIVE = "Never"
    environment.GH_PROMPT_DISABLED = "1"
  }
  if (controlEnvironment) Object.assign(environment, controlEnvironment)
  // WP-WORKSCAN M2: abandoned while the config reads above ran -- start nothing.
  if (options.signal?.aborted) return { ...CODEVALANCHE_STERILE_GIT_ABORTED }

  const result = await new Promise<CodevalancheSterileGitResult>((resolve) => {
    const child = spawn(runtime.gitExecutable.realPath, invocationArgs, {
      cwd: options.cwd,
      env: environment,
      windowsHide: options.windowsHide ?? true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const stdoutDigest = fingerprintStdout ? createHash("sha256") : null
    let digestResult: string | undefined
    const stdoutText = () => stdoutDigest
      ? (digestResult ??= stdoutDigest.digest("hex"))
      : Buffer.concat(stdout).toString(options.outputEncoding ?? "utf8")
    let outputBytes = 0
    let settled = false
    let detachAbort = () => {}

    const settle = (result: CodevalancheSterileGitResult) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      detachAbort()
      resolve(result)
    }
    // Lot G — G2 (REL-12): git's transport and pack helpers run in processes of
    // their own, and `child.kill` ended only git.exe. Stop the tree, then answer.
    const stopTreeThenSettle = (result: CodevalancheSterileGitResult) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      detachAbort()
      void stopCodevalancheWorkspaceProcessTree(child, "SIGTERM").then(() => resolve(result))
    }
    const timeout = setTimeout(() => {
      stopTreeThenSettle({
        exitCode: 124,
        stdout: stdoutText(),
        stderr: `git_timeout_after_${timeoutMs}ms`,
      })
    }, timeoutMs)
    // WP-WORKSCAN M2: the caller abandoned the read -- the same tree stop as a timeout.
    const signal = options.signal
    if (signal) {
      const onAbort = () => stopTreeThenSettle({ ...CODEVALANCHE_STERILE_GIT_ABORTED })
      signal.addEventListener("abort", onAbort, { once: true })
      detachAbort = () => signal.removeEventListener("abort", onAbort)
      if (signal.aborted) onAbort()
    }

    const collect = (target: Buffer[], chunk: unknown) => {
      if (settled) return
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      if (stdoutDigest && target === stdout) { stdoutDigest.update(value); return }
      outputBytes += value.byteLength
      if (outputBytes > maxBuffer) {
        stopTreeThenSettle({
          exitCode: 125,
          stdout: stdoutText(),
          stderr: `git_output_exceeded_${maxBuffer}_bytes`,
        })
        return
      }
      target.push(value)
    }

    child.stdout.on("data", (chunk) => collect(stdout, chunk))
    child.stderr.on("data", (chunk) => collect(stderr, chunk))
    child.stdin.on("error", () => undefined)
    child.on("error", (error) => {
      settle({
        exitCode: 1,
        stdout: stdoutText(),
        stderr: error.message,
      })
    })
    child.on("close", (code) => {
      const output = Buffer.concat(stdout)
      settle({
        exitCode: typeof code === "number" ? code : 1,
        stdout: stdoutText(),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...(options.captureStdoutBytes ? { stdoutBytes: output } : {}),
      })
    })

    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin)
    } else {
      child.stdin.end()
    }
  })
  if (credential) await refreshCodevalancheGithubCredentialRepositoryState(credential)
  return result
}

async function refreshCodevalancheGithubCredentialRepositoryState(
  credential: CodevalancheGithubCredentialAuthorityRecord,
) {
  if (credential.repositoryConfigs.length === 0) return
  const repositoryState = await captureValidatedCodevalancheGithubRepositoryConfigs({
    nameWithOwner: credential.nameWithOwner,
    repositoryPath: credential.repositoryPath,
  })
  if (
    !credential.objectDirectory
    || repositoryState.objectDirectory.device !== credential.objectDirectory.device
    || repositoryState.objectDirectory.inode !== credential.objectDirectory.inode
    || normalizeComparablePath(repositoryState.objectDirectory.path)
      !== normalizeComparablePath(credential.objectDirectory.path)
  ) throw new Error("codevalanche_github_credential_object_directory_changed")
  credential.repositoryConfigs = repositoryState.configs
}

async function assertCodevalancheGithubCredentialAuthorityUnchanged(
  record: CodevalancheGithubCredentialAuthorityRecord,
) {
  await assertCodevalancheGithubCredentialAuthoritySealedMaterialUnchanged(record)
  if (record.objectDirectory) await assertCodevalancheGithubObjectDirectoryUnchanged(record.objectDirectory)
  for (const snapshot of record.repositoryConfigs) {
    await assertCodevalancheGithubRepositoryConfigUnchanged(snapshot)
  }
}

function assertCodevalancheCheckpointControlPaths(options: CodevalancheCheckpointSterileGitOptions) {
  const controlRoot = path.resolve(options.controlRoot)
  const workTree = path.resolve(options.workTree)
  if (
    !path.isAbsolute(options.controlRoot)
    || !path.isAbsolute(options.gitDir)
    || !path.isAbsolute(options.workTree)
    || !path.isAbsolute(options.indexFile)
    || path.resolve(options.cwd) !== workTree
    || !isContainedPath(controlRoot, path.resolve(options.gitDir))
    || !isContainedPath(controlRoot, path.resolve(options.indexFile))
    || isContainedPath(controlRoot, workTree)
  ) {
    throw new Error("codevalanche_checkpoint_git_control_path_invalid")
  }
}

function isContainedPath(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
