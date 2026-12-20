import fs from "node:fs/promises"
import path from "node:path"
import { assertCodevalancheSterileExecutableIdentityUnchanged } from "./codevalancheSterileGitRuntime.ts"
import type {
  CodevalancheGithubCredentialAuthorityRecord,
  CodevalancheGithubTransportGitDirectory,
  CodevalancheGithubObjectDirectory,
  CodevalancheGithubRepositoryConfigSnapshot,
} from "./codevalancheGithubBoundRemoteHelper.ts"

export async function assertCodevalancheGithubCredentialAuthoritySealedMaterialUnchanged(
  record: CodevalancheGithubCredentialAuthorityRecord,
) {
  if (record.disposed) throw new Error("codevalanche_github_credential_authority_disposed")
  await assertCodevalancheSterileExecutableIdentityUnchanged(
    record.ghExecutable,
    "codevalanche_github_credential_helper_changed",
  )
  if (record.transportGitDirectory) {
    await assertCodevalancheGithubTransportGitDirectoryUnchanged(record.transportGitDirectory)
  }
}

async function assertCodevalancheGithubTransportGitDirectoryUnchanged(
  transport: CodevalancheGithubTransportGitDirectory,
) {
  const root = await fs.lstat(/*turbopackIgnore: true*/ transport.root)
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error("codevalanche_github_credential_transport_git_dir_changed")
  }
  if (!transport.busy && (await fs.readdir(/*turbopackIgnore: true*/ transport.root)).length > 0) {
    throw new Error("codevalanche_github_credential_transport_git_dir_changed")
  }
}

export async function assertCodevalancheGithubRepositoryConfigUnchanged(
  snapshot: CodevalancheGithubRepositoryConfigSnapshot,
) {
  if (!snapshot.exists) {
    try {
      await fs.lstat(/*turbopackIgnore: true*/ snapshot.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    throw new Error("codevalanche_github_credential_repository_config_changed")
  }
  const current = await captureVerifiedContainedFileIdentity(snapshot.root, snapshot.path)
  if (
    current.device !== snapshot.identity.device
    || current.inode !== snapshot.identity.inode
    || current.size !== snapshot.identity.size
    || current.birthtimeMs !== snapshot.identity.birthtimeMs
    || current.mtimeMs !== snapshot.identity.mtimeMs
    || !(await fs.readFile(/*turbopackIgnore: true*/ snapshot.path)).equals(snapshot.content)
  ) throw new Error("codevalanche_github_credential_repository_config_changed")
}

export async function captureVerifiedContainedFileIdentity(root: string, filePath: string) {
  const rootRealPath = await fs.realpath(/*turbopackIgnore: true*/ root)
  const direct = await fs.lstat(/*turbopackIgnore: true*/ filePath)
  if (!direct.isFile() || direct.isSymbolicLink() || direct.nlink !== 1) {
    throw new Error("codevalanche_github_credential_config_link_blocked")
  }
  const realPath = await fs.realpath(/*turbopackIgnore: true*/ filePath)
  const relative = path.relative(rootRealPath, realPath)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("codevalanche_github_credential_config_escape_blocked")
  }
  return captureFileIdentity(realPath, direct)
}

export async function captureVerifiedContainedDirectoryIdentity(
  root: string,
  directoryPath: string,
): Promise<CodevalancheGithubObjectDirectory> {
  const rootRealPath = await fs.realpath(/*turbopackIgnore: true*/ root)
  const direct = await fs.lstat(/*turbopackIgnore: true*/ directoryPath)
  if (!direct.isDirectory() || direct.isSymbolicLink()) {
    throw new Error("codevalanche_github_credential_object_directory_link_blocked")
  }
  const realPath = await fs.realpath(/*turbopackIgnore: true*/ directoryPath)
  const relative = path.relative(rootRealPath, realPath)
  if (
    relative === ""
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
    || normalizeComparablePath(realPath) !== normalizeComparablePath(directoryPath)
  ) throw new Error("codevalanche_github_credential_object_directory_escape_blocked")
  return {
    root: rootRealPath,
    path: realPath,
    device: String(direct.dev),
    inode: String(direct.ino),
  }
}

export async function assertCodevalancheGithubObjectDirectoryUnchanged(
  expected: CodevalancheGithubObjectDirectory,
) {
  const current = await captureVerifiedContainedDirectoryIdentity(expected.root, expected.path)
  if (current.device !== expected.device || current.inode !== expected.inode) {
    throw new Error("codevalanche_github_credential_object_directory_changed")
  }
}

function captureFileIdentity(realPath: string, stats: Awaited<ReturnType<typeof fs.stat>>) {
  return {
    realPath: path.resolve(realPath),
    device: String(stats.dev),
    inode: String(stats.ino),
    size: String(stats.size),
    birthtimeMs: String(stats.birthtimeMs),
    mtimeMs: String(stats.mtimeMs),
  }
}

export function normalizeComparablePath(value: string) {
  const resolved = path.resolve(value)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}
