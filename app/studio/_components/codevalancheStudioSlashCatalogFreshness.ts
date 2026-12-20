import type { CodevalancheDesktopHarnessCommand, CodevalancheDesktopHarnessCommands } from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"

/**
 * QSV-03a. How long a catalog the composer already received answers explicit openings
 * without a new request. It equals the server's native/pinned cache window, so the first
 * request after it reaches a server that revalidates instead of replaying its own copy.
 *
 * The age is the LOCAL receive time. `observedAt` is the server's clock and is allowed to
 * be historical (fixtures, replayed answers): deciding by it would make every opening look
 * expired and ask again each time.
 */
const CODEVALANCHE_STUDIO_SLASH_CATALOG_FRESH_MS = 30_000

export type CodevalancheStudioSlashCatalogEntry = {
  /** The authority the answer belongs to; a different binding never reuses it. */
  binding: string
  status: "loading" | CodevalancheDesktopHarnessCommands["status"]
  commands: CodevalancheDesktopHarnessCommand[]
  catalog?: CodevalancheDesktopHarnessCommands
  /** Local receive time of `catalog`; null once an event (source changed, run idle) expired it. */
  receivedAtMs?: number | null
}

export const EMPTY_CODEVALANCHE_STUDIO_SLASH_CATALOG_ENTRY: CodevalancheStudioSlashCatalogEntry = { binding: "", status: "loading", commands: [] }

/**
 * A local fallback made only of app controls while a native list was briefly busy or unverified.
 * It is not an answer to keep: the next explicit opening asks again. A STABLE local-only list
 * (no adapter exists) is an answer, and stays cached for the window.
 */
function isRetryableLocalSlashDiscovery(catalog: CodevalancheDesktopHarnessCommands): boolean {
  return catalog.status === "partial" && catalog.provenance.kind === "codevalanche-local"
    && !catalog.commands.some((command) => command.delivery?.kind === "native" || command.delivery?.kind === "prompt")
    && catalog.limitations.some((reason) => reason === "native-discovery-busy" || reason === "native-command-metadata-unavailable" || reason === "codex-runtime-source-unverified")
}

export function isSlashCatalogFresh(entry: CodevalancheStudioSlashCatalogEntry, binding: string, nowMs: number): boolean {
  if (entry.binding !== binding || !entry.catalog) return false
  if (entry.status !== "ready" && entry.status !== "partial" && entry.status !== "unsupported") return false
  if (isRetryableLocalSlashDiscovery(entry.catalog)) return false
  if (typeof entry.receivedAtMs !== "number" || !Number.isFinite(nowMs)) return false
  const age = nowMs - entry.receivedAtMs
  // A clock that moved backwards proves nothing about freshness.
  return age >= 0 && age < CODEVALANCHE_STUDIO_SLASH_CATALOG_FRESH_MS
}

/** What an explicit action does about the catalog: use the one held, join the one in flight, or make the single new request. */
export type CodevalancheStudioSlashCatalogDemand = "reuse" | "share" | "request"

export function decideSlashCatalogDemand(input: {
  entry: CodevalancheStudioSlashCatalogEntry
  binding: string
  /** Binding of the request currently in flight, if any. */
  pendingBinding: string | null
  nowMs: number
}): CodevalancheStudioSlashCatalogDemand {
  if (input.pendingBinding === input.binding) return "share"
  return isSlashCatalogFresh(input.entry, input.binding, input.nowMs) ? "reuse" : "request"
}
