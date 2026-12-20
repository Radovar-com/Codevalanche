/**
 * Settings > Storage and the low-disk warning (8 Nov 2026, "like Claude's
 * Storage"). The renderer's side of one fixed same-origin route of the shell:
 * The full read measures what the app keeps on this computer by category,
 * while `?scope=disk` answers only the drive's free space.
 * Read only: nothing here deletes anything.
 */

import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../client-runtime/codevalancheRouteRequest.ts"
import { codevalancheDesktopStorageRequests } from "../../generated/contracts/workspace-routes/index.ts"

/** The categories, in the order the bar and the dialog show them. */
const CODEVALANCHE_STORAGE_CATEGORIES = ["conversations", "sessions", "runtime", "caches", "other"] as const
export type CodevalancheStorageCategoryId = typeof CODEVALANCHE_STORAGE_CATEGORIES[number]

export type CodevalancheStorageDisk = {
  readonly freeBytes: number
  readonly totalBytes: number
  readonly low: boolean
}

export type CodevalancheStorageCategory = {
  readonly id: CodevalancheStorageCategoryId
  readonly bytes: number
  readonly itemCount: number
  readonly items: readonly { readonly name: string; readonly bytes: number }[]
  readonly worktrees?: number
}

export type CodevalancheStorageReport = {
  readonly checkedAtMs: number
  readonly profilePath: string
  readonly totalBytes: number
  readonly partial: boolean
  readonly categories: readonly CodevalancheStorageCategory[]
  readonly disk: CodevalancheStorageDisk | null
}

type StorageFetch = (input: string, init?: Pick<RequestInit, "method" | "cache" | "signal">) => Promise<{ ok: boolean; json(): Promise<unknown> }>
const defaultFetch: StorageFetch = (input, init) => globalThis.fetch(input, { ...init, credentials: "same-origin" })
const defaultStorageSummaryFetch: StorageFetch = (input, init) => requestCodevalancheRoute(input, {
  ...init,
  credentials: "same-origin",
  timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
})

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0

function parseCodevalancheStorageDisk(value: unknown): CodevalancheStorageDisk | null {
  if (!value || typeof value !== "object") return null
  const disk = value as Record<string, unknown>
  if (!isCount(disk.freeBytes) || !isCount(disk.totalBytes)) return null
  return { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes, low: disk.low === true }
}

export function parseCodevalancheStorageReport(value: unknown): CodevalancheStorageReport | null {
  if (!value || typeof value !== "object") return null
  const body = value as Record<string, unknown>
  if (body.ok !== true || !Array.isArray(body.categories) || !isCount(body.totalBytes)) return null
  const known = new Set<string>(CODEVALANCHE_STORAGE_CATEGORIES)
  const categories: CodevalancheStorageCategory[] = []
  for (const raw of body.categories) {
    if (!raw || typeof raw !== "object") continue
    const row = raw as Record<string, unknown>
    if (typeof row.id !== "string" || !known.has(row.id) || !isCount(row.bytes)) continue
    const items = Array.isArray(row.items)
      ? row.items.flatMap((item) => {
          const entry = item as Record<string, unknown> | null
          return entry && typeof entry.name === "string" && isCount(entry.bytes) ? [{ name: entry.name, bytes: entry.bytes }] : []
        })
      : []
    categories.push({
      id: row.id as CodevalancheStorageCategoryId,
      bytes: row.bytes,
      itemCount: isCount(row.itemCount) ? row.itemCount : items.length,
      items,
      ...(isCount(row.worktrees) ? { worktrees: row.worktrees } : {}),
    })
  }
  categories.sort((a, b) => CODEVALANCHE_STORAGE_CATEGORIES.indexOf(a.id) - CODEVALANCHE_STORAGE_CATEGORIES.indexOf(b.id))
  return {
    checkedAtMs: isCount(body.checkedAtMs) ? body.checkedAtMs : 0,
    profilePath: typeof body.profilePath === "string" ? body.profilePath : "",
    totalBytes: body.totalBytes,
    partial: body.partial === true,
    categories,
    disk: parseCodevalancheStorageDisk(body.disk),
  }
}

/** The full measurement; `refresh` asks the shell to measure again now. */
export async function readCodevalancheStorage(
  options: { refresh?: boolean; signal?: AbortSignal } = {},
  fetchImpl: StorageFetch = defaultStorageSummaryFetch,
): Promise<CodevalancheStorageReport | null> {
  try {
    const { path, method } = codevalancheDesktopStorageRequests.GET()
    const response = await fetchImpl(options.refresh ? `${path}?refresh=1` : path, {
      method,
      cache: "no-store",
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!response.ok) return null
    return parseCodevalancheStorageReport(await response.json())
  } catch {
    return null
  }
}

/** Only the free space of the app's drive: cheap, for the warning's check. */
export async function readCodevalancheDiskSpace(fetchImpl: StorageFetch = defaultFetch): Promise<CodevalancheStorageDisk | null> {
  try {
    const { path, method } = codevalancheDesktopStorageRequests.GET()
    const response = await fetchImpl(`${path}?scope=disk`, { method, cache: "no-store" })
    if (!response.ok) return null
    const body = await response.json() as { ok?: unknown; disk?: unknown }
    return body?.ok === true ? parseCodevalancheStorageDisk(body.disk) : null
  } catch {
    return null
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
  if (!dismissed) return true
  if (disk.freeBytes < dismissed.freeBytes * WORSE_FACTOR) return true
  return nowMs - dismissed.atMs >= CODEVALANCHE_LOW_DISK_SNOOZE_MS
}

const DISMISSAL_KEY = "codevalanche.storage.lowDiskDismissed"

export function readCodevalancheLowDiskDismissal(storage: Pick<Storage, "getItem"> | null = safeLocalStorage()): CodevalancheLowDiskDismissal | null {
  try {
    const raw = storage?.getItem(DISMISSAL_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Record<string, unknown>
    return isCount(value.atMs) && isCount(value.freeBytes) ? { atMs: value.atMs, freeBytes: value.freeBytes } : null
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
