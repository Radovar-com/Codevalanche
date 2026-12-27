import {
  buildCodevalancheProviderConnectionUnavailable,
  deriveCodevalancheProviderConnectionStatusFromReadiness,
  isCodevalancheProviderConnectionStatus,
  type CodevalancheProviderConnectionStatus,
} from "../../ai/codevalancheProviderConnectionStatus.ts"
import {
  createDefaultCodevalancheDesktopSettings,
  listCodevalancheDesktopProviderReadiness,
  redactCodevalancheDesktopSettings,
  type CodevalancheDesktopProviderReadiness,
  type CodevalancheDesktopProviderReadyState,
  type CodevalancheDesktopSettings,
} from "../codevalancheDesktopSettings.ts"
import type {
  CodevalancheDesktopSettingsLoadSource,
  CodevalancheDesktopSettingsLoadState,
} from "../codevalancheDesktopSettingsLoader.ts"
import { studioRequestSignal } from "../../client-runtime/studioRequest.ts"
import { hasUnsupportedSettingsSchema, UNSUPPORTED_SETTINGS_SCHEMA } from "../codevalancheDesktopSettingsFileState.ts"
import { SETTINGS_JSON_INVALID } from "../../generated/contracts/wire-constants/wire-constants.ts"
import { mayRetrySettingsFileRead, publishSettingsReadIssue, waitForSettingsFile } from "./codevalancheDesktopSettingsReadIssue.ts"
import { rebaseSettingsValue } from "./codevalancheDesktopSettingsRebase.ts"
export {
  readObservedCodevalancheDesktopSettingsFileDamage, subscribeToCodevalancheDesktopSettingsFileDamage,
} from "./codevalancheDesktopSettingsReadIssue.ts"
import type { CodevalancheDesktopRuntimeInventory } from "../codevalancheDesktopRuntimeInventory.ts"
import { readCodevalancheDesktopRuntimeInventory } from "../codevalancheDesktopRuntimeInventoryClient.ts"
import {
  beginCodevalancheSessionBoundRequest,
  getCodevalancheSessionSnapshot,
  mayCodevalancheSessionBoundRequestPublish,
} from "../../codevalanche/session/codevalancheSessionStore.ts"
import { isConfigurationObject, NativeSettings, restoreSettingsAction } from "../../generated/contracts/workspace-routes/studio-configuration.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

export type CodevalancheDesktopSettingsFetch = (
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
    cache?: RequestCache
    signal?: AbortSignal
    // N26 (13 Oct 2026): lets a read issued during the boot yield its connection.
    priority?: RequestPriority
  },
) => Promise<{
  ok: boolean
  status?: number
  statusText?: string
  json(): Promise<unknown>
}>

export type CodevalancheDesktopSettingsClientResult = {
  readonly ok: boolean
  readonly settings: CodevalancheDesktopSettings
  readonly providerReadiness: readonly CodevalancheDesktopProviderReadiness[]
  readonly source: CodevalancheDesktopSettingsLoadSource
  readonly settingsPath: string | null
  readonly writable: boolean
  readonly error: string | null
  /**
   * The compare-and-set token for the document this result describes. Kept
   * so a caller can rebase after a conflict; the client also tracks it
   * itself so an unchanged caller still writes safely.
   */
  readonly revision: string | null
  /** Canonical presentation truth shared with Installed CLIs and the picker. */
  readonly runtimeInventory?: CodevalancheDesktopRuntimeInventory | null
  /**
   * True when the server had no runtime observation in hand and refused to
   * produce one for a preference read (Lot 4 / 4A.1). It is NOT "there are no
   * providers": the dialog reads the inventory from its own route and merges it
   * in, while General/Appearance/Terminal are already editable.
   */
  readonly runtimeInventoryPending?: boolean
  /** The desktop shell reports that another application holds the Quick Ask shortcut. */
  readonly quickAskShortcutHeld?: boolean
  /**
   * Why the server's document is what it is. `invalid_file` is the one state
   * the user can repair from the UI (B4): see `isCodevalancheDesktopSettingsFileDamaged`.
   */
  readonly loadState?: CodevalancheDesktopSettingsLoadState | null
  /** Set only by a damaged-file restore: the kept copy's file name. */
  readonly backupFileName?: string | null
}

const FALLBACK_SETTINGS = createDefaultCodevalancheDesktopSettings()
const CODEVALANCHE_DESKTOP_SETTINGS_LOAD_STATES: ReadonlySet<string> = new Set([
  "file", "defaults_unprobed", "missing_file", "invalid_file", "read_failed",
] satisfies readonly CodevalancheDesktopSettingsLoadState[])

function knownLoadState(value: unknown): value is CodevalancheDesktopSettingsLoadState {
  return typeof value === "string" && CODEVALANCHE_DESKTOP_SETTINGS_LOAD_STATES.has(value)
}

/** Only confirmed damage is repairable. Incompatible formats stay read-only. */
export function isCodevalancheDesktopSettingsFileDamaged(
  result: Pick<CodevalancheDesktopSettingsClientResult, "loadState"> | null | undefined,
): boolean {
  return result?.loadState === "invalid_file"
}

/**
 * Whether a finished Settings read deserves the red "That didn't work" line.
 * A damaged file has its own notice; a file nobody has written yet is not a
 * failure at all (check 1.1.56, 11 Nov 2026: a new, empty profile opened Your
 * AIs on a red error), the same rule the Setup guide already follows. The
 * read stays not-ok and not writable: only what the screen says changes.
 */
export function shouldShowCodevalancheDesktopSettingsReadError(
  result: Pick<CodevalancheDesktopSettingsClientResult, "ok" | "error" | "loadState"> | null | undefined,
): boolean {
  if (!result || result.ok || !result.error) return false
  if (isCodevalancheDesktopSettingsFileDamaged(result)) return false
  return !(result.loadState === "missing_file" && result.error === "settings_file_missing")
}

let nextDamageRequestSequence = 0
let lastPublishedDamageObservationSequence = 0

type SettingsDamageObservationTicket = {
  readonly sequence: number
  readonly publishedAtDispatch: number
}

function beginSettingsDamageObservation(): SettingsDamageObservationTicket {
  return {
    sequence: ++nextDamageRequestSequence,
    publishedAtDispatch: lastPublishedDamageObservationSequence,
  }
}

function observeCodevalancheDesktopSettingsFileDamage(
  result: CodevalancheDesktopSettingsClientResult,
  ticket: SettingsDamageObservationTicket,
  writeReceipt = false,
): void {
  // Only a document the server actually described may move the flag: a
  // timeout or a cancelled read says nothing about the file.
  if (result.loadState === undefined || result.loadState === null) return
  if (ticket.sequence <= lastPublishedDamageObservationSequence) return
  if (writeReceipt && ticket.publishedAtDispatch !== lastPublishedDamageObservationSequence) return
  // A validated observation fences older receipts even when the flag is the
  // same. A fallback document's CAS revision is not its load-state identity.
  lastPublishedDamageObservationSequence = ticket.sequence
  publishSettingsReadIssue(result)
}

/**
 * The user's "Restore defaults" for a damaged settings.json. The server keeps
 * the damaged file beside the new one and refuses unless the file is still
 * damaged when it looks again, so a stale banner cannot reset good settings.
 */
export async function restoreCodevalancheDesktopDamagedSettings(
  fetchImpl: CodevalancheDesktopSettingsFetch = fetch,
  options: { readonly deadlineMs?: number } = {},
): Promise<CodevalancheDesktopSettingsClientResult> {
  const ticket = typeof window === "undefined" ? null : beginCodevalancheSessionBoundRequest()
  settingsReadEpoch += 1
  const damageTicket = beginSettingsDamageObservation()
  try {
    const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/settings"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: restoreSettingsAction }),
      signal: studioRequestSignal(options.deadlineMs ?? CODEVALANCHE_DESKTOP_SETTINGS_WRITE_DEADLINE_MS),
    })
    const result = await parseCodevalancheDesktopSettingsClientResponse(response)
    if (ticket && !mayCodevalancheSessionBoundRequestPublish(ticket)) {
      return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
    }
    if (result.ok && (result.loadState !== "file" || result.source !== "file"
      || !/^settings\.json\.corrupt-[\w-]+$/u.test(result.backupFileName ?? ""))) {
      return fallbackCodevalancheDesktopSettingsClientResult("settings_restore_unconfirmed")
    }
    if (damageTicket.publishedAtDispatch === lastPublishedDamageObservationSequence) rememberCodevalancheDesktopSettingsRevision(result)
    observeCodevalancheDesktopSettingsFileDamage(result, damageTicket, true)
    return result
  } catch (error) {
    return fallbackCodevalancheDesktopSettingsClientResult(describeFetchFailure(error))
  } finally {
    settingsReadEpoch += 1
  }
}

/**
 * How long one Settings read may take before it is given up on.
 *
 * The installed app was seen with the Settings dialog stuck on "loading" —
 * result null, error null — with no request in flight at the socket level:
 * a read whose connection through the shell's proxy had died without the
 * WebView ever settling the promise. A fetch with no deadline turns that
 * into a dialog that never opens. The server answers this route in well
 * under a second, so a generous deadline costs nothing when things work
 * and gives the user an error with a Retry when they do not.
 */
const CODEVALANCHE_DESKTOP_SETTINGS_READ_DEADLINE_MS = 20_000
const CODEVALANCHE_DESKTOP_SETTINGS_WRITE_DEADLINE_MS = 30_000
const CODEVALANCHE_DESKTOP_SETTINGS_TIMEOUT_ERROR = "settings_request_timed_out"
export const CODEVALANCHE_DESKTOP_SETTINGS_REVISION_HEADER = "x-codevalanche-settings-revision"
export const CODEVALANCHE_DESKTOP_SETTINGS_REVISION_CONFLICT = "settings_revision_conflict"

/**
 * The last document revision THIS renderer observed.
 *
 * A whole-document PUT with no statement of what it is writing over is how
 * a second window silently restored a preference the first one had just
 * changed. Tracking it here means every existing caller writes with a
 * compare-and-set without changing a single call site, and two windows are
 * two module instances, so their revisions diverge exactly when their views
 * of the document do.
 */
let observedSettingsRevision: string | null = null
/** The documents this window saw, by revision, so a conflict can tell which keys a save really changed. */
const observedSettingsDocuments = new Map<string, Record<string, unknown>>()
let settingsReadEpoch = 0
let settingsReadFlights = new WeakMap<CodevalancheDesktopSettingsFetch, Map<string, Promise<CodevalancheDesktopSettingsClientResult>>>()

/** Test-only: forget the tracked revision so cases do not leak into each other. */
export function resetCodevalancheDesktopSettingsRevisionForTesting(): void {
  observedSettingsRevision = null
  observedSettingsDocuments.clear()
  settingsReadEpoch += 1
  settingsReadFlights = new WeakMap()
}


function describeFetchFailure(error: unknown): string {
  if (error instanceof Error) {
    return error.name === "TimeoutError" || error.name === "AbortError"
      ? CODEVALANCHE_DESKTOP_SETTINGS_TIMEOUT_ERROR
      : error.message
  }
  return "fetch_failed"
}

export async function fetchCodevalancheDesktopSettings(
  fetchImpl: CodevalancheDesktopSettingsFetch = fetch,
  options: { readonly deadlineMs?: number; readonly attempts?: number; readonly signal?: AbortSignal } = {},
): Promise<CodevalancheDesktopSettingsClientResult> {
  const session = typeof window === "undefined" ? null : getCodevalancheSessionSnapshot()
  // Guest reads also belong to a generation: a login while their body is
  // pending must not let that old reply replace the signed-in CAS revision.
  const ticket = typeof window === "undefined" ? null : beginCodevalancheSessionBoundRequest()
  const epoch = settingsReadEpoch
  const damageTicket = beginSettingsDamageObservation()
  // Bootstrap consumers without an owner signal share only their in-flight
  // read, never a retained document. Unknown identities, SSR, custom deadlines
  // and independently cancellable owners retain their dedicated request.
  const mayShare = ticket && session?.authorized && session.session && !options.signal && options.deadlineMs === undefined && options.attempts === undefined
  let operation: Promise<CodevalancheDesktopSettingsClientResult>
  if (mayShare) {
    let flights = settingsReadFlights.get(fetchImpl)
    if (!flights) { flights = new Map(); settingsReadFlights.set(fetchImpl, flights) }
    const key = JSON.stringify([ticket.generation, session!.session!.tenantId, session!.session!.userId, epoch])
    operation = flights.get(key) ?? readCodevalancheDesktopSettings(fetchImpl, options)
    if (!flights.has(key)) {
      flights.set(key, operation)
      const ownedFlights = flights
      const settled = () => { if (ownedFlights.get(key) === operation) ownedFlights.delete(key) }
      void operation.then(settled, settled)
    }
  } else operation = readCodevalancheDesktopSettings(fetchImpl, options)
  const result = await operation
  if (options.signal?.aborted || (ticket && !mayCodevalancheSessionBoundRequestPublish(ticket))) {
    return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
  }
  // A PUT began or answered after this read: its older revision must not move
  // the renderer's CAS token backwards. The explicit result still describes
  // its own read; ordered consumers already fence publication after a save.
  // If no write ever returned a revision, retain the only observed token as
  // a conservative CAS constraint rather than silently making a blind PUT.
  const answer = epoch === settingsReadEpoch || observedSettingsRevision === null
    ? rememberCodevalancheDesktopSettingsRevision(result) : result
  rememberCodevalancheDesktopSettingsDocument(result)
  if (epoch === settingsReadEpoch) observeCodevalancheDesktopSettingsFileDamage(result, damageTicket)
  return mayShare ? structuredClone(answer) : answer
}

async function readCodevalancheDesktopSettings(
  fetchImpl: CodevalancheDesktopSettingsFetch,
  options: { readonly deadlineMs?: number; readonly attempts?: number; readonly signal?: AbortSignal },
): Promise<CodevalancheDesktopSettingsClientResult> {
  const deadlineMs = options.deadlineMs ?? CODEVALANCHE_DESKTOP_SETTINGS_READ_DEADLINE_MS
  // A read is idempotent, so a connection that died is retried once before
  // the failure is shown; a server that is genuinely refusing is not retried.
  const attempts = Math.max(1, options.attempts ?? 2)
  let lastFailure = "fetch_failed"
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
    const controller = new AbortController()
    const cancel = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener("abort", cancel, { once: true })
    const deadline = setTimeout(() => controller.abort(new DOMException("Settings read deadline", "TimeoutError")), deadlineMs)
    try {
      const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/settings"), {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      })
      const result = await parseCodevalancheDesktopSettingsClientResponse(response, "read")
      // A closed dialog (or previous identity) must not update the renderer's
      // revision even if the response body won the race with cancellation.
      if (options.signal?.aborted) return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
      if (response.ok && attempt < attempts && mayRetrySettingsFileRead(result)) {
        await waitForSettingsFile(controller.signal)
        continue
      }
      return result
    } catch (error) {
      if (options.signal?.aborted) return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
      lastFailure = describeFetchFailure(error)
    } finally {
      clearTimeout(deadline)
      options.signal?.removeEventListener("abort", cancel)
    }
  }
  return fallbackCodevalancheDesktopSettingsClientResult(lastFailure)
}

export async function saveCodevalancheDesktopSettings(
  settings: CodevalancheDesktopSettings,
  fetchImpl: CodevalancheDesktopSettingsFetch = fetch,
  options: { readonly deadlineMs?: number; readonly attempts?: number; readonly expectedRevision?: string | null } = {},
): Promise<CodevalancheDesktopSettingsClientResult> {
  const ticket = typeof window === "undefined" ? null : beginCodevalancheSessionBoundRequest()
  settingsReadEpoch += 1
  try {
    return await writeCodevalancheDesktopSettings(settings, fetchImpl, options, ticket)
  } finally {
    // Even an unconfirmed write may already be committed. A GET that started
    // before that outcome must not answer a new caller after it settled.
    settingsReadEpoch += 1
  }
}

async function writeCodevalancheDesktopSettings(
  settings: CodevalancheDesktopSettings,
  fetchImpl: CodevalancheDesktopSettingsFetch,
  options: { readonly deadlineMs?: number; readonly attempts?: number; readonly expectedRevision?: string | null; readonly rebased?: boolean },
  ticket: ReturnType<typeof beginCodevalancheSessionBoundRequest> | null,
): Promise<CodevalancheDesktopSettingsClientResult> {
  const deadlineMs = options.deadlineMs ?? CODEVALANCHE_DESKTOP_SETTINGS_WRITE_DEADLINE_MS
  const observedBeforeWrite = observedSettingsRevision
  const revision = options.expectedRevision === undefined ? observedSettingsRevision : options.expectedRevision
  const intended = redactCodevalancheDesktopSettings(settings)
  const body = JSON.stringify(intended)
  // Key order is not part of the intent, and the authority round-trips the
  // document through its own writer, so the comparison used to recognise this
  // call's own applied write is made on a canonical spelling of it.
  const canonicalBody = canonicalCodevalancheDesktopSettingsDocument(intended)
  // PUT replaces one whole settings document with the same redacted payload on
  // every attempt, so replaying it once is idempotent even when the first
  // connection died after the atomic write reached disk.
  const attempts = Math.max(1, options.attempts ?? 2)
  let lastFailure = "settings_request_failed_without_error_details"
  /**
   * True once this call has put a PUT on the wire whose outcome it never saw.
   *
   * It is the identity of the mutation this call is allowed to claim. Without
   * it, a conflict whose current document happens to equal the intended one
   * would be reported as applied even though nothing here wrote it — see the
   * case "a conflict with no dispatched write of this call's own".
   */
  let dispatchedWriteWithUnknownOutcome = false
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // An accepted write may still finish, but its previous identity may not
    // publish the reply or submit a retry under the next account's session.
    if (ticket && !mayCodevalancheSessionBoundRequestPublish(ticket)) {
      return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
    }
    const damageTicket = beginSettingsDamageObservation()
    try {
      const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/settings"), {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          // Compare-and-set. Absent on a caller that never read, which keeps
          // the pre-CAS behaviour rather than refusing a first write.
          ...(revision
            ? { [CODEVALANCHE_DESKTOP_SETTINGS_REVISION_HEADER]: revision }
            : {}),
        },
        body,
        signal: studioRequestSignal(deadlineMs),
      })
      const parsed = await parseCodevalancheDesktopSettingsClientResponse(response)
      if (ticket && !mayCodevalancheSessionBoundRequestPublish(ticket)) {
        return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
      }
      settingsReadEpoch += 1
      // A GET or another writer may already have observed a document beyond
      // this write's base while its committed receipt was delayed. Return the
      // receipt's true outcome, but do not roll that newer CAS memo backwards.
      // A concurrent read of the base itself still lets this receipt advance it.
      const mayRememberReceipt = observedSettingsRevision === null
        || observedSettingsRevision === observedBeforeWrite
        || observedSettingsRevision === revision
      const result = mayRememberReceipt
        ? rememberCodevalancheDesktopSettingsRevision(parsed)
        : parsed
      if (mayRememberReceipt) observeCodevalancheDesktopSettingsFileDamage(result, damageTicket, true)
      // A conflict is NOT retried: replaying the same whole document is exactly
      // the write that lost the other window's field. Re-read so the caller
      // gets the current document to rebase onto, and report the conflict.
      if (!result.ok && result.error === CODEVALANCHE_DESKTOP_SETTINGS_REVISION_CONFLICT) {
        const current = await fetchCodevalancheDesktopSettings(fetchImpl, { deadlineMs, attempts: 1 })
        if (ticket && !mayCodevalancheSessionBoundRequestPublish(ticket)) {
          return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
        }
        // RECONCILIATION, not a retry. This call already dispatched a write it
        // never got an answer to. If the document now on disk IS the document
        // that write carried, then that write is what put it there: the server
        // refused the replay's stale token exactly because the first attempt
        // had already moved the revision forward. Reporting failure here is how
        // a preference took effect on disk while the dialog said it had not.
        //
        // A DIFFERENT document means another author won; that stays a conflict,
        // and the caller is handed the current document to rebase onto. Nothing
        // is resent: the storage lock, atomic write and CAS are untouched.
        if (dispatchedWriteWithUnknownOutcome && current.ok
          && canonicalCodevalancheDesktopSettingsDocument(current.settings) === canonicalBody) {
          return { ...current, ok: true, error: null }
        }
        // Last write wins per value: the file changed since this window read it
        // (another window, or an answer remembered for a site), so apply only the
        // values THIS save changed onto the latest document and write that. No
        // failure message for a plain overlap. Without the document this save
        // started from, its changes are unknown: that stays a conflict.
        const base = revision ? observedSettingsDocuments.get(revision) : undefined
        if (current.ok && current.revision && !options.rebased && base) {
          return writeCodevalancheDesktopSettings(
            rebaseSettingsValue(base, intended, current.settings) as CodevalancheDesktopSettings,
            fetchImpl,
            { ...options, expectedRevision: current.revision, rebased: true },
            ticket,
          )
        }
        return {
          ...(current.ok ? current : result),
          ok: false,
          error: CODEVALANCHE_DESKTOP_SETTINGS_REVISION_CONFLICT,
          revision: current.ok ? current.revision : result.revision,
        }
      }
      if (result.ok || attempt === attempts || !shouldRetrySettingsWriteResponse(response)) {
        return result
      }
      // A retryable rejection is not proof the write was refused: a gateway can
      // fail the reply of a request the authority already committed.
      dispatchedWriteWithUnknownOutcome = true
      lastFailure = result.error ?? lastFailure
    } catch (error) {
      if (ticket && !mayCodevalancheSessionBoundRequestPublish(ticket)) {
        return fallbackCodevalancheDesktopSettingsClientResult("settings_request_cancelled")
      }
      dispatchedWriteWithUnknownOutcome = true
      lastFailure = describeFetchFailure(error)
    }
  }
  return fallbackCodevalancheDesktopSettingsClientResult(lastFailure)
}

/**
 * One settings document, spelled the same way whoever built it.
 *
 * Only used to decide whether a document is byte-for-byte the intent a lost
 * acknowledgement left unresolved. It never changes what is sent or stored.
 */
function canonicalCodevalancheDesktopSettingsDocument(value: unknown): string {
  const canonical = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(canonical)
    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>
      const sorted: Record<string, unknown> = {}
      for (const key of Object.keys(record).sort()) {
        if (record[key] === undefined) continue
        sorted[key] = canonical(record[key])
      }
      return sorted
    }
    return node
  }
  return JSON.stringify(canonical(value))
}

async function parseCodevalancheDesktopSettingsClientResponse(
  response: Awaited<ReturnType<CodevalancheDesktopSettingsFetch>>,
  operation: "read" | "write" = "write",
): Promise<CodevalancheDesktopSettingsClientResult> {
  const rawPayload = await response.json().catch(() => null)
  const native = NativeSettings.safeParse(rawPayload)
  // Older hosts and the short POST rejection lack the full native envelope.
  // Read each legacy field through its existing guard, including the damage signal.
  const legacy = isConfigurationObject(rawPayload) ? rawPayload : null
  const payload = native.success ? native.data : legacy
  const unsupported = hasUnsupportedSettingsSchema(payload?.settings)
    || payload?.error === UNSUPPORTED_SETTINGS_SCHEMA
    || payload?.loadError === UNSUPPORTED_SETTINGS_SCHEMA
  const document = unsupported ? null : normalizeSettings(payload?.settings)
  const settings = document ?? FALLBACK_SETTINGS
  // On a read the engine names an unreadable document by code; its English text is only for the log.
  const payloadError = operation === "read" && payload?.loadError === SETTINGS_JSON_INVALID
    ? SETTINGS_JSON_INVALID : firstNonEmptyText(payload?.error, legacy?.message)
  // A GET can return HTTP 200 with `ok: true` while the declared Desktop
  // Settings authority is unreadable. The server carries that state in
  // `error`; treating it as a writable success would let an auth callback
  // overwrite corrupt/unreadable Settings with fallback defaults.
  // Only a write conflict or validation refusal may describe the current
  // document on a non-success status. A failed GET cannot establish damage.
  const described = response.ok || (operation === "write" && (response.status === 409 || response.status === 400))
  const readFailed = unsupported || payloadError === "settings_file_read_failed" || payloadError === "settings_document_invalid"
  const reportedState = described && document && knownLoadState(payload?.loadState)
    ? payload.loadState : null
  const loadState = readFailed ? "read_failed" : reportedState
  const unreadable = loadState === "invalid_file" || loadState === "read_failed"
  const ok = response.ok && payload !== null && document !== null && payload.ok !== false && payloadError === null && !unreadable
  const result: CodevalancheDesktopSettingsClientResult = {
    ok,
    loadState,
    ...(typeof payload?.backupFileName === "string" && payload.backupFileName.trim()
      ? { backupFileName: payload.backupFileName } : {}),
    settings,
    providerReadiness: normalizeProviderReadiness(document ? payload?.providerReadiness : undefined, settings),
    source: document && payload?.source === "file" ? "file" : "default",
    settingsPath: typeof payload?.settingsPath === "string" && payload.settingsPath.trim() ? payload.settingsPath : null,
    writable: ok && payload?.writable === true,
    error: unsupported ? UNSUPPORTED_SETTINGS_SCHEMA : ok ? null : payloadError ?? (response.ok && payload && !document
      ? "settings_response_invalid_settings" : describeSettingsResponseFailure(response, payload === null)),
    revision: document && typeof payload?.revision === "string" && payload.revision.trim() ? payload.revision : null,
    runtimeInventory: document ? normalizeRuntimeInventory(payload?.runtimeInventory) : null,
    ...(document && payload?.quickAskShortcutHeld === true ? { quickAskShortcutHeld: true } : {}),
    // Fail-closed: anything other than an explicit `false` from a server that
    // sent no inventory means the evidence is still owed. An older server that
    // does not know the field and DID send an inventory reads as not pending.
    runtimeInventoryPending: document
      ? payload?.runtimeInventoryPending === true
        || (payload?.runtimeInventoryPending !== false && normalizeRuntimeInventory(payload?.runtimeInventory) === null)
      : false,
  }
  return result
}

function rememberCodevalancheDesktopSettingsRevision(
  result: CodevalancheDesktopSettingsClientResult,
): CodevalancheDesktopSettingsClientResult {
  // Callers establish freshness first. A conflict also carries a document
  // revision, which is retained for an explicit, CAS-checked rebase.
  if (result.revision) {
    observedSettingsRevision = result.revision
    rememberCodevalancheDesktopSettingsDocument(result)
  }
  return result
}

/** A caller may save from a read that did not move the revision, so its document is kept either way. */
function rememberCodevalancheDesktopSettingsDocument(result: CodevalancheDesktopSettingsClientResult): void {
  if (!result.revision || !result.ok || !result.settings) return
  observedSettingsDocuments.set(result.revision, result.settings as unknown as Record<string, unknown>)
  if (observedSettingsDocuments.size > 8) observedSettingsDocuments.delete(observedSettingsDocuments.keys().next().value as string)
}

function shouldRetrySettingsWriteResponse(
  response: Awaited<ReturnType<CodevalancheDesktopSettingsFetch>>,
): boolean {
  if (response.ok) return false
  if (typeof response.status !== "number") return true
  return response.status === 408 || response.status === 429 || response.status >= 500
}

function firstNonEmptyText(...values: readonly unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return null
}

function describeSettingsResponseFailure(
  response: Awaited<ReturnType<CodevalancheDesktopSettingsFetch>>,
  invalidPayload: boolean,
): string {
  const status = typeof response.status === "number" && Number.isFinite(response.status)
    ? Math.trunc(response.status)
    : null
  const statusText = typeof response.statusText === "string"
    ? response.statusText.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 80)
    : ""
  if (status !== null) {
    const suffix = statusText ? `_${statusText}` : ""
    if (invalidPayload && response.ok) return `settings_response_invalid_json_http_${status}${suffix}`
    if (response.ok) return `settings_request_rejected_http_${status}${suffix}`
    return `settings_request_failed_http_${status}${suffix}`
  }
  return invalidPayload
    ? "settings_response_invalid_json"
    : "settings_request_rejected_without_error_details"
}

function normalizeRuntimeInventory(value: unknown): CodevalancheDesktopRuntimeInventory | null {
  return readCodevalancheDesktopRuntimeInventory(value)
}

function normalizeSettings(value: unknown): CodevalancheDesktopSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const candidate = value as Partial<CodevalancheDesktopSettings>
  if (typeof candidate.schemaVersion !== "string" || !Array.isArray(candidate.providers)) {
    return null
  }
  return redactCodevalancheDesktopSettings(candidate as CodevalancheDesktopSettings)
}

const CODEVALANCHE_DESKTOP_PROVIDER_READINESS_STATUSES: ReadonlySet<string> = new Set([
  "ready",
  "disabled",
  "missing_secret",
  "not_signed_in",
  "unavailable",
  "mode_excluded",
  "unknown_provider",
])

/**
 * Rebuilds each readiness row field by field, which is exactly why the typed
 * `connection` union used to die here: a field this function did not name was
 * silently dropped, so the shipped Studio never saw the union its producers
 * emit and always fell back to the legacy label. `connection` is now carried,
 * and it is carried FAIL-CLOSED:
 *
 * - valid union naming this provider -> carried through verbatim
 * - present but malformed, or naming another provider -> `unavailable` with a
 *   contract-violation code, never dropped and never trusted
 * - absent -> derived from the legacy status, so `connection` is ALWAYS present
 *   downstream and consumers never need a cheerful legacy default
 *
 * A legacy `status` word this build does not know is also normalized to
 * `unavailable`, so a foreign vocabulary cannot arrive at the UI as a grant.
 */
function normalizeProviderReadiness(
  value: unknown,
  settings: CodevalancheDesktopSettings,
): readonly CodevalancheDesktopProviderReadiness[] {
  if (!Array.isArray(value)) return listCodevalancheDesktopProviderReadiness(settings)
  return value
    .filter((entry): entry is CodevalancheDesktopProviderReadiness => Boolean(entry && typeof entry === "object"))
    .map((entry) => {
      const providerId = String(entry.providerId || "")
      const status = normalizeReadinessStatus(entry.status)
      const message = String(entry.message || "")
      const authMode = normalizeAuthMode((entry as Partial<CodevalancheDesktopProviderReadiness>).authMode)
      const modelOptions = normalizeProviderModelOptions((entry as Partial<CodevalancheDesktopProviderReadiness>).modelOptions)
      return {
        providerId,
        label: String(entry.label || entry.providerId || ""),
        status,
        isLocal: entry.isLocal === true,
        requiresSecret: entry.requiresSecret === true,
        message,
        authMode,
        connection: normalizeProviderConnection(
          (entry as Partial<CodevalancheDesktopProviderReadiness>).connection,
          { providerId, status, message, authMode },
        ),
        ...(modelOptions ? { modelOptions } : {}),
      }
    })
}

/** W7-MODELS: the server's catalog-aware model list for a row; anything malformed is dropped (the built-in list answers). */
function normalizeProviderModelOptions(value: unknown): CodevalancheDesktopProviderReadiness["modelOptions"] {
  if (!Array.isArray(value) || value.length > 2_000) return undefined
  const options: { readonly id: string; readonly label: string }[] = []
  for (const option of value) {
    if (!option || typeof option !== "object") return undefined
    const { id, label } = option as Record<string, unknown>
    if (typeof id !== "string" || !id.trim() || id.length > 200 || typeof label !== "string" || label.length > 200) return undefined
    options.push({ id, label })
  }
  return options
}

function normalizeProviderConnection(
  value: unknown,
  row: {
    readonly providerId: string
    readonly status: CodevalancheDesktopProviderReadyState
    readonly message: string
    readonly authMode: CodevalancheDesktopProviderReadiness["authMode"]
  },
): CodevalancheProviderConnectionStatus {
  if (value !== undefined && value !== null) {
    if (!isCodevalancheProviderConnectionStatus(value)) {
      return buildCodevalancheProviderConnectionUnavailable({
        providerId: row.providerId,
        code: "connection_contract_violation",
        message: "The settings API sent a provider connection status this build cannot read.",
      })
    }
    if (value.providerId !== row.providerId) {
      return buildCodevalancheProviderConnectionUnavailable({
        providerId: row.providerId,
        code: "connection_provider_mismatch",
        message: `The settings API attached a connection status for "${value.providerId}" to the "${row.providerId}" row.`,
      })
    }
  }
  // The derive lets an attached union deny beyond the legacy status but never
  // grant beyond it, and turns an absent union into the legacy status's own arm.
  return deriveCodevalancheProviderConnectionStatusFromReadiness({
    providerId: row.providerId,
    status: row.status,
    message: row.message,
    authMode: row.authMode ?? null,
    ...(value === undefined || value === null
      ? {}
      : { connection: value as CodevalancheProviderConnectionStatus }),
  })
}

function normalizeReadinessStatus(value: unknown): CodevalancheDesktopProviderReadyState {
  return typeof value === "string" && CODEVALANCHE_DESKTOP_PROVIDER_READINESS_STATUSES.has(value)
    ? value as CodevalancheDesktopProviderReadyState
    : "unavailable"
}

function normalizeAuthMode(value: unknown): CodevalancheDesktopProviderReadiness["authMode"] {
  if (value === "chatgpt" || value === "api_key" || value === "unknown") return value
  return null
}

function fallbackCodevalancheDesktopSettingsClientResult(error: string): CodevalancheDesktopSettingsClientResult {
  return {
    ok: false,
    settings: FALLBACK_SETTINGS,
    providerReadiness: listCodevalancheDesktopProviderReadiness(FALLBACK_SETTINGS),
    source: "default",
    settingsPath: null,
    writable: false,
    error,
    revision: null,
  }
}
