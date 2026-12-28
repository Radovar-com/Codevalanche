/**
 * Settings > Storage and the low-disk warning (8 Nov 2026, "like Claude's
 * Storage"). The renderer's side of one fixed same-origin route of the shell:
 * The full read measures what the app keeps on this computer by category,
 * while `?scope=disk` answers only the drive's free space.
 * Read only: nothing here deletes anything.
 */

import { z } from "zod"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../client-runtime/codevalancheRouteRequest.ts"

import {
  storageStatus, storageOrder, storageCategory, storageItem, storageItemLimit, storageSummary, storageDisk, storageDiskAnswer, storagePath, storageRefresh, storageScope,
  storageFailure, type StorageFailure,
  type StorageDisk as CodevalancheStorageDisk, type StorageReport as CodevalancheStorageReport,
  type StorageCategory as CodevalancheStorageCategory,
} from "../../generated/contracts/workspace-routes/settings-reads.ts"

export type { CodevalancheStorageCategory, CodevalancheStorageDisk, CodevalancheStorageReport }
export type CodevalancheStorageCategoryId = CodevalancheStorageCategory["id"]

type StorageFetch = (input: string, init?: Pick<RequestInit, "method" | "cache" | "signal">) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
const defaultFetch: StorageFetch = (input, init) => globalThis.fetch(input, { ...init, credentials: "same-origin" })
const defaultStorageSummaryFetch: StorageFetch = (input, init) => requestCodevalancheRoute(input, {
  ...init,
  credentials: "same-origin",
  timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
})

const dismissal = z.object({ atMs: z.number().int().nonnegative(), freeBytes: z.number().int().nonnegative() })

export function parseCodevalancheStorageReport(value: unknown): CodevalancheStorageReport | null {
  const page = storageSummary.safeParse(value).data
  if (!page) return null
  let partial = page.partial === true
  const byId = new Map<CodevalancheStorageCategoryId, CodevalancheStorageCategory>()
  for (const raw of page.categories) {
    const row = storageCategory.safeParse(raw).data
    if (!row || byId.has(row.id)) { partial = true; continue }
    const items = (row.items ?? []).flatMap(item => storageItem.safeParse(item).data ?? [])
    if (items.length !== (row.items?.length ?? 0) || items.length > storageItemLimit ||
      (row.itemCount !== undefined && items.length > row.itemCount) ||
      items.reduce((sum, item) => sum + item.bytes, 0) > row.bytes) partial = true
    byId.set(row.id, {
      id: row.id, bytes: row.bytes, items: items.slice(0, storageItemLimit), itemCount: Math.max(items.length, row.itemCount ?? 0),
      ...(row.worktrees === undefined ? {} : { worktrees: row.worktrees }),
    })
  }
  if (!byId.size && page.categories.length) return null
  const categories = storageOrder.options.flatMap(id => byId.get(id) ?? [])
  const disk = storageDisk.safeParse(page.disk).data ?? null
  if ((page.disk != null && !disk) || categories.length !== storageOrder.options.length ||
    categories.reduce((sum, row) => sum + row.bytes, 0) !== page.totalBytes) partial = true
  return { checkedAtMs: page.checkedAtMs ?? 0, profilePath: page.profilePath ?? "", totalBytes: page.totalBytes, partial, categories, disk }
}

/** The full measurement; `refresh` asks the shell to measure again now. */
export async function readCodevalancheStorage(
  options: { refresh?: boolean; signal?: AbortSignal } = {},
  fetchImpl: StorageFetch = defaultStorageSummaryFetch,
): Promise<CodevalancheStorageReport | StorageFailure> {
  try {
    const response = await fetchImpl(options.refresh ? `${storagePath}${storageRefresh}` : storagePath, {
      method: "GET",
      cache: "no-store",
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const body = await response.json().catch(() => null)
    if (options.signal?.aborted) return { kind: "unavailable" }
    if (!response.ok || response.status !== storageStatus) return storageFailure(response.status, body)
    return parseCodevalancheStorageReport(body) ?? { kind: "invalid" }
  } catch {
    return { kind: "unavailable" }
  }
}

/** Only the free space of the app's drive: cheap, for the warning's check. */
export async function readCodevalancheDiskSpace(fetchImpl: StorageFetch = defaultFetch): Promise<CodevalancheStorageDisk | StorageFailure> {
  try {
    const response = await fetchImpl(`${storagePath}${storageScope}`, { method: "GET", cache: "no-store" })
    const body = await response.json().catch(() => null)
    if (!response.ok || response.status !== storageStatus) return storageFailure(response.status, body)
    const reply = storageDiskAnswer.safeParse(body).data
    return reply ? reply.disk ?? { kind: "unavailable" } : { kind: "invalid" }
  } catch {
    return { kind: "unavailable" }
  }
}

/** How often the Studio checks the drive while it is open. */
export const CODEVALANCHE_LOW_DISK_CHECK_MS = 30 * 60 * 1000
/** A closed warning stays closed this long, unless the drive gets fuller. */
export const CODEVALANCHE_LOW_DISK_SNOOZE_MS = 24 * 60 * 60 * 1000
/** Half the free space it had when closed: that is worth saying again at once. */
const WORSE_FACTOR = 0.5

export type CodevalancheLowDiskDismissal = { readonly atMs: number; readonly freeBytes: number }

/** Whether to show "Low disk space" now. */
export function shouldShowCodevalancheLowDiskWarning(
  disk: CodevalancheStorageDisk | null,
  dismissed: CodevalancheLowDiskDismissal | null,
  nowMs: number,
): boolean {
  if (!disk || !disk.low) return false
  if (!dismissed || nowMs < dismissed.atMs) return true
  if (disk.freeBytes < dismissed.freeBytes * WORSE_FACTOR) return true
  return nowMs - dismissed.atMs >= CODEVALANCHE_LOW_DISK_SNOOZE_MS
}

const DISMISSAL_KEY = "codevalanche.storage.lowDiskDismissed"

export function readCodevalancheLowDiskDismissal(storage: Pick<Storage, "getItem"> | null = safeLocalStorage()): CodevalancheLowDiskDismissal | null {
  try {
    const raw = storage?.getItem(DISMISSAL_KEY)
    if (!raw) return null
    return dismissal.safeParse(JSON.parse(raw)).data ?? null
  } catch {
    return null
  }
}

export function writeCodevalancheLowDiskDismissal(value: CodevalancheLowDiskDismissal, storage: Pick<Storage, "setItem"> | null = safeLocalStorage()): void {
  try {
    storage?.setItem(DISMISSAL_KEY, JSON.stringify(value))
  } catch {
    // A private window or blocked storage: the warning just comes back sooner.
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** The Storage dialog is opened from the warning, from Settings and from tests. */
type OpenListener = () => void
const openListeners = new Set<OpenListener>()
let pendingOpen = false

export function openCodevalancheStorageDialog(): void {
  if (openListeners.size === 0) {
    pendingOpen = true
    return
  }
  for (const listener of openListeners) listener()
}

export function subscribeCodevalancheStorageDialog(listener: OpenListener): () => void {
  openListeners.add(listener)
  if (pendingOpen) {
    pendingOpen = false
    listener()
  }
  return () => { openListeners.delete(listener) }
}
