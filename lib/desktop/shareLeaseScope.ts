import { getEnvironment } from '../config/environment.ts'
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { createExclusiveFileSync, moveEntrySync, openExistingForWriteSync } from "../../desktop/bridge/durable-file-io.mjs"

import {
  loadAddon,
  resolvePackagedShareLeaseAddonPath,
  SHA256,
} from "./codevalancheKernelHostPath.ts"

export interface BorrowedGuard {
  offer(receiverPid: number, operationId: string, operation: string): string
  release(): void
}

type PublicationResult = { code?: string; message?: string }
export type PackedFilePublisher = {
  publishDurableFile(path: string, bytes: Buffer, budgetMs: number, privateStage: boolean, nonce: string): PublicationResult
  publishDurableFileAsync?(path: string, bytes: Buffer, budgetMs: number, privateStage: boolean, nonce: string): Promise<PublicationResult>
}
export type ShareLeaseAddon = Partial<PackedFilePublisher> & {
  acquireExistingShareLease(
    anchorPath: string,
    protocolPath: string,
    targetPath: string,
  ): BorrowedGuard
  processBirth?(pid: number): string
  syncExistingDirectory?(path: string, expectedIdentitySha256: string): void
}

export type ShareLeaseResource = "workspace-agent-tool-history" | "local-prefix-cache"
export type ShareLeasePackageManifest = {
  readonly format: "codevalanche-kernel-host-package/v2" | "codevalanche-kernel-host-package/v3"
  readonly binary: string
  readonly sha256: string
  readonly shareLeaseAddon: "codevalanche-share-lease.node"
  readonly shareLeaseAddonSha256: string
  readonly stagedAt: string
  readonly packageIdentitySha256?: string
}

const scope = new AsyncLocalStorage<BorrowedGuard>()

export function currentBorrowedGuard(): BorrowedGuard | undefined {
  return scope.getStore()
}

export async function withShareLease<T>(
  guard: BorrowedGuard,
  callback: () => Promise<T>,
): Promise<T> {
  if (scope.getStore()) throw new Error("nested_borrowed_scope_refused")
  try {
    return await scope.run(guard, callback)
  } finally {
    guard.release()
  }
}

export function acquireWorkspaceShareLease(input: {
  anchorPath: string
  protocolPath: string
  targetPath: string
  /** Test-only alternate artifact; production resolves beside the kernel host. */
  addonPath?: string
}): BorrowedGuard {
  return acquireExistingShareLease({ ...input, resource: "workspace-agent-tool-history" })
}

/** Dormant Task 9A entrypoint; callers still receive a disconnected native refusal. */
export function acquireLocalPrefixCacheShareLease(input: {
  anchorPath: string
  protocolPath: string
  cacheRootPath: string
  /** Test-only alternate artifact; production resolves beside the kernel host. */
  addonPath?: string
}): BorrowedGuard {
  return acquireExistingShareLease({
    anchorPath: input.anchorPath,
    protocolPath: input.protocolPath,
    targetPath: input.cacheRootPath,
    addonPath: input.addonPath,
    resource: "local-prefix-cache",
  })
}

function acquireExistingShareLease(input: {
  anchorPath: string
  protocolPath: string
  targetPath: string
  addonPath?: string
  resource: ShareLeaseResource
}): BorrowedGuard {
  if (process.platform !== "win32") throw new Error("share_lease_unsupported")
  if (input.addonPath && getEnvironment().NODE_ENV !== "test") {
    throw new Error("share_lease_test_addon_refused")
  }
  const addonPath = path.resolve(
    /*turbopackIgnore: true*/ input.addonPath ?? resolvePackagedShareLeaseAddonPath(input.resource),
  )
  const addon = loadAddon(addonPath)
  const guard = addon.acquireExistingShareLease(
    path.resolve(/*turbopackIgnore: true*/ input.anchorPath),
    path.resolve(/*turbopackIgnore: true*/ input.protocolPath),
    path.resolve(/*turbopackIgnore: true*/ input.targetPath),
  )
  if (!guard || typeof guard.offer !== "function" || typeof guard.release !== "function") {
    throw new Error("share_lease_addon_contract_invalid")
  }
  return guard
}

const PREFIX_CACHE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u
const trustedQuiescence = new WeakSet<object>()
const quiescenceAddon = new WeakMap<object, ShareLeaseAddon>()

export type PrefixCacheOwnedWriter = {
  readonly pid: number
  readonly birth: string
  readonly imageIdentitySha256: string
}

type PrefixCacheContainedExit = PrefixCacheOwnedWriter & {
  readonly contained: true
  readonly exited: true
}

export type PrefixCacheNativeQuiescenceObservation = {
  readonly generation: string
  readonly admissionClosedGeneration: string
  readonly cacheRootPath: string
  readonly cacheRootIdentitySha256: string
  readonly supportedImageSha256: readonly string[]
  readonly containedExits: readonly PrefixCacheContainedExit[]
  readonly liveWriterPids: readonly []
  readonly rawWritersInFlight: 0
}

export function createPrefixCacheNativeQuiescenceTracker(input: {
  generation: string
  cacheRootPath: string
  addonPath: string
  supportedImageSha256: readonly string[]
}) {
  if (process.platform !== "win32") throw new Error("prefix_cache_quiescence_unsupported")
  if (!PREFIX_CACHE_ID.test(input.generation)) throw new Error("prefix_cache_generation_invalid")
  const cacheRootPath = path.resolve(/*turbopackIgnore: true*/ input.cacheRootPath)
  const supportedImages = [...new Set(input.supportedImageSha256)].sort()
  if (supportedImages.length === 0
    || supportedImages.length > 32
    || supportedImages.some(digest => !SHA256.test(digest))) {
    throw new Error("prefix_cache_supported_images_invalid")
  }
  const rootIdentity = sha256WindowsIdentity(cacheRootPath, true)
  const addon = loadAddon(path.resolve(/*turbopackIgnore: true*/ input.addonPath))
  if (typeof addon.processBirth !== "function") throw new Error("prefix_cache_native_observer_unavailable")
  let admissionClosed = false
  let nextToken = 1
  const active = new Map<number, PrefixCacheOwnedWriter>()
  const contained: PrefixCacheContainedExit[] = []

  return {
    admitRawWriter(writer: { pid: number; imageIdentitySha256: string }) {
      if (admissionClosed) throw new Error("prefix_cache_legacy_admission_closed")
      if (!Number.isInteger(writer.pid) || writer.pid < 1 || !SHA256.test(writer.imageIdentitySha256)) {
        throw new Error("prefix_cache_writer_identity_invalid")
      }
      if (!supportedImages.includes(writer.imageIdentitySha256)) {
        throw new Error("prefix_cache_image_stale")
      }
      const birth = addon.processBirth!(writer.pid)
      const token = nextToken++
      active.set(token, { pid: writer.pid, birth, imageIdentitySha256: writer.imageIdentitySha256 })
      return token
    },
    closeAdmissions(generation: string) {
      if (generation !== input.generation) throw new Error("prefix_cache_generation_stale")
      admissionClosed = true
    },
    confirmContainedExit(token: number, receipt: { contained: true; exited: true }) {
      const writer = active.get(token)
      if (!writer || receipt.contained !== true || receipt.exited !== true) {
        throw new Error("prefix_cache_containment_receipt_invalid")
      }
      try {
        const current = addon.processBirth!(writer.pid)
        if (current === writer.birth) throw new Error("prefix_cache_legacy_writer_still_live")
        throw new Error("prefix_cache_writer_pid_reused")
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("prefix_cache_")) throw error
        if (!(error instanceof Error) || !/process_(?:open_failed|not_live)/u.test(error.message)) {
          throw new Error("prefix_cache_writer_liveness_unknown", { cause: error })
        }
      }
      active.delete(token)
      contained.push({ ...writer, contained: true, exited: true })
    },
    observe(): PrefixCacheNativeQuiescenceObservation {
      if (!admissionClosed) throw new Error("prefix_cache_legacy_admission_open")
      if (active.size !== 0) throw new Error("prefix_cache_raw_writers_in_flight")
      const currentRootIdentity = sha256WindowsIdentity(cacheRootPath, true)
      if (currentRootIdentity !== rootIdentity) throw new Error("prefix_cache_root_identity_changed")
      const observation: PrefixCacheNativeQuiescenceObservation = Object.freeze({
        generation: input.generation,
        admissionClosedGeneration: input.generation,
        cacheRootPath,
        cacheRootIdentitySha256: rootIdentity,
        supportedImageSha256: Object.freeze(supportedImages),
        containedExits: Object.freeze(contained.map(item => Object.freeze({ ...item }))),
        liveWriterPids: Object.freeze([]) as readonly [],
        rawWritersInFlight: 0 as const,
      })
      trustedQuiescence.add(observation)
      quiescenceAddon.set(observation, addon)
      return observation
    },
  }
}

export function provisionPrefixCacheShareLease(input: {
  observation: PrefixCacheNativeQuiescenceObservation
  operationId: string
}) {
  const observation = input.observation
  if (!trustedQuiescence.has(observation)) throw new Error("prefix_cache_quiescence_untrusted")
  const addon = quiescenceAddon.get(observation)
  if (!addon || typeof addon.syncExistingDirectory !== "function") {
    throw new Error("prefix_cache_directory_sync_unavailable")
  }
  if (!PREFIX_CACHE_ID.test(input.operationId)) throw new Error("prefix_cache_operation_invalid")
  if (sha256WindowsIdentity(observation.cacheRootPath, true) !== observation.cacheRootIdentitySha256) {
    throw new Error("prefix_cache_root_identity_changed")
  }
  const lockPath = `${observation.cacheRootPath}.lock`
  const stagingPath = `${lockPath}.provisioning.${input.operationId}`
  if (fs.existsSync(/*turbopackIgnore: true*/ lockPath)) throw new Error("prefix_cache_marker_namespace_exists")
  if (fs.existsSync(/*turbopackIgnore: true*/ stagingPath)) throw new Error("prefix_cache_provisioning_partial")
  fs.mkdirSync(/*turbopackIgnore: true*/ stagingPath)
  const anchorPath = path.join(/*turbopackIgnore: true*/ stagingPath, "anchor")
  const protocolPath = path.join(/*turbopackIgnore: true*/ stagingPath, "protocol.json")
  const anchorBytes = Buffer.from(
    `codevalanche-prefix-cache-anchor\n${observation.generation}\n${input.operationId}\n`,
    "utf8",
  )
  createExclusiveFileSync(/*turbopackIgnore: true*/ anchorPath, anchorBytes)
  const anchorIdentitySha256 = sha256WindowsIdentity(anchorPath, false)
  const protocolBytes = Buffer.from(`${JSON.stringify({
    schema: "codevalanche.share-lease/v1",
    resource: "local-prefix-cache",
    targetPathSha256: createHash("sha256").update(observation.cacheRootPath).digest("hex"),
    anchorIdentitySha256,
  })}\n`, "utf8")
  createExclusiveFileSync(/*turbopackIgnore: true*/ protocolPath, protocolBytes)
  syncFile(anchorPath)
  syncFile(protocolPath)
  addon.syncExistingDirectory(stagingPath, sha256WindowsIdentity(stagingPath, true))
  moveEntrySync(/*turbopackIgnore: true*/ stagingPath, lockPath)
  const parent = path.dirname(lockPath)
  addon.syncExistingDirectory(parent, sha256WindowsIdentity(parent, true))
  const receipt = Object.freeze({
    generation: observation.generation,
    admissionClosedGeneration: observation.admissionClosedGeneration,
    cacheRootIdentitySha256: observation.cacheRootIdentitySha256,
    supportedImageSha256: observation.supportedImageSha256,
    containedExits: observation.containedExits,
    protocolSha256: createHash("sha256").update(protocolBytes).digest("hex"),
    anchorIdentitySha256,
    markerIdentitySha256: sha256WindowsIdentity(lockPath, true),
    atomicRename: true as const,
    complete: true as const,
  })
  trustedQuiescence.delete(observation)
  quiescenceAddon.delete(observation)
  return receipt
}

function sha256WindowsIdentity(targetPath: string, directory: boolean) {
  const stats = fs.statSync(/*turbopackIgnore: true*/ targetPath, { bigint: true })
  if (stats.isDirectory() !== directory || (!directory && !stats.isFile())) {
    throw new Error("prefix_cache_identity_kind_invalid")
  }
  const mask = BigInt("4294967295")
  const volume = Number(stats.dev & mask).toString(16).padStart(8, "0")
  const high = Number((stats.ino >> BigInt(32)) & mask).toString(16).padStart(8, "0")
  const low = Number(stats.ino & mask).toString(16).padStart(8, "0")
  return createHash("sha256").update(`${volume}:${high}${low}`).digest("hex")
}

function syncFile(filePath: string) {
  const descriptor = openExistingForWriteSync(/*turbopackIgnore: true*/ filePath, "r+")
  try { fs.fsyncSync(descriptor) } finally { fs.closeSync(descriptor) }
}
