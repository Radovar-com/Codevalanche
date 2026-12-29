"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient"
import { runCodevalancheStudioBackgroundRead } from "@/lib/ui/codevalancheStudioBackgroundReads"

import {
  buildCodevalancheDesktopAutomationPowerClaims,
  createCodevalancheDesktopPowerReadGeneration,
} from "@/lib/desktop/codevalancheDesktopPowerSources"
import { useCodevalancheDesktopPowerActivities } from "./useCodevalancheDesktopPowerActivity"
import {
  fetchCodevalancheStudioAutomations,
  fetchCodevalancheStudioAutomationSchedulerHealth,
  type CodevalancheStudioAutomationListItem,
} from "./codevalancheStudioAutomationsData"

const AUTOMATION_POWER_POLL_MS = 5_000

/**
 * Cadence while no project has any automation at all.
 *
 * Every read costs the server one ledger open per project root (a locked,
 * hashed JSON read — about a second each on a laptop). Nine projects at three
 * seconds kept four of the browser's six connections permanently busy for a
 * surface that had nothing to report, and every other request on the page
 * queued behind it. An automation can only appear through this same window,
 * so a slow idle cadence loses nothing but the wasted reads.
 */
const AUTOMATION_POWER_IDLE_POLL_MS = 30_000

/**
 * How many workspace roots this surface reads at once.
 *
 * It used to read ALL of them with a single `Promise.all`, every three seconds,
 * with no check that the previous round had finished. On a machine with a few
 * dozen projects that is a few dozen requests per tick against an endpoint that
 * walks a workspace on disk; the rounds overlap, and a browser only opens six
 * connections per origin. Everything else on the page — lazily-loaded chunks,
 * settings images, API reads — then queues behind a growing wall of automation
 * polls and appears to hang, which is exactly how it looked: dialogs that never
 * opened and icons that never arrived.
 *
 * Four workers feed the renderer-wide two-read budget shared with the sidebar.
 * The worker limit bounds queued automation work; the shared budget protects
 * connections needed by foreground models, permissions, and navigation.
 */
const AUTOMATION_POWER_MAX_PARALLEL_READS = 4

/** Runs `task` over `items`, at most `limit` at a time, preserving order. */
async function mapWithBoundedConcurrency<Item, Result>(
  items: readonly Item[],
  limit: number,
  task: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length)
  let nextIndex = 0
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        const index = nextIndex++
        if (index >= items.length) return
        results[index] = await task(items[index] as Item)
      }
    },
  )
  // A failed worker must not finish the round while sibling reads still own
  // their transports. The shared budget also holds slots through settlement.
  const settled = await Promise.allSettled(workers)
  const failure = settled.find(result => result.status === "rejected")
  if (failure?.status === "rejected") throw failure.reason
  return results
}

/**
 * Observes the automation runner's authoritative in-flight records, not the
 * schedule definitions.
 *
 * ONE QUESTION BEFORE N (Q39, 2026-09-25). Every round used to open every
 * project's ledger to learn that nothing was running — sixteen `automations`
 * answers in the first fifteen seconds of a boot on a profile with sixteen
 * projects, and the same again every thirty seconds after. The scheduler's
 * heartbeat already names the runs in flight across all projects, from the
 * same in-memory registry the per-project list reads, so a round now asks it
 * first and opens the ledgers only when it names a run.
 *
 * A failed read clears this surface's claims rather than letting an old
 * success keep Windows awake; Electron's lease remains the final crash fence.
 */
export type CodevalancheStudioAutomationPowerProject =
  | string
  | { readonly workspaceId?: string | null; readonly workspaceRoot: string }

/**
 * ui-1141 (9 Nov 2026): several projects may share one folder, each with its
 * own automations. A project is read by its id and folder; reading by folder
 * alone answered for one project there and left the other's runs unseen, so a
 * running automation of the second one did not keep the machine awake. A bare
 * folder (no id) is still read as before.
 */
const PROJECT_KEY_SEPARATOR = "\u0001"
function automationPowerProjectKeys(projects: readonly CodevalancheStudioAutomationPowerProject[]): string {
  return [...new Set(projects.map((project) => {
    const root = (typeof project === "string" ? project : project.workspaceRoot).trim()
    const id = typeof project === "string" ? "" : (project.workspaceId ?? "").trim()
    return root ? id + PROJECT_KEY_SEPARATOR + root : ""
  }).filter(Boolean))].sort().join("\u0000")
}

export function useCodevalancheStudioAutomationPowerActivity(
  workspaceRoots: readonly CodevalancheStudioAutomationPowerProject[],
): void {
  const [observed, setObserved] = useState<{
    readonly rootsKey: string
    readonly items: readonly CodevalancheStudioAutomationListItem[]
  }>({ rootsKey: "", items: [] })
  const readGeneration = useRef(createCodevalancheDesktopPowerReadGeneration())
  const rootsKey = automationPowerProjectKeys(workspaceRoots)

  useEffect(() => {
    const roots = (rootsKey ? rootsKey.split("\u0000") : []).map((key) => {
      const [workspaceId = "", workspaceRoot = ""] = key.split(PROJECT_KEY_SEPARATOR)
      return { workspaceRoot, ...(workspaceId ? { workspaceId } : {}) }
    })
    if (roots.length === 0) {
      setObserved({ rootsKey, items: [] })
      return
    }
    let cancelled = false
    let reading = false
    let queued = false
    const notifications = getStateNotificationClient()
    let timer: number | null = null
    /**
     * When the last round actually started, and the cadence it earned.
     *
     * Together they are the cooldown on the wake below. A round is N ledger
     * opens — one per project, a second each on a laptop — and becoming visible
     * used to run a full one unconditionally, so a window that was shown, tucked
     * away and shown again paid the whole burst each time, on top of the round
     * the timer was already about to run. A wake now costs at most one round per
     * cadence, and the cadence is the one this surface already chose: five
     * seconds while something is running, thirty while nothing is.
     */
    let lastRoundStartedAtMs = 0
    let cadenceMs = AUTOMATION_POWER_IDLE_POLL_MS
    let confirmedIdle = false
    let deferredMs: number | undefined
    const controller = new AbortController()
    /** Reads every root once; resolves to the observed items, or null on failure. */
    const read = async (background: boolean): Promise<readonly CodevalancheStudioAutomationListItem[] | null> => {
      reading = true
      let succeeded = false
      deferredMs = undefined
      lastRoundStartedAtMs = Date.now()
      const generation = readGeneration.current.issue()
      try {
        const scheduler = await runCodevalancheStudioBackgroundRead(
          () => fetchCodevalancheStudioAutomationSchedulerHealth({ signal: controller.signal, background }),
          controller.signal,
        )
        if (cancelled || !readGeneration.current.isCurrent(generation)) return null
        if (scheduler.deferredMs !== undefined) {
          deferredMs = scheduler.deferredMs
          return null
        }
        confirmedIdle = false
        // No heartbeat is not evidence of a run: the claims are released, as
        // for any other failed read.
        if (!scheduler.ok || !scheduler.health) {
          setObserved({ rootsKey, items: [] })
          return null
        }
        if ((scheduler.health.runningRunIds ?? []).length === 0) {
          confirmedIdle = true
          setObserved({ rootsKey, items: [] })
          succeeded = true
          return []
        }
        const results = await mapWithBoundedConcurrency(
          roots,
          AUTOMATION_POWER_MAX_PARALLEL_READS,
          (project) => runCodevalancheStudioBackgroundRead(() => fetchCodevalancheStudioAutomations({
            ...project,
            signal: controller.signal,
          }), controller.signal),
        )
        if (cancelled || !readGeneration.current.isCurrent(generation)) return null
        // A refusal or transport error releases the old read's claims. We never
        // substitute an enabled schedule or stale durable history for live truth.
        const items = results.every((result) => result.ok) ? results.flatMap((result) => result.items) : []
        succeeded = results.every(result => result.ok)
        setObserved({ rootsKey, items })
        return items
      } catch {
        confirmedIdle = false
        if (!cancelled && readGeneration.current.isCurrent(generation)) {
          setObserved({ rootsKey, items: [] })
        }
        return null
      } finally {
        reading = false
        if (!cancelled && deferredMs === undefined) notifications.reportRead('automations', succeeded)
      }
    }
    const schedule = (delayMs: number) => {
      if (cancelled) return
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      if (notifications.healthy('automations') && delayMs === AUTOMATION_POWER_IDLE_POLL_MS) return
      // Only a timer after a confirmed idle round may wait for the guard.
      const next = document.visibilityState === "hidden" ? delayMs : deferredMs ?? delayMs
      timer = window.setTimeout(() => void tick(confirmedIdle), next)
    }
    const tick = async (background = false) => {
      if (cancelled) return
      if (reading) { if (!background) queued = true; return }
      // Nothing to keep the machine awake for on behalf of a window nobody is
      // looking at; the visibility listener below resumes the fast cadence.
      if (document.visibilityState === "hidden") {
        schedule(AUTOMATION_POWER_IDLE_POLL_MS)
        return
      }
      const items = await read(background)
      cadenceMs = items !== null && items.length > 0 ? AUTOMATION_POWER_POLL_MS : AUTOMATION_POWER_IDLE_POLL_MS
      if (queued) { queued = false; void tick(); return }
      schedule(cadenceMs)
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return
      // The timer armed by the last round is still running for the remainder of
      // the cadence, so a wake inside it has nothing to add.
      if (Date.now() - lastRoundStartedAtMs < cadenceMs) return
      void tick()
    }
    setObserved({ rootsKey, items: [] })
    let wasHealthy = false
    const releaseNotifications = notifications.subscribe('automations', () => { void tick() }, healthy => {
      if (healthy && timer !== null) { window.clearTimeout(timer); timer = null }
      if (!healthy && wasHealthy) void tick()
      wasHealthy = healthy
    })
    void tick()
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => {
      cancelled = true
      releaseNotifications()
      controller.abort("automation_power_roots_changed")
      readGeneration.current.invalidate()
      if (timer !== null) window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [rootsKey])

  const claims = useMemo(
    () => observed.rootsKey === rootsKey ? buildCodevalancheDesktopAutomationPowerClaims(observed.items) : [],
    [observed, rootsKey],
  )
  useCodevalancheDesktopPowerActivities(claims)
}
