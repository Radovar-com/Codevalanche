import { assertCodevalancheGitNamedArgument } from "./codevalancheSterileGitInvocations.ts"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import {
  ensureCodevalancheSterileGitRuntime,
  resolveCodevalancheSterileGithubCliExecutable,
  type CodevalancheSterileGitRuntime,
} from "./codevalancheSterileGitRuntime.ts"
import {
  toGitPath,
  type CodevalancheGithubCredentialAuthority,
  type CodevalancheGithubCredentialStoreEnvironmentName,
  type CodevalancheGithubCredentialStoreEnvironment,
  type CodevalancheGithubCredentialAuthorityRecord,
  type CodevalancheGithubTransportGitDirectory,
  type CodevalancheGithubObjectDirectory,
  type CodevalancheGithubRepositoryConfigSnapshot,
} from "./codevalancheGithubBoundRemoteHelper.ts"
import {
  assertCodevalancheGithubCredentialAuthoritySealedMaterialUnchanged,
  normalizeComparablePath,
} from "./codevalancheGithubCredentialIntegrity.ts"

const codevalancheGithubCredentialAuthorities = new WeakMap<
  CodevalancheGithubCredentialAuthority,
  CodevalancheGithubCredentialAuthorityRecord
>()

export async function createCodevalancheGithubCloneCredentialAuthority(input: {
  readonly nameWithOwner: string
  readonly destinationParent: string
}): Promise<CodevalancheGithubCredentialAuthority> {
  const destinationParent = await resolveCodevalancheGithubCredentialRepositoryPath(input.destinationParent)
  return createCodevalancheGithubCredentialAuthority({
    purpose: "clone",
    nameWithOwner: input.nameWithOwner,
    repositoryPath: destinationParent,
  })
}

export async function createCodevalancheGithubCredentialAuthority(input: {
  readonly purpose: "clone" | "push"
  readonly nameWithOwner: string
  readonly repositoryPath: string
  readonly repositoryConfigs?: readonly CodevalancheGithubRepositoryConfigSnapshot[]
  readonly objectDirectory?: CodevalancheGithubObjectDirectory
}): Promise<CodevalancheGithubCredentialAuthority> {
  assertCodevalancheGithubNameWithOwner(input.nameWithOwner)

  const runtime = await ensureCodevalancheSterileGitRuntime()
  const ghExecutable = await resolveCodevalancheSterileGithubCliExecutable()
  const helperCommand = `!${quoteCredentialHelperExecutable(ghExecutable.realPath)} auth git-credential`
  const transportGitDirectory = input.purpose === "push"
    ? await createCodevalancheGithubTransportGitDirectory(runtime)
    : null
  const authority = Object.freeze({
    kind: "codevalanche_github_credential_authority" as const,
  })
  codevalancheGithubCredentialAuthorities.set(authority, {
    purpose: input.purpose,
    nameWithOwner: input.nameWithOwner,
    repositoryPath: path.resolve(input.repositoryPath),
    repositoryUrl: `https://github.com/${input.nameWithOwner}.git`,
    ghExecutable,
    helperCommand,
    storeEnvironment: selectCodevalancheGithubCredentialStoreEnvironment(process.env),
    transportGitDirectory,
    objectDirectory: input.objectDirectory ?? null,
    repositoryConfigs: input.repositoryConfigs ?? [],
    disposed: false,
  })
  return authority
}

export async function resolveCodevalancheGithubCredentialRepositoryPath(value: string) {
  if (!path.isAbsolute(value)) throw new Error("codevalanche_github_credential_repository_path_invalid")
  const realPath = await fs.realpath(/*turbopackIgnore: true*/ value)
  if (!(await fs.stat(/*turbopackIgnore: true*/ realPath)).isDirectory()) {
    throw new Error("codevalanche_github_credential_repository_path_invalid")
  }
  return realPath
}

export function assertCodevalancheGithubNameWithOwner(value: string) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/.test(value)) {
    throw new Error("codevalanche_github_credential_repository_invalid")
  }
  const repository = value.slice(value.indexOf("/") + 1)
  if (repository === "." || repository === "..") {
    throw new Error("codevalanche_github_credential_repository_invalid")
  }
}

async function createCodevalancheGithubTransportGitDirectory(
  runtime: CodevalancheSterileGitRuntime,
): Promise<CodevalancheGithubTransportGitDirectory> {
  const root = path.join(runtime.root, `github-transport-${randomUUID()}`)
  await fs.mkdir(/*turbopackIgnore: true*/ root, { mode: 0o700 })
  return { root, busy: false }
}

export function assertCodevalancheGithubCredentialAuthorityInvocation(
  authority: CodevalancheGithubCredentialAuthority,
  args: readonly string[],
  cwd: string,
): void {
  const record = requireCodevalancheGithubCredentialAuthority(authority)
  if (record.disposed) throw new Error("codevalanche_github_credential_authority_disposed")
  if (normalizeComparablePath(cwd) !== normalizeComparablePath(record.repositoryPath)) {
    throw new Error("codevalanche_github_credential_repository_blocked")
  }
  if (record.purpose === "clone") {
    const separator = args.indexOf("--")
    if (
      args[0] !== "clone"
      || separator < 0
      || args[separator + 1] !== record.repositoryUrl
      || args.length !== separator + 3
    ) throw new Error("codevalanche_github_credential_scope_blocked")
    return
  }
  if (args[0] === "ls-remote") {
    if (
      args.length !== 5
      || args[1] !== "--exit-code"
      || args[2] !== "--heads"
      || args[3] !== record.repositoryUrl
      || !args[4]?.startsWith("refs/heads/")
    ) throw new Error("codevalanche_github_credential_scope_blocked")
    assertCodevalancheGitNamedArgument(args[4].slice("refs/heads/".length), "branch")
    return
  }
  if (args[0] !== "push" || args[1] !== "--porcelain") {
    throw new Error("codevalanche_github_credential_scope_blocked")
  }
  const values = args.slice(2)
  const lease = values.shift() || ""
  const repositoryUrl = values.shift() || ""
  const refspec = values.shift() || ""
  if (values.length > 0 || repositoryUrl !== record.repositoryUrl) {
    throw new Error("codevalanche_github_credential_scope_blocked")
  }
  const leaseMatch = lease.match(/^--force-with-lease=refs\/heads\/([^:]+):([a-f0-9]{40})?$/)
  if (!leaseMatch) throw new Error("codevalanche_github_credential_scope_blocked")
  const branch = leaseMatch[1] || ""
  const expectedOid = leaseMatch[2] || ""
  assertCodevalancheGitNamedArgument(branch, "branch")
  if (!expectedOid) {
    if (!new RegExp(`^[a-f0-9]{40}:refs/heads/${escapeRegex(branch)}$`).test(refspec)) {
      throw new Error("codevalanche_github_credential_scope_blocked")
    }
    return
  }
  if (!expectedOid || refspec !== `:refs/heads/${branch}`) {
    throw new Error("codevalanche_github_credential_scope_blocked")
  }
}

export function describeCodevalancheGithubCredentialAuthority(
  authority: CodevalancheGithubCredentialAuthority,
): {
  readonly helperCommand: string
  readonly projectedStoreKeys: readonly string[]
} {
  const record = requireCodevalancheGithubCredentialAuthority(authority)
  return {
    helperCommand: record.helperCommand,
    projectedStoreKeys: Object.keys(record.storeEnvironment).sort(),
  }
}

export async function disposeCodevalancheGithubCredentialAuthority(
  authority: CodevalancheGithubCredentialAuthority,
): Promise<void> {
  const record = requireCodevalancheGithubCredentialAuthority(authority)
  if (record.disposed) return
  await assertCodevalancheGithubCredentialAuthoritySealedMaterialUnchanged(record)
  if (record.transportGitDirectory) {
    const transport = record.transportGitDirectory
    if (transport.busy) throw new Error("codevalanche_github_credential_transport_busy")
    await fs.rmdir(transport.root)
  }
  record.disposed = true
}

export function requireCodevalancheGithubCredentialAuthority(
  authority: CodevalancheGithubCredentialAuthority,
): CodevalancheGithubCredentialAuthorityRecord {
  const record = codevalancheGithubCredentialAuthorities.get(authority)
  if (!record) throw new Error("codevalanche_github_credential_authority_invalid")
  return record
}

function selectCodevalancheGithubCredentialStoreEnvironment(
  source: NodeJS.ProcessEnv,
): CodevalancheGithubCredentialStoreEnvironment {
  const allowed: readonly CodevalancheGithubCredentialStoreEnvironmentName[] = process.platform === "win32"
    ? ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"]
    : ["HOME", "XDG_CONFIG_HOME"]
  const selected: Partial<Record<CodevalancheGithubCredentialStoreEnvironmentName, string>> = {}
  for (const key of allowed) {
    const value = source[key]
    if (typeof value === "string" && path.isAbsolute(value)) selected[key] = value
  }
  return Object.freeze(selected)
}

export function quoteCredentialHelperExecutable(value: string) {
  const normalized = toGitPath(value)
  return `'${normalized.replace(/'/g, `'\\''`)}'`
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
