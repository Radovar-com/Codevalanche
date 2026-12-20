import { getEnvironment } from '../../config/environment.ts'
import { createExclusiveFileSync, renameWithTransientRetrySync } from "../../../desktop/bridge/durable-file-io.mjs"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"

import {
  codevalancheDesktopWindowsDotRoot,
  resolveCodevalancheDesktopPlatformUserDataRoot,
  type CodevalancheDesktopUserDataRootDeps,
} from "../../desktop/codevalancheDesktopUserDataRoot.ts"
import { withRecoverableFileLock, withRecoverableFileLockSync } from "./recoverableFileLock.ts"
import { prepareContainedWriteUnderRootSync } from "./workspaceStoreFileTree.ts"
import {
  createApprovalDocument,
  parseApprovalDocument,
} from "./studioAgentLoopApprovalStoreDocument.ts"
import {
  CodevalancheStudioApprovalStoreError,
  type ApprovalDocument,
  type ApprovalScope,
  type ApprovalStoreEnv,
} from "./studioAgentLoopApprovalStoreTypes.ts"

const APPROVAL_LOCK_TIMEOUT_MS = 5_000
const APPROVAL_COMMIT_LOCK_TIMEOUT_MS = 5 * 60 * 1_000
const APPROVAL_LOCK_STALE_MS = 30_000
const APPROVAL_LOCK_RETRY_MS = 20
const activeAsyncApprovalLeasePaths = new Map<string, number>()

export function readApprovalDocument(input: {
  rootDir: string
  scope: ApprovalScope
  now: () => Date
}): { document: ApprovalDocument; initialized: boolean } {
  const filePath = resolveApprovalStoreFilePath(input.rootDir, input.scope)
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
    return {
      document: createApprovalDocument(input.scope, input.now().toISOString()),
      initialized: false,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8"))
  } catch (error) {
    throw new CodevalancheStudioApprovalStoreError(
      `approval_store_corrupt:${error instanceof Error ? error.message : "invalid_json"}`,
      500,
    )
  }
  return { document: parseApprovalDocument(parsed, input.scope), initialized: true }
}

export function mutateApprovalDocument<T>(input: {
  rootDir: string
  scope: ApprovalScope
  now: () => Date
  mutation: (document: ApprovalDocument, now: string) => T
}): T {
  const filePath = resolveApprovalStoreFilePath(input.rootDir, input.scope)
  if (activeAsyncApprovalLeasePaths.has(`${filePath}.lock`)) {
    throw new CodevalancheStudioApprovalStoreError("approval_store_commit_in_progress", 503)
  }
  return withRecoverableFileLockSync(approvalLockOptions(filePath, APPROVAL_LOCK_TIMEOUT_MS), () => {
    const { document } = readApprovalDocument(input)
    const value = input.mutation(document, input.now().toISOString())
    writeApprovalDocumentAtomic(filePath, document)
    return value
  })
}

export async function mutateApprovalDocumentAsync<T>(input: {
  rootDir: string
  scope: ApprovalScope
  now: () => Date
  mutation: (document: ApprovalDocument, now: string) => T
}): Promise<T> {
  const filePath = resolveApprovalStoreFilePath(input.rootDir, input.scope)
  const lockPath = `${filePath}.lock`
  const finish = beginAsyncApprovalLease(lockPath)
  try {
    return await withRecoverableFileLock(
      approvalLockOptions(filePath, APPROVAL_COMMIT_LOCK_TIMEOUT_MS),
      async () => {
        const { document } = readApprovalDocument(input)
        const value = input.mutation(document, input.now().toISOString())
        writeApprovalDocumentAtomic(filePath, document)
        return value
      },
    )
  } finally {
    finish()
  }
}

export async function withApprovalCommitLease<T>(input: {
  rootDir: string
  scope: ApprovalScope
  now: () => Date
  commit: (document: ApprovalDocument, now: string) => Promise<T>
}): Promise<T> {
  const filePath = resolveApprovalStoreFilePath(input.rootDir, input.scope)
  const lockPath = `${filePath}.lock`
  const finish = beginAsyncApprovalLease(lockPath)
  try {
    return await withRecoverableFileLock(
      approvalLockOptions(filePath, APPROVAL_COMMIT_LOCK_TIMEOUT_MS),
      async () => {
        const { document } = readApprovalDocument(input)
        return input.commit(document, input.now().toISOString())
      },
    )
  } finally {
    finish()
  }
}

export function resolveApprovalStoreFilePath(rootDir: string, scope: ApprovalScope) {
  assertScope(scope)
  const key = createHash("sha256")
    .update(`${scope.tenantId}\0${scope.userId}\0${scope.workspaceId}`)
    .digest("hex")
  return path.join(/*turbopackIgnore: true*/ rootDir, `${key}.json`)
}

export function resolveCodevalancheStudioApprovalStoreRoot(
  env: ApprovalStoreEnv = getEnvironment(),
  deps: CodevalancheDesktopUserDataRootDeps = {},
) {
  const explicit = normalizeAbsolutePath(env.CODEVALANCHE_STUDIO_APPROVAL_STORE_ROOT)
  if (explicit) return explicit
  if (env.CODEVALANCHE_STUDIO_APPROVAL_STORE_ROOT?.trim()) {
    throw new Error("studio_approval_store_root_must_be_absolute")
  }
  const userData = normalizeAbsolutePath(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
  if (userData) return path.join(/*turbopackIgnore: true*/ userData, "control-plane", "studio-approvals")
  if (env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()) {
    throw new Error("codevalanche_desktop_user_data_dir_must_be_absolute")
  }
  if (env.VERCEL === "1" || env.NODE_ENV === "production") {
    throw new Error("studio_approval_store_requires_explicit_persistent_backend_in_production")
  }
  const localAppData = normalizeAbsolutePath(env.LOCALAPPDATA)
  if (localAppData) return path.join(/*turbopackIgnore: true*/ localAppData, "CodevalancheDesktop", "control-plane", "studio-approvals")
  const appData = normalizeAbsolutePath(env.APPDATA)
  if (appData) return path.join(/*turbopackIgnore: true*/ appData, "CodevalancheDesktop", "control-plane", "studio-approvals")
  const home = normalizeAbsolutePath(env.HOME)
    || normalizeAbsolutePath(env.USERPROFILE)
    || (deps.homedir ?? os.homedir)()
  return path.join(
    /*turbopackIgnore: true*/ resolveCodevalancheDesktopPlatformUserDataRoot({
      home,
      platform: deps.platform ?? process.platform,
      windowsHomeRoot: codevalancheDesktopWindowsDotRoot,
    }),
    "control-plane",
    "studio-approvals",
  )
}

function approvalLockOptions(filePath: string, timeoutMs: number) {
  return {
    lockPath: `${filePath}.lock`,
    timeoutMs,
    staleMs: APPROVAL_LOCK_STALE_MS,
    retryMs: APPROVAL_LOCK_RETRY_MS,
    isLegacyOwnerAlive: (source: string) => isApprovalLockOwnerAlive(source.trim()),
    createTimeoutError: () => new CodevalancheStudioApprovalStoreError("approval_store_lock_timeout", 503),
  }
}

function beginAsyncApprovalLease(lockPath: string) {
  activeAsyncApprovalLeasePaths.set(lockPath, (activeAsyncApprovalLeasePaths.get(lockPath) ?? 0) + 1)
  let finished = false
  return () => {
    if (finished) return
    finished = true
    const remaining = (activeAsyncApprovalLeasePaths.get(lockPath) ?? 1) - 1
    if (remaining > 0) activeAsyncApprovalLeasePaths.set(lockPath, remaining)
    else activeAsyncApprovalLeasePaths.delete(lockPath)
  }
}

function writeApprovalDocumentAtomic(filePath: string, document: ApprovalDocument) {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const containedTempPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(filePath),
    filePath: tempPath,
    refusalLabel: "Studio approval temp file",
    createParentDirectory: false,
  })
  try {
    createExclusiveFileSync(/*turbopackIgnore: true*/ containedTempPath, `${JSON.stringify(document, null, 2)}\n`)
    const containedFilePath = prepareContainedWriteUnderRootSync({
      containmentRoot: path.dirname(filePath),
      filePath,
      refusalLabel: "Studio approval document",
      createParentDirectory: false,
    })
    renameWithRetry(containedTempPath, containedFilePath)
    syncParentDirectory(filePath)
  } catch (error) {
    fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
    throw error
  }
}

function syncParentDirectory(filePath: string) {
  let handle: number | null = null
  try {
    handle = fs.openSync(/*turbopackIgnore: true*/ path.dirname(filePath), "r")
    fs.fsyncSync(handle)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!["EISDIR", "EINVAL", "ENOTSUP", "EPERM", "EACCES"].includes(code || "")) throw error
  } finally {
    if (handle !== null) fs.closeSync(handle)
  }
}

function renameWithRetry(source: string, target: string): void {
  renameWithTransientRetrySync(source, target)
}

function isApprovalLockOwnerAlive(token: string) {
  const [hostname, pidText, ownerToken] = token.split(":", 3)
  if (!hostname || !ownerToken) return false
  if (hostname !== os.hostname()) return true
  const pid = Number(pidText)
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

function assertScope(scope: ApprovalScope) {
  if (!scope.tenantId.trim() || !scope.userId.trim() || !scope.workspaceId.trim()) {
    throw new Error("studio_approval_store_scope_required")
  }
}

function normalizeAbsolutePath(value: unknown) {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed && path.isAbsolute(trimmed) ? path.resolve(/*turbopackIgnore: true*/ trimmed) : null
}
