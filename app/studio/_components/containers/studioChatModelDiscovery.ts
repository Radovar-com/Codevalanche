"use client"

import type {
  CodevalancheChatModelOption,
  CodevalancheChatModelsResponse,
  CodevalancheChatModelsStatus,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import type { StudioAction } from "@/app/studio/_state/studioReducer.ts"
import type { CodevalancheDesktopModelsAuthoritySnapshot } from "../../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"
import type {
  CodevalancheDesktopModelClientResult,
  CodevalancheDesktopModelsReadOptions,
} from "@/lib/desktop/codevalancheDesktopModelPickerClient.ts"
// Relative, not `@/`: the other imports here are type-only and erased, this one
// is a value the node test runner has to resolve without a bundler.
import { isCodevalancheDesktopProviderCatalogSettled } from "../../../../lib/desktop/codevalancheDesktopProviderCatalogResource.ts"
import { normalizeCodevalancheDesktopModelsSelectedModelId } from "../../../../lib/desktop/codevalancheDesktopModelsAnswerSelection.ts"
import { mergeCodevalancheStudioStoredOnlyModels } from "../codevalancheStudioChatModelsResponse.ts"
import { isRecord } from "../../../../lib/isRecord.ts"
import { CatalogRow, StudioModels } from "../../../../lib/generated/contracts/model-picker-display.ts"
import { STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS } from "../../../../lib/desktop/codevalancheDesktopModelDiscoveryRevalidation.ts"
export { STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS } from "../../../../lib/desktop/codevalancheDesktopModelDiscoveryRevalidation.ts"

type ModelDiscoveryAction =
  | Extract<StudioAction, { type: "chat/setModelDiscovery" }>
  | Extract<StudioAction, { type: "chat/setModelsStatus" }>
  | Extract<StudioAction, { type: "chat/adoptModelCatalogPresentation" }>

export type StudioChatModelDiscoveryLoadOptions = {
  readonly isCancelled?: () => boolean
  /**
   * Bypass every cache between the picker and the provider probes. Settings
   * changes pass this so a just-connected or just-removed provider is reflected
   * immediately instead of after the server's TTL window.
   */
  readonly fresh?: boolean
  /** Internal: this load is a follow-up poll after a `revalidating` answer. */
  readonly revalidationPoll?: boolean
  /** Internal: this load is a backoff retry after a transport failure. */
  readonly recoveryRetry?: boolean
}

type StudioChatModelDiscoverySuccess = Extract<StudioAction, { type: "chat/setModelDiscovery" }>
type SavedCatalog = NonNullable<StudioChatModelDiscoverySuccess["providerCatalogs"]>[number]

/**
 * The last successful authority answer, replayed on the next mount so switching
 * projects does not hold the composer at "Loading..." for the multi-second
 * provider probes.
 *
 * Desktop uses `localStorage` on purpose (owner instruction, 2026-09-03: model
 * list and selected model persist in the desktop profile). The packaged app's
 * webview keeps `localStorage` on disk in the profile directory, so this
 * survives a full app restart — a cold "fresh profile" launch still pays for
 * one real discovery (nothing is written yet), but every launch after that
 * paints the last known model list before the live provider/CLI probes below
 * answer. Web stays on `sessionStorage`, unchanged: it survives the container
 * remounts and in-app navigations that caused the original visible stall, but
 * clears when the tab session ends, matching the web bootstrap's own
 * lighter-weight contract.
 *
 * Both are absent under the node test runner, so dispatch-sequence pins keep
 * observing the uncached protocol.
 *
 * This is NOT the web-fallback bootstrap the desktop mode forbids: only an
 * answer the same authority produced earlier is replayed, with its original
 * status and default, and a live refetch always follows to correct it. A
 * fallback/empty answer is never stored - replaying a failure would mask
 * recovery and has no latency to hide.
 */
const STUDIO_CHAT_MODEL_DISCOVERY_CACHE_KEY_PREFIX = "codevalanche-studio:model-discovery:v3:"
// A refused storage removal must not revive that entry on the next mount.
const withdrawnReplayCaches = new Set<boolean>()

function withdrawStudioChatModelDiscoveryCache(desktop: boolean): void {
  withdrawnReplayCaches.add(desktop)
  try {
    resolveStudioChatModelDiscoveryCacheStorage(desktop)?.removeItem(
      `${STUDIO_CHAT_MODEL_DISCOVERY_CACHE_KEY_PREFIX}${desktop ? "desktop" : "web"}`,
    )
  } catch { /* Replay is best-effort; the in-process withdrawal still holds. */ }
}

function resolveStudioChatModelDiscoveryCacheStorage(desktopModeEnabled: boolean): Storage | undefined {
  return desktopModeEnabled ? globalThis.localStorage : globalThis.sessionStorage
}

export function readStudioChatModelDiscoveryCache(
  desktopModeEnabled: boolean,
): StudioChatModelDiscoverySuccess | null {
  if (withdrawnReplayCaches.has(desktopModeEnabled)) return null
  try {
    const raw = resolveStudioChatModelDiscoveryCacheStorage(desktopModeEnabled)?.getItem(
      `${STUDIO_CHAT_MODEL_DISCOVERY_CACHE_KEY_PREFIX}${desktopModeEnabled ? "desktop" : "web"}`,
    )
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.type !== "chat/setModelDiscovery" || !Array.isArray(parsed.models)
      || typeof parsed.defaultModelId !== "string" || (parsed.status !== "live" && parsed.status !== "mixed")) return null
    // One saved model that cannot be read is left out; the live answer behind this one brings it back.
    const models = parsed.models.filter((row): row is CodevalancheChatModelOption =>
      StudioModels.shape.models.element.safeParse(row).success)
    if (models.length === 0) return null
    const { type, status, defaultModelId } = parsed
    return {
      ...parsed, type, status, defaultModelId, models,
      fallbackReason: StudioModels.shape.fallbackReason.safeParse(parsed.fallbackReason).data ?? null,
      connections: Array.isArray(parsed.connections) ? parsed.connections : null,
      providerCatalogs: Array.isArray(parsed.providerCatalogs) ? parsed.providerCatalogs.filter((row): row is SavedCatalog => CatalogRow.safeParse(row).success) : null,
    }
  } catch {
    return null
  }
}

function storeStudioChatModelDiscoveryCache(
  desktopModeEnabled: boolean,
  action: StudioChatModelDiscoverySuccess,
): void {
  if (action.models.length === 0) return
  try {
    const storage = resolveStudioChatModelDiscoveryCacheStorage(desktopModeEnabled)
    storage?.setItem(
      `${STUDIO_CHAT_MODEL_DISCOVERY_CACHE_KEY_PREFIX}${desktopModeEnabled ? "desktop" : "web"}`,
      JSON.stringify(action),
    )
    if (storage) withdrawnReplayCaches.delete(desktopModeEnabled)
  } catch {
    // Quota or privacy-mode refusal: the cache is a latency bridge, not truth.
  }
}

export function resolveStudioChatBootstrapModels(input: {
  readonly desktopModeEnabled: boolean
  readonly webFallbackModels: readonly CodevalancheChatModelOption[]
  readonly webFallbackDefaultModelId: string
}): {
  readonly models: CodevalancheChatModelOption[]
  readonly selectedModelId: string
  /**
   * "loading" unless a cache hit seeded real models — in which case this
   * carries THAT answer's own status ("live"/"mixed", never "fallback": see
   * below). The reducer's `chatModelsStatus` gate is what decides whether the
   * picker paints a real model name or the generic "Select model" trigger, so
   * populating `models` without also carrying this would still render as
   * empty at first paint.
   */
  readonly status: CodevalancheChatModelsStatus
} {
  if (input.desktopModeEnabled) {
    // Packaged Desktop has a server-owned Settings/runtime authority, so the
    // static WEB fallback list is never shown here — that would be a false-
    // ready picker and could let a stale `auto` submission through.
    //
    // A cache hit is different: `readStudioChatModelDiscoveryCache` only ever
    // holds an answer THIS SAME desktop authority produced earlier in this
    // app session, with its original status and default id intact — never
    // "fallback" (`loadCodevalancheChatModels` only stores a non-fallback
    // desktop answer) — and `loadCodevalancheChatModels` always issues a live
    // refetch right behind it that corrects any drift. Reading it here too —
    // synchronously, at bootstrap, instead of one tick later inside that
    // effect — is what keeps the very first paint of a new task from showing
    // an empty "Select model" chip while the live discovery (a multi-second
    // provider/CLI probe) is still in flight.
    const cached = readStudioChatModelDiscoveryCache(true)
    if (cached && cached.models.length > 0) {
      return {
        models: [...cached.models],
        selectedModelId: cached.models.some((model) => model.id === cached.defaultModelId)
          ? (cached.defaultModelId ?? "")
          : "",
        status: cached.status,
      }
    }
    return { models: [], selectedModelId: "", status: "loading" }
  }
  return {
    models: [...input.webFallbackModels],
    selectedModelId: input.webFallbackDefaultModelId,
    status: input.webFallbackModels.length > 0 ? "live" : "loading",
  }
}

export type StudioChatModelDiscoveryInput = {
  readonly dispatch: (action: ModelDiscoveryAction) => void
  readonly readDesktopMode: () => { readonly enabled: boolean }
  readonly fetchDesktopModels: (
    options?: CodevalancheDesktopModelsReadOptions,
  ) => Promise<CodevalancheDesktopModelClientResult>
  /**
   * #34: the model the composer holds, read at each request. The host starts
   * its discovery at once when the answer it serves lacks it, and the follow-up
   * polls use the short ladder until it is there.
   */
  readonly readSelectedModelId?: () => string | null | undefined
  readonly fetchCodevalancheModels: () => Promise<CodevalancheChatModelsResponse>
  readonly fetchDesktopRuntimeModels: () => Promise<CodevalancheChatModelOption[]>
  readonly mergeModelsWithDesktopRuntimeModels: (
    baseModels: CodevalancheChatModelOption[],
    desktopRuntimeModels: CodevalancheChatModelOption[],
  ) => CodevalancheChatModelOption[]
  /** Test seam for the revalidation poll timer; defaults to setTimeout. */
  readonly scheduleRevalidationPoll?: (run: () => void, delayMs: number) => () => void
  /** Lane C8 test seam for the wake guard's clock; defaults to Date.now. */
  readonly now?: () => number
  /**
   * Drumul zilei (28 Nov 2026): is the window in front? A follow-up poll that
   * comes due while it is not does not ask; the next wake (focus, shown) asks
   * at once instead. Defaults to the document's own visibility and focus.
   */
  readonly readWindowInFront?: () => boolean
}

/** The window is in front: shown and focused. Outside a page (tests, server) it always is. */
function readStudioChatModelDiscoveryWindowInFront(): boolean {
  if (typeof document === "undefined") return true
  if (document.visibilityState === "hidden") return false
  return typeof document.hasFocus !== "function" || document.hasFocus()
}

/**
 * Lane C8: a WAKE (the window focused, shown, restored, back online) re-asks
 * for the model list only when the answer the picker holds is older than this.
 *
 * It is the host's own response-cache TTL
 * (`CODEVALANCHE_DESKTOP_MODELS_ROUTE_CACHE_TTL_MS`, 30 s): inside it the host
 * would answer from memory with the list the picker already shows, so the ask
 * was a request for nothing. Every alt-tab used to send one (raw `focus`), and
 * a resume that delivered focus + visibility sent two.
 */
export const STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS = 30_000

/**
 * THE LADDER FOR A PROVIDER THAT HAS NO VERDICT YET (P5).
 *
 * The host publishes the fast providers within ~200 ms of a cold request and the
 * slow provider's own verdict is due inside its 3 s probe timeout, so this is the
 * window the corrected list arrives in. Starts at 400 ms, backs off, and RESTS AT
 * 2 s — not at the flat 5 s the other case keeps, because at 5 s the recompute
 * that carried a slow-but-answering provider's models finished between two asks
 * and the full list reached the picker at 13 230 ms, later than the 9 281 ms the
 * blocking route took before this lane existed.
 *
 * The last value repeats for the remaining attempts. Bounded by the same attempt
 * count as before — at this ladder still over a minute of asking — and a focus
 * event, a settings change or a workspace change starts a real load that resets
 * it anyway. The provider's own 3 s timeout is what guarantees it settles.
 */
export const STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS = [400, 800, 1_200, 1_600, 2_000] as const
/**
 * The OTHER case, unchanged: the host served a stale answer and says it is
 * recomputing, with nothing said about any provider. That is the original
 * situation this poll was written for — an on-disk snapshot from the previous
 * launch being corrected by a sweep measured at 43-90 s — and asking every few
 * hundred milliseconds for a minute would be pointless traffic. It keeps the
 * flat cadence it always had.
 */

/**
 * How long to wait before asking again, given how many times this world has
 * already been asked and WHY it is being asked.
 *
 * TWO SITUATIONS, TWO EXPECTED LATENCIES, measured
 * (`_build/plan-20260912/p5/`):
 *
 * - A PROVIDER HAS NO VERDICT YET. Its own probe timeout is 3 s, so the host
 *   will know within seconds; and because the host serves the answer it has and
 *   recomputes behind it, the corrected list becomes visible on the read AFTER
 *   the recompute finishes. The ladder therefore starts at 400 ms and rests at
 *   2 s. Measured with a stub that answers after 2.4 s: at the old flat 5 s the
 *   provider's models reached the picker at 13 230 ms, later than the 9 281 ms
 *   the blocking route took before this lane existed — the ladder is what makes
 *   the full list arrive no later than it used to while the first runnable model
 *   arrives far earlier.
 * - THE HOST IS MERELY RECOMPUTING. Unbounded in principle and measured in tens
 *   of seconds. Flat 5 s, as before.
 * - #34: THE ANSWER LACKS THE SELECTED MODEL. Send cannot become ready until the
 *   recompute lands — which the host started at once for this reason — so the
 *   ladder, not the flat 5 s, decides how soon the composer sees it.
 */
export function resolveStudioChatModelDiscoveryRevalidationDelayMs(input: {
  /** How many polls this world has already had, 0 for the first. */
  readonly attempt: number
  readonly providerCatalogUnsettled: boolean
  readonly selectionMissing?: boolean
}): number {
  if (!input.providerCatalogUnsettled && input.selectionMissing !== true) {
    return STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS
  }
  const ladder = STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS
  const index = Math.min(Math.max(input.attempt, 0), ladder.length - 1)
  return ladder[index] ?? STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS
}

/** Does the host state a provider that has no verdict yet? */
export function studioChatModelDiscoveryHasUnsettledProvider(response: {
  readonly providerCatalogs?: readonly { readonly state: string }[] | null
}): boolean {
  const catalogs = response.providerCatalogs
  if (!Array.isArray(catalogs)) return false
  return catalogs.some((entry) => !isCodevalancheDesktopProviderCatalogSettled(entry.state))
}

/**
 * Does this answer still need to be asked about again? (P5)
 *
 * Two independent reasons, and either is enough:
 *
 * - `revalidating` — the host says it is recomputing behind what it served.
 *   Since P5 the host also sets it for an answer it has declared incomplete, so
 *   on a current host this alone is sufficient.
 * - a provider state that is not settled — read directly, so a host that
 *   publishes `providerCatalogs` without having learned to set `revalidating`
 *   for them is still polled until every provider has a verdict. An unknown
 *   state word counts as settled, so a future state cannot poll forever.
 */
export function studioChatModelDiscoveryAnswerNeedsRevalidation(response: {
  readonly revalidating?: boolean
  readonly providerCatalogs?: readonly { readonly state: string }[] | null
}): boolean {
  return response.revalidating === true || studioChatModelDiscoveryHasUnsettledProvider(response)
}

/**
 * The model the composer holds lives on a local server (LM Studio, vLLM...) that
 * did not answer, so the list came without it. The host rests on that answer: it
 * has no reason to repeat a read for a server the person may never start. This
 * conversation has one. Without asking again its model stayed "no longer in the
 * model list" and Send stayed refused after the server was back.
 */
function studioChatModelDiscoverySelectionAwaitsServer(response: {
  readonly models?: readonly { readonly id: string }[] | null
  readonly providerCatalogs?: readonly { readonly providerId: string; readonly error?: string | null }[] | null
}, selectedModelId: string | null): boolean {
  if (selectedModelId === null || response.models?.some((model) => model.id === selectedModelId)) return false
  return response.providerCatalogs?.some((entry) =>
    Boolean(entry.error) && selectedModelId.startsWith(`${entry.providerId}:`)) === true
}

/**
 * A transport failure (a non-ok status, or a thrown fetch) is not an answer:
 * the authority never spoke. The owner hit two 401s 13 ms apart mid-session on
 * 2026-09-10T20:18:42 and the composer lost every model until the app was
 * restarted, because the empty client fallback was dispatched over the list the
 * picker was already showing and nothing was scheduled to ask again.
 *
 * So a failure keeps the last good list, marks it degraded with the reason the
 * picker already renders, and asks again on this bounded backoff. Bounded on
 * purpose: a host that is down stays down, and the focus listener plus any
 * settings/workspace change still start a fresh load afterwards.
 */
export const STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS = [5_000, 15_000, 45_000] as const

export function createStudioChatModelDiscovery(input: StudioChatModelDiscoveryInput) {
  let ownPublishedReadSeq = 0
  let modelDiscoveryRequestSeq = 0
  let revalidationPolls = 0
  let recoveryAttempts = 0
  /**
   * The world the current revalidation budget belongs to (P5). A changed token
   * means the host is describing a different machine, so the attempts already
   * spent chasing the old one must not count against the new one.
   */
  let revalidationGeneration: string | null = null
  /**
   * The last answer this authority produced that carried models. Held in memory
   * so a transport failure has something to keep even before anything reached
   * `localStorage` (and on web, where nothing is replayed at bootstrap).
   */
  let lastGoodDesktopAnswer: StudioChatModelDiscoverySuccess | null = null
  const schedule = input.scheduleRevalidationPoll ?? ((run, delayMs) => {
    const timer = setTimeout(run, delayMs)
    return () => clearTimeout(timer)
  })
  let cancelScheduledPoll: (() => void) | null = null
  // Lane C8: what a wake needs to know to decide whether asking adds anything.
  const now = input.now ?? Date.now
  const readWindowInFront = input.readWindowInFront ?? readStudioChatModelDiscoveryWindowInFront
  /** A follow-up poll came due behind another window; the next wake owes it. */
  let revalidationOwedOnWake: { readonly isCancelled: () => boolean } | null = null
  let lastDesktopAnswerAtMs = Number.NEGATIVE_INFINITY
  let loadsInFlight = 0
  const readSelectedModelId = (): string | null => {
    try {
      return normalizeCodevalancheDesktopModelsSelectedModelId(input.readSelectedModelId?.())
    } catch {
      return null
    }
  }
  /**
   * #34: the revalidation poll now waiting, with the model ids of the answer it
   * will correct. Current only while `cancelScheduledPoll` is still its cancel.
   */
  let pendingRevalidation: {
    readonly cancel: () => void
    readonly isCancelled: () => boolean
    readonly modelIds: ReadonlySet<string>
  } | null = null

  function invalidateModelAuthority() {
    cancelPending()
    cancelScheduledPoll?.()
    cancelScheduledPoll = null
    revalidationPolls = 0
    revalidationGeneration = null
    recoveryAttempts = 0
    // Lane C8: the list the picker held belongs to the old authority.
    lastDesktopAnswerAtMs = Number.NEGATIVE_INFINITY
    input.dispatch({
      type: "chat/setModelDiscovery",
      models: [],
      status: "loading",
      fallbackReason: null,
      defaultModelId: "",
    })
  }

  /**
   * The read failed, so paint the last list this authority produced rather
   * than nothing - carried over from memory, or from the replay cache when this
   * process has not seen a good answer yet. It is marked `mixed` +
   * `live_discovery_failed`, which is exactly the degraded affordance the
   * composer already renders ("Live discovery failed"); no new copy is
   * introduced, and the retained answer is deliberately NOT written back to the
   * replay cache - a failure must never become the stored truth.
   */
  function dispatchDesktopFailedRead(
    fallbackReason: StudioChatModelDiscoverySuccess["fallbackReason"],
    providerCatalogs: StudioChatModelDiscoverySuccess["providerCatalogs"] = null,
  ) {
    const retained = lastGoodDesktopAnswer && lastGoodDesktopAnswer.models.length > 0
      ? lastGoodDesktopAnswer
      : readStudioChatModelDiscoveryCache(true)
    if (retained && retained.models.length > 0) {
      lastGoodDesktopAnswer = retained
      input.dispatch({
        ...retained,
        status: "mixed",
        fallbackReason: fallbackReason ?? "live_discovery_failed",
        // H90: the host's own per-provider verdicts belong to THIS answer, not
        // to the retained one. Keeping the stale entry's states would make the
        // picker caption say a provider is fine while the host is reporting it
        // unreachable.
        ...(providerCatalogs ? { providerCatalogs } : {}),
      })
      return
    }
    // Nothing to keep, so the picker is empty — and it must be able to say WHY.
    // R3-13 (lane B4): a degraded answer names itself `empty_live_discovery`,
    // the same reason an authoritative "nothing is connected" carries, so the
    // composer could only show the connect-an-AI guidance. This branch is a
    // failed read by construction (`isDesktopFailedRead`), and that is the
    // reason it records.
    input.dispatch({
      type: "chat/setModelDiscovery",
      models: [],
      status: "fallback",
      fallbackReason: "live_discovery_failed",
      defaultModelId: "",
      ...(providerCatalogs ? { providerCatalogs } : {}),
    })
  }

  /**
   * H90: IS THIS ANSWER A FAILED READ RATHER THAN AN AUTHORITATIVE LIST?
   *
   * The client already knew one kind: the route did not answer at all
   * (`error !== null`). The owner's 2026-09-20 incident was the other kind —
   * the route answered 200, with fifteen rows, having LOST the three local ones
   * because the provider Codevalanche itself runs had not reported in time. The
   * client dispatched that over the list the picker was showing, so the local
   * section vanished, the composer's selected model was no longer in the
   * catalog, its label fell back to the raw id and Send went dead.
   *
   * `degraded` is the host saying a read it owns failed (see
   * `codevalancheDesktopProviderDegradationDegradesCatalog`), and `fallback`
   * that nothing live survived it. Together they are the same statement the
   * host-side per-provider resource has always made about itself: a failed
   * refresh never discards a known catalog.
   *
   * `settings_authority_unavailable` is deliberately NOT included. There the
   * settings the old list was derived from are not the ones in force, so
   * replaying it would offer models under an authority that never described
   * them - the one case where emptying the picker is the correct answer.
   */
  function isDesktopFailedRead(result: CodevalancheDesktopModelClientResult): boolean {
    if (result.error !== null) return true
    if (result.response.degraded !== true) return false
    if (result.response.source !== "fallback") return false
    return result.response.fallbackReason === "empty_live_discovery"
      || result.response.fallbackReason === "live_discovery_failed"
  }

  /**
   * The host served a stale answer, or one it declared incomplete because a
   * provider has not answered yet: ask again, so the corrected list replaces
   * this one without the user doing anything. Bounded; a real load, an
   * invalidation, or a changed world resets the budget.
   *
   * KEYED BY THE HOST'S WORLD (P5). The token changes when the machine does — a
   * saved key, a Codex sign-in, a retirement — and the attempts spent on the
   * previous world are not the new world's debt.
   *
   * Extracted (H90) so the degraded-fallback path schedules exactly the same
   * poll as the ordinary one. A fallback the host says it is correcting must be
   * asked about again; before this it was dispatched and then abandoned.
   */
  function scheduleDesktopRevalidation(
    desktopModels: CodevalancheDesktopModelClientResult,
    isCancelled: () => boolean,
  ) {
    const generation = desktopModels.response.catalogGeneration ?? null
    if (generation !== revalidationGeneration) {
      revalidationGeneration = generation
      revalidationPolls = 0
    }
    const selectedModelId = readSelectedModelId()
    const revalidating = studioChatModelDiscoveryAnswerNeedsRevalidation(desktopModels.response)
    if (
      !revalidating && !studioChatModelDiscoverySelectionAwaitsServer(desktopModels.response, selectedModelId)
      || revalidationPolls >= STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS
    ) {
      return
    }
    const modelIds = new Set((desktopModels.response.models ?? []).map((model) => model.id))
    const delayMs = resolveStudioChatModelDiscoveryRevalidationDelayMs({
      attempt: revalidationPolls,
      providerCatalogUnsettled: studioChatModelDiscoveryHasUnsettledProvider(desktopModels.response),
      // The short ladder is for a list the host is correcting now; a server that is off keeps the flat cadence.
      selectionMissing: revalidating && selectedModelId !== null && !modelIds.has(selectedModelId),
    })
    revalidationPolls += 1
    cancelScheduledPoll?.()
    const cancel = schedule(() => {
      cancelScheduledPoll = null
      if (isCancelled()) return
      // Behind another window nobody is reading the picker: no request every
      // 5 s on the daily path. The wake that brings the window back asks.
      if (!readWindowInFront()) {
        revalidationOwedOnWake = { isCancelled }
        return
      }
      void loadCodevalancheChatModels({ isCancelled, revalidationPoll: true })
    }, delayMs)
    cancelScheduledPoll = cancel
    pendingRevalidation = { cancel, isCancelled, modelIds }
  }

  /**
   * #34: the composer's selection changed — at boot, the durable preference
   * lands after the first models read went out. If the answer being corrected
   * lacks the new selection, the waiting poll asks now and names it, so the
   * host starts the sweep Send is waiting for instead of after the flat 5 s.
   */
  function loadCodevalancheChatModelsForSelection(): Promise<void> {
    const pending = pendingRevalidation
    const selectedModelId = readSelectedModelId()
    if (!pending || cancelScheduledPoll !== pending.cancel || pending.isCancelled()) return Promise.resolve()
    if (selectedModelId === null || pending.modelIds.has(selectedModelId)) return Promise.resolve()
    pending.cancel()
    cancelScheduledPoll = null
    pendingRevalidation = null
    return loadCodevalancheChatModels({ isCancelled: pending.isCancelled, revalidationPoll: true })
  }

  function scheduleDesktopRecovery(isCancelled: () => boolean) {
    const delayMs = STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS[recoveryAttempts]
    if (delayMs === undefined) return
    recoveryAttempts += 1
    cancelScheduledPoll?.()
    cancelScheduledPoll = schedule(() => {
      cancelScheduledPoll = null
      if (isCancelled()) return
      void loadCodevalancheChatModels({ isCancelled, recoveryRetry: true })
    }, delayMs)
  }

  /**
   * N29, 13 Oct: TWO ASKS IN ONE TURN ARE ONE QUESTION.
   *
   * At mount the container's identity effect and its H90 (re)entry effect both
   * ask in the same passive-effect flush, and the second superseded the first
   * by sequence — so the first request went out and its answer was thrown away
   * on every boot (two `models route answered` lines in the same millisecond,
   * each request holding one of WebView2's six connections). A plain ask made
   * in the same synchronous turn as a plain ask already on its way, with no
   * invalidation between and the same selected model, adopts that request and
   * becomes the asker its answer is for — what superseding meant, minus the
   * wasted request. `fresh`, a poll and a recovery retry never adopt and are
   * never adopted, and an ask in any later turn sends its own request.
   */
  let sameTurnLoad: {
    readonly requestSeq: number
    readonly selectedModelId: string | null
    readonly asker: { isCancelled: () => boolean }
    readonly promise: Promise<void>
  } | null = null
  let lifecycleGeneration = 0
  const activeReads = new Set<AbortController>()

  /** Retire this owner's continuations without withdrawing shared authority.
   * A later setup on the same instance remains valid (React StrictMode). */
  function cancelPending() {
    lifecycleGeneration += 1
    modelDiscoveryRequestSeq += 1
    sameTurnLoad = null
    cancelScheduledPoll?.()
    cancelScheduledPoll = null
    pendingRevalidation = null
    loadsInFlight = 0
    for (const controller of activeReads) controller.abort()
    activeReads.clear()
  }

  async function loadCodevalancheChatModels(options?: StudioChatModelDiscoveryLoadOptions) {
    const plain = options?.fresh !== true && options?.revalidationPoll !== true && options?.recoveryRetry !== true
    const pending = plain ? sameTurnLoad : null
    if (
      pending
      && pending.requestSeq === modelDiscoveryRequestSeq
      && pending.selectedModelId === readSelectedModelId()
    ) {
      pending.asker.isCancelled = options?.isCancelled || (() => false)
      return pending.promise
    }
    const generation = lifecycleGeneration
    loadsInFlight += 1
    try {
      const asker = { isCancelled: options?.isCancelled || (() => false) }
      const selectedModelId = readSelectedModelId()
      const promise = loadCodevalancheChatModelsOnce({ ...options, isCancelled: () => asker.isCancelled() })
      if (plain) {
        // Read after the call: the load took its sequence number synchronously.
        const record = { requestSeq: modelDiscoveryRequestSeq, selectedModelId, asker, promise }
        sameTurnLoad = record
        queueMicrotask(() => {
          if (sameTurnLoad === record) sameTurnLoad = null
        })
      }
      return await promise
    } finally {
      if (generation === lifecycleGeneration) loadsInFlight -= 1
    }
  }

  /**
   * Lane C8: the re-ask a WAKE makes (focus, shown, restored, back online —
   * coalesced by `subscribeToCodevalancheWake`). It adds nothing, and so asks
   * nothing, while a load or a follow-up poll is already on its way or while
   * the list the picker shows is younger than the host's 30 s cache. After a
   * failed read the time is not advanced, so a wake still retries.
   */
  function loadCodevalancheChatModelsOnWake(options?: { readonly isCancelled?: () => boolean }): Promise<void> {
    if (!input.readDesktopMode().enabled) return Promise.resolve()
    if (loadsInFlight > 0 || cancelScheduledPoll !== null) return Promise.resolve()
    const owed = revalidationOwedOnWake
    if (owed !== null) {
      revalidationOwedOnWake = null
      if (!owed.isCancelled()) return loadCodevalancheChatModels({ ...options, isCancelled: () => owed.isCancelled() || options?.isCancelled?.() === true, revalidationPoll: true })
    }
    if (now() - lastDesktopAnswerAtMs < STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS) return Promise.resolve()
    return loadCodevalancheChatModels(options)
  }

  async function loadCodevalancheChatModelsOnce(options?: StudioChatModelDiscoveryLoadOptions) {
    const generation = lifecycleGeneration
    const controller = new AbortController()
    activeReads.add(controller)
    const isCancelled = () => generation !== lifecycleGeneration || controller.signal.aborted || options?.isCancelled?.() === true
    if (options?.fresh) {
      // Settings/account changes withdraw the old catalog's authority. A
      // failed replacement must not revive rows the user just hid or removed.
      lastGoodDesktopAnswer = null
      const desktop = input.readDesktopMode().enabled
      withdrawStudioChatModelDiscoveryCache(desktop)
    }
    const requestSeq = modelDiscoveryRequestSeq + 1
    modelDiscoveryRequestSeq = requestSeq
    const isStale = () => isCancelled() || modelDiscoveryRequestSeq !== requestSeq
    const desktopMode = input.readDesktopMode()
    if (options?.revalidationPoll !== true && options?.recoveryRetry !== true) {
      cancelScheduledPoll?.()
      cancelScheduledPoll = null
      revalidationOwedOnWake = null
      revalidationPolls = 0
      revalidationGeneration = null
      recoveryAttempts = 0
    }
    // Replay the last authority answer synchronously - before the first await -
    // so a remounted picker renders models in the same frame that showed
    // "Loading...". The live fetch below still runs and its dispatch wins.
    const replayed = readStudioChatModelDiscoveryCache(desktopMode.enabled)
    if (replayed) {
      input.dispatch(replayed)
      if (!lastGoodDesktopAnswer) lastGoodDesktopAnswer = replayed
    }
    try {
      if (desktopMode.enabled) {
        const selectedModelId = readSelectedModelId()
        const desktopModels = await input.fetchDesktopModels({
          onAuthorityResult: readSeq => { ownPublishedReadSeq = readSeq },
          fresh: options?.fresh === true,
          signal: controller.signal,
          isCancelled: isStale,
          ...(selectedModelId ? { selectedModelId } : {}),
        })
        if (isStale()) return
        if (desktopModels.error === null) lastDesktopAnswerAtMs = now()
        const listedModels = Array.isArray(desktopModels.response.models)
          ? desktopModels.response.models
          : []
        // A saved conversation still resolves the host's stored-only rows
        // (Codex's retired "Default", 11 Oct 2026); they ride along only
        // beside a non-empty list and are never offered.
        const models = listedModels.length > 0
          ? mergeCodevalancheStudioStoredOnlyModels({ models: listedModels, storedOnlyModels: desktopModels.response.storedOnlyModels })
          : listedModels
        // `error` is only set when the route did not answer at all - a non-ok
        // status, a thrown fetch, or a body this client could not parse. An
        // authoritative empty list (the user disabled every provider) carries
        // `error: null` and must still be allowed to empty the picker.
        //
        // H90: a DEGRADED FALLBACK is a failed read too, whether or not it came
        // back empty - it is an answer that lost its live rows because a probe
        // the host owns did not report. See `isDesktopFailedRead`. With no list
        // to keep, the models it does name are shown: they can run without the
        // engine that failed.
        if (isDesktopFailedRead(desktopModels) && (models.length === 0 || lastGoodDesktopAnswer !== null)) {
          dispatchDesktopFailedRead(
            desktopModels.response.fallbackReason,
            desktopModels.response.providerCatalogs ?? null,
          )
          // The host's answer still says whether it is correcting itself. A
          // degraded fallback from a current host is marked `revalidating`, so
          // the ordinary poll below is what recovers it - the transport backoff
          // is for a host that did not speak at all.
          if (desktopModels.error !== null) {
            scheduleDesktopRecovery(isCancelled)
            return
          }
          scheduleDesktopRevalidation(desktopModels, isCancelled)
          return
        }
        const action: StudioChatModelDiscoverySuccess = {
          type: "chat/setModelDiscovery",
          models,
          status: models.length > 0 ? desktopModels.status : "fallback",
          fallbackReason: models.length > 0
            ? desktopModels.response.fallbackReason
            : desktopModels.response.fallbackReason ?? "empty_live_discovery",
          defaultModelId: models.length > 0 ? desktopModels.response.defaultModelId : "",
          // Kept, at last. The response has carried the typed per-provider
          // verdicts all along and every consumer dropped them on the floor,
          // so the composer had no way to say why a provider cannot run
          // (audit 2026-09-11 #13).
          connections: desktopModels.response.connections ?? null,
          // 4B.1, finally consumed. The host has published a state per provider
          // since lane L4 and every reader dropped it (review finding,
          // 2026-09-12), so an answer published early BECAUSE one provider was
          // still loading looked simply short. `null` when the host sent none.
          providerCatalogs: desktopModels.response.providerCatalogs ?? null,
          configuredConnectionInventory: desktopModels.response.configuredConnectionInventory ?? null,
        }
        input.dispatch(action)
        if (desktopModels.response.fallbackReason === "settings_authority_unavailable"
          || (models.length === 0 && desktopModels.response.degraded !== true && desktopModels.response.revalidating !== true
            && !studioChatModelDiscoveryHasUnsettledProvider(desktopModels.response))) {
          lastGoodDesktopAnswer = null
          withdrawStudioChatModelDiscoveryCache(true)
        }
        else if (models.length > 0 && desktopModels.status !== "fallback") {
          storeStudioChatModelDiscoveryCache(true, action)
          lastGoodDesktopAnswer = action
          recoveryAttempts = 0
        }
        scheduleDesktopRevalidation(desktopModels, isCancelled)
        return
      }

      const payload = await input.fetchCodevalancheModels()
      if (isStale()) return
      const desktopRuntimeModels = await input.fetchDesktopRuntimeModels()
      if (isStale()) return
      const shouldPreferDesktopRuntimeModels = desktopRuntimeModels.length > 0
      const baseModels = shouldPreferDesktopRuntimeModels
        ? []
        : Array.isArray(payload.models) ? payload.models : []
      const models = input.mergeModelsWithDesktopRuntimeModels(baseModels, desktopRuntimeModels)
      if (models.length === 0) {
        input.dispatch({
          type: "chat/setModelsStatus",
          status: "fallback",
          fallbackReason: payload.fallbackReason ?? "empty_live_discovery",
        })
        return
      }
      const action: StudioChatModelDiscoverySuccess = {
        type: "chat/setModelDiscovery",
        models,
        status: shouldPreferDesktopRuntimeModels ? "live" : payload.source ?? "fallback",
        fallbackReason: shouldPreferDesktopRuntimeModels ? null : payload.fallbackReason ?? null,
        defaultModelId: models.some((model) => model.id === payload.defaultModelId)
          ? payload.defaultModelId
          : "",
        connections: payload.connections ?? null,
      }
      input.dispatch(action)
      if (action.status !== "fallback") {
        storeStudioChatModelDiscoveryCache(false, action)
      }
    } catch {
      if (isStale()) return
      if (desktopMode.enabled) {
        dispatchDesktopFailedRead("live_discovery_failed")
        scheduleDesktopRecovery(isCancelled)
      } else {
        input.dispatch({
          type: "chat/setModelsStatus",
          status: "fallback",
          fallbackReason: "live_discovery_failed",
        })
      }
    } finally {
      activeReads.delete(controller)
    }
  }

  let lastAdoptedReadSeq = 0
  function adoptPublishedDesktopModels(snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null): boolean {
    const answer = snapshot?.presentation
    if (!snapshot || !answer || snapshot.readSeq === ownPublishedReadSeq || snapshot.readSeq <= lastAdoptedReadSeq || !input.readDesktopMode().enabled) return false
    lastAdoptedReadSeq = snapshot.readSeq
    if (isDesktopFailedRead({ status: "fallback", error: snapshot.answerError, response: answer })) {
      input.dispatch({ type: "chat/adoptModelCatalogPresentation", status: "mixed", fallbackReason: "live_discovery_failed",
        providerCatalogs: answer.providerCatalogs ?? null })
      return true
    }
    const unsettled = studioChatModelDiscoveryAnswerNeedsRevalidation(answer)
      || studioChatModelDiscoverySelectionAwaitsServer(answer, readSelectedModelId())
    // Retire only this catalog reader's older HTTP/polls. Run authority and accepted work are untouched.
    if (!unsettled) cancelPending()
    const listed = Array.isArray(answer.models) ? answer.models : []
    const models = listed.length ? mergeCodevalancheStudioStoredOnlyModels({ models: listed, storedOnlyModels: answer.storedOnlyModels }) : listed
    const status = answer.source === "fallback" || models.length === 0 ? "fallback" : answer.degraded ? "mixed" : "live"
    const fallbackReason = answer.fallbackReason
    // Only the existing /models presentation is consumed. Configured UUID metadata is never a choice issuer.
    input.dispatch({ type: "chat/adoptModelCatalogPresentation", models, status, fallbackReason,
      connections: answer.connections ?? null, providerCatalogs: answer.providerCatalogs ?? null,
      configuredConnectionInventory: answer.configuredConnectionInventory ?? null })
    if (!unsettled) lastDesktopAnswerAtMs = now()
    if (models.length && status !== "fallback") lastGoodDesktopAnswer = { type: "chat/setModelDiscovery", models, status,
        fallbackReason, defaultModelId: answer.defaultModelId, connections: answer.connections ?? null, providerCatalogs: answer.providerCatalogs ?? null,
        configuredConnectionInventory: answer.configuredConnectionInventory ?? null }
    else if (!unsettled) lastGoodDesktopAnswer = null
    return true
  }
  return {
    cancelPending,
    invalidateModelAuthority,
    loadCodevalancheChatModels,
    loadCodevalancheChatModelsOnWake,
    loadCodevalancheChatModelsForSelection,
    adoptPublishedDesktopModels,
  }
}
