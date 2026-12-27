"use client"

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { useCallback, useEffect, useRef, useState } from "react"

import {
  createEmptyCodevalancheOnboardingEvidence,
  type CodevalancheOnboardingEvidence,
} from "@/lib/desktop/onboarding/codevalancheOnboardingEvidence"
import {
  CODEVALANCHE_ONBOARDING_INVENTORY_DEADLINE_MS,
  CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS,
  readCodevalancheOnboardingJsonWithin,
} from "@/lib/desktop/onboarding/codevalancheOnboardingDeadline"
import { addCodevalancheOnboardingLinkedAccounts } from "@/lib/desktop/onboarding/codevalancheOnboardingLinkedAccounts"
import {
  readCodevalancheOnboardingCompanionEvidence,
  readCodevalancheOnboardingFirstTaskEvidence,
  readCodevalancheOnboardingLocalAiEvidence,
  readCodevalancheOnboardingProjectEvidence,
  readCodevalancheOnboardingProvidersEvidence,
  readCodevalancheOnboardingRunConversationCount,
} from "@/lib/desktop/onboarding/codevalancheOnboardingSources"
import { onboardingSpace, readCodevalancheOnboardingSpaceResult } from "@/lib/desktop/onboarding/codevalancheOnboardingSpaceClient"
import type { CodevalancheOnboardingSettings } from "@/lib/desktop/onboarding/codevalancheOnboardingSettings"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

import { readCodevalancheOnboardingMobileBridge } from "./codevalancheOnboardingMobileBridge"
import { codevalancheDesktopLocalAiRequests, codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * The reader. One job: turn six canonical endpoints into one evidence bundle,
 * and keep it honest while it does.
 *
 * EVERY SLICE MOVES THROUGH `reading` ON ITS OWN. The six requests are
 * independent — a Local AI route that takes four seconds must not hold the
 * provider row at "checking" for four seconds — so each slice is written into
 * state the moment its own request settles. The bundle is never replaced
 * wholesale, which is what would make a fast slice flicker back to `unread`
 * every time a slow one finished.
 *
 * A REJECTED REQUEST IS A `failed` SLICE, NOT A SWALLOWED ERROR. Each `catch`
 * writes the reason into the slice rather than leaving the previous value in
 * place. The alternative — the familiar `.catch(() => {})` — leaves a stale
 * `satisfied` on screen after the thing it described stopped being true, which
 * is precisely the false checkmark this feature exists to prevent.
 *
 * WHY THERE IS NO POLLING. The walk re-reads on mount, on step change and on an
 * explicit "check again". A background poll would make the flow feel alive at
 * the cost of a green tick that could flip while the user is reading it, and of
 * spawning CLI probes on a timer during the minutes someone spends on a slide.
 *
 * WHAT IS ALREADY KNOWN STAYS ON SCREEN WHILE IT IS RE-READ (14 Nov 2026).
 * Every re-read used to blank the three fetched slices back to "Checking", and
 * every opening started from nothing, so the guide looked slow even on the
 * reads that were fast. A slice that has been read keeps its last reading
 * while the next one is in flight (`isRefreshing` says a read is running), and
 * the last bundle of this session paints a new mount at once. The remembered
 * provider reading is marked `stale`, which is the state that never ticks: it
 * can say "last seen signed in", it cannot say "signed in".
 *
 * EVERY READ HAS A DEADLINE. A read that outlives it is a `failed` slice with
 * a retry, or — when the providers were read before — the previous reading
 * kept and marked `stale`, never an endless "Checking".
 */

/** The last bundle read in this session; what a new mount paints first. */
let lastKnownEvidence: CodevalancheOnboardingEvidence | null = null

function rememberedCodevalancheOnboardingEvidence(): CodevalancheOnboardingEvidence {
  const empty = createEmptyCodevalancheOnboardingEvidence()
  if (!lastKnownEvidence) return empty
  const known = lastKnownEvidence
  return {
    ...empty,
    providers: known.providers.state === "read" ? { ...known.providers, stale: true } : empty.providers,
    localAi: known.localAi.state === "read" ? known.localAi : empty.localAi,
    firstTask: known.firstTask.state === "read" ? known.firstTask : empty.firstTask,
  }
}

/** Test seam: forget the session's last bundle. */
export function resetCodevalancheOnboardingEvidenceMemory(): void {
  lastKnownEvidence = null
}

export type CodevalancheOnboardingEvidenceContext = {
  /** A retained Settings section keeps its evidence but pauses hidden reads. */
  readonly enabled?: boolean
  readonly onboardingSettings: CodevalancheOnboardingSettings
  /** Only an observed settings read can make privacy a fresh success or absence. */
  readonly onboardingRecordState?: "reading" | "observed" | "stale" | "unavailable"
  readonly onboardingRecordObservedAt?: string | null
  /** Ordered harness preference for reading the permission level back. */
  readonly harnessIds: readonly (string | null)[]
  readonly workspaces: readonly { readonly id: string; readonly name?: string; readonly rootDir?: string }[]
  readonly selectedWorkspaceId: string | null
  readonly changedFileCount: number
}

export type CodevalancheOnboardingEvidenceReader = {
  readonly evidence: CodevalancheOnboardingEvidence
  readonly refresh: () => void
  readonly isRefreshing: boolean
}

type Fetcher = typeof fetch

export function useCodevalancheOnboardingEvidence(
  context: CodevalancheOnboardingEvidenceContext,
  fetchImpl: Fetcher = codevalancheRouteFetch,
): CodevalancheOnboardingEvidenceReader {
  const [evidence, setEvidence] = useState<CodevalancheOnboardingEvidence>(
    rememberedCodevalancheOnboardingEvidence,
  )
  const [refreshToken, setRefreshToken] = useState(0)
  const [inFlight, setInFlight] = useState(0)
  const contextRef = useRef(context)
  contextRef.current = context
  // A task that has run cannot un-run: once any project shows one, the
  // per-project conversation lists (up to 64 requests) are not read again.
  const runSeenRef = useRef(0)

  const refresh = useCallback(() => setRefreshToken((token) => token + 1), [])
  const enabled = context.enabled !== false

  // #99 (owner, 11 Oct 2026): no permission level is read here any more.
  const contextSignature = JSON.stringify([
    context.onboardingSettings.privacyAcknowledgedAt,
    context.onboardingRecordState ?? "observed",
    context.onboardingRecordObservedAt ?? null,
    // `harnessIds` is NOT part of the signature. Nothing below reads it since
    // #99, and while it was here the first inventory answer re-ranked the
    // harnesses, changed the signature and ran every read a second time on
    // every opening.
    context.workspaces.map((workspace) => [workspace.id, workspace.name, workspace.rootDir]),
    context.selectedWorkspaceId,
    context.changedFileCount,
  ])

  useEffect(() => {
    if (!enabled) {
      setInFlight(0)
      return
    }
    const controller = new AbortController()
    let active = true
    const current = contextRef.current
    const observedAt = new Date().toISOString()

    const patch = (next: Partial<CodevalancheOnboardingEvidence>) => {
      if (!active) return
      setEvidence((previous) => {
        const merged = { ...previous, ...next }
        lastKnownEvidence = merged
        return merged
      })
    }
    const readJson = (path: string, limitMs: number = CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS): Promise<unknown> =>
      readCodevalancheOnboardingJsonWithin(fetchImpl, path, { cache: "no-store", signal: controller.signal }, limitMs)
    const settle = () => { if (active) setInFlight((count) => Math.max(0, count - 1)) }

    // The two slices that need no request settle synchronously. Reading them
    // from the same `observedAt` as the fetched ones keeps one render from
    // showing two different "as of" times for one refresh.
    patch({
      project: readCodevalancheOnboardingProjectEvidence({
        workspaces: current.workspaces,
        selectedWorkspaceId: current.selectedWorkspaceId,
        observedAt,
      }),
      privacy: {
        state: current.onboardingRecordState === "unavailable" ? "failed"
          : current.onboardingRecordState === "reading" ? "reading" : "read",
        observedAt: current.onboardingRecordState === "stale"
          ? current.onboardingRecordObservedAt ?? null : observedAt,
        error: current.onboardingRecordState === "unavailable" ? "settings_unavailable" : null,
        acknowledged: current.onboardingSettings.privacyAcknowledgedAt !== null,
        stale: current.onboardingRecordState === "stale",
      },
    })

    setInFlight(3)
    // Only a slice with nothing to show goes to "reading"; one that was read
    // keeps its reading on screen until the new one replaces it.
    if (active) {
      setEvidence((previous) => {
        const reading = evidenceReading(observedAt)
        return {
          ...previous,
          providers: previous.providers.state === "read" ? previous.providers : reading.providers,
          localAi: previous.localAi.state === "read" ? previous.localAi : reading.localAi,
          firstTask: previous.firstTask.state === "read" ? previous.firstTask : reading.firstTask,
        }
      })
    }

    void (async () => {
      try {
        // `fresh=1` on an explicit re-check, and only then.
        //
        // The inventory serves a 60s cache by default, which is right for the
        // first read - it is what keeps opening the walk from spawning CLI
        // probes. It is wrong for the retry button: a cached reading is exactly
        // what the check refuses to tick on, so a "Check again" that re-read the
        // cache could never clear the state it was offered to clear. The button
        // said "re-check to observe it" and could not observe anything.
        const body = refreshToken > 0
          ? await readJson(`${codevalancheRoutePath("/api/codevalanche-desktop/providers/inventory")}?fresh=1`, CODEVALANCHE_ONBOARDING_INVENTORY_DEADLINE_MS)
          : await readJson(codevalancheRoutePath("/api/codevalanche-desktop/providers/inventory"))
        // One patch, after the linked accounts answered: the row never says
        // "not signed in" for a moment to somebody who linked an account here.
        const providers = await addCodevalancheOnboardingLinkedAccounts(
          readCodevalancheOnboardingProvidersEvidence(body),
          (path, init) => readCodevalancheOnboardingJsonWithin(fetchImpl, path,
            { cache: "no-store", ...init, signal: controller.signal }, CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS),
        )
        patch({ providers })
      } catch (error) {
        if (!controller.signal.aborted && active) {
          // A reading that exists is kept and marked stale — "last seen", which
          // never ticks — rather than thrown away for an empty failure. With
          // nothing read yet, the failure is the truth and says so.
          setEvidence((previous) => {
            const merged: CodevalancheOnboardingEvidence = {
              ...previous,
              providers: previous.providers.state === "read"
                ? { ...previous.providers, stale: true }
                : {
                  state: "failed",
                  observedAt: null,
                  stale: false,
                  error: describeError(error),
                  harnesses: [],
                },
            }
            lastKnownEvidence = merged
            return merged
          })
        }
      } finally {
        settle()
      }
    })()

    void (async () => {
      try {
        // Two requests, one slice: the Local AI route owns the model and engine
        // facts, and the onboarding space route owns the one measurement it does
        // not take. Both must land before the slice can answer "does it fit".
        let httpStatus = 0
        const [status, space] = await Promise.all([
          readJson(codevalancheDesktopLocalAiRequests.GET().path),
          readCodevalancheOnboardingJsonWithin(async (url, init) => {
            const response = await fetchImpl(url, init)
            httpStatus = response.status
            return response
          }, codevalancheRoutePath(onboardingSpace.tail), {
            method: onboardingSpace.method, cache: "no-store", signal: controller.signal,
          }, CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS).then(
            payload => readCodevalancheOnboardingSpaceResult(payload, httpStatus),
            () => readCodevalancheOnboardingSpaceResult(null, 0),
          ),
        ])
        if (!controller.signal.aborted) {
          patch({
            localAi: {
              ...readCodevalancheOnboardingLocalAiEvidence(status, space.supplement),
              spaceRead: space.kind,
            },
          })
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          patch({
            localAi: {
              ...createEmptyCodevalancheOnboardingEvidence().localAi,
              state: "failed",
              error: describeError(error),
            },
          })
        }
      } finally {
        settle()
      }
    })()

    // Q54: whether any task has run, across every project. The review ledger
    // below only counts decisions, and with a level that approves by itself
    // there are none — the row said "No task run yet" after dozens of runs.
    // Read in parallel with the ledger; a list that fails leaves the count out.
    const readRunConversationCount = async (): Promise<number | undefined> => {
      if (runSeenRef.current > 0) return runSeenRef.current
      const workspaceIds = [...new Set(current.workspaces.map((workspace) => workspace.id))].slice(0, 64)
      if (workspaceIds.length === 0) return 0
      const payloads = await Promise.all(workspaceIds.map(async (id) => {
        try {
          return await readJson(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", id)}?archived=include`)
        } catch {
          return null
        }
      }))
      const count = readCodevalancheOnboardingRunConversationCount(payloads) ?? undefined
      if (typeof count === "number" && count > 0) runSeenRef.current = count
      return count
    }

    void (async () => {
      const workspaceId = current.selectedWorkspaceId
      const runConversationCount = readRunConversationCount()
      if (!workspaceId) {
        // No project means no review ledger to read. `read` with zero decisions
        // is the truth here; whether a task ran anywhere is the run count's to say.
        const runs = await runConversationCount
        patch({
          firstTask: {
            ...createEmptyCodevalancheOnboardingEvidence().firstTask,
            state: "read",
            observedAt,
            changedFileCount: current.changedFileCount,
            ...(runs === undefined ? {} : { runConversationCount: runs }),
          },
        })
        settle()
        return
      }
      try {
        const body = await readJson(codevalancheRoutePath("/api/codevalanche/workspaces/:param/ai-review-decisions", workspaceId))
        const runs = await runConversationCount
        const firstTask = readCodevalancheOnboardingFirstTaskEvidence(body, {
          changedFileCount: current.changedFileCount,
          observedAt,
        })
        patch({
          firstTask: runs === undefined ? firstTask : { ...firstTask, runConversationCount: runs },
        })
      } catch (error) {
        if (!controller.signal.aborted) {
          patch({
            firstTask: {
              ...createEmptyCodevalancheOnboardingEvidence().firstTask,
              state: "failed",
              error: describeError(error),
              changedFileCount: current.changedFileCount,
            },
          })
        }
      } finally {
        settle()
      }
    })()

    // The bridge is an in-process capability rather than an endpoint, so it is
    // read directly. `null` from the reader means the capability is absent,
    // which the adapter turns into an honest "unavailable", not an error.
    void (async () => {
      const bridge = readCodevalancheOnboardingMobileBridge()
      if (!bridge) {
        patch({ companion: readCodevalancheOnboardingCompanionEvidence(null, observedAt) })
        return
      }
      try {
        const state = await bridge.getState()
        const devices = typeof bridge.listDevices === "function"
          ? await bridge.listDevices()
          : { devices: [] }
        patch({
          companion: readCodevalancheOnboardingCompanionEvidence({
            state,
            devices: Array.isArray(devices?.devices) ? devices.devices : [],
          }, observedAt),
        })
      } catch (error) {
        patch({
          companion: {
            ...createEmptyCodevalancheOnboardingEvidence().companion,
            state: "failed",
            error: describeError(error),
          },
        })
      }
    })()

    return () => {
      active = false
      controller.abort()
    }
    // The dependency is a VALUE SIGNATURE, not the context object.
    //
    // This is the bug the first live run found, and it is worth naming: the
    // context arrives as an object literal from a parent that re-renders, so a
    // dependency on the object itself re-ran this effect on every render. Each
    // run aborted the previous one's requests before they could settle, and the
    // walk sat on "Checking" for ever - a permanent progress state, which is the
    // one failure mode a flow built on live checks cannot have. The signature
    // changes only when something the reads actually depend on changes.
  }, [fetchImpl, refreshToken, contextSignature, enabled])

  return { evidence, refresh, isRefreshing: inFlight > 0 }
}

/** The three fetched slices, marked in-flight without losing their shape. */
function evidenceReading(observedAt: string): CodevalancheOnboardingEvidence {
  const empty = createEmptyCodevalancheOnboardingEvidence()
  return {
    ...empty,
    providers: { ...empty.providers, state: "reading", observedAt },
    localAi: { ...empty.localAi, state: "reading", observedAt },
    firstTask: { ...empty.firstTask, state: "reading", observedAt },
  }
}

/**
 * The host's own message when there is one; a declared sentence when there is
 * not. The English literal that used to sit here reached the walk's check rows
 * untranslated — the same leak the sample-project writer had, in the shape
 * (a ternary alternative) that neither scanner reported.
 */
function describeError(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message.trim()
    : studioT("studio.remaining.onboarding.actionFailedWithoutReason")
}
