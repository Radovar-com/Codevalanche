"use client"

import { useEffect, useMemo, useState } from "react"

import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { runCodevalancheStudioBackgroundRead } from "@/lib/ui/codevalancheStudioBackgroundReads"
import {
  buildCodevalancheAutomationOwnershipKey,
  buildCodevalancheAutomationThreadOwnership,
  createDefaultCodevalancheDesktopAutomationsSettings,
  filterCodevalancheAutomationRunRows,
  normalizeCodevalancheDesktopAutomationsSettings,
  type CodevalancheAutomationThreadOwnership,
  type CodevalancheDesktopAutomationsSettings,
} from "@/lib/desktop/automations/codevalancheDesktopAutomationVisibility"
import { fetchCodevalancheStudioAutomationRunOwnership } from "./codevalancheStudioAutomationsData"

export type CodevalancheStudioAutomationRunVisibility = {
  readonly settings: CodevalancheDesktopAutomationsSettings
  /** `${workspaceId}:${conversationId}` -> who owns that thread. */
  readonly ownership: ReadonlyMap<string, CodevalancheAutomationThreadOwnership>
}

/**
 * How long one project's ledger answer may be reused by a LATER mount.
 *
 * The answer used to live in the effect closure, so it died with the mount and
 * the next one paid for it again. The shell renders this sidebar from two
 * mutually exclusive branches — the start rail while no project is open, the
 * main column once one is — and moving between them is a full remount, so a
 * boot that came up on the start screen opened every project's run ledger
 * twice. Each of those is a locked, hashed JSON read on the server.
 *
 * A minute is the bound because the read has no refresh of its own: within one
 * mount the answer is already kept for the whole session. Carrying it across a
 * mount for sixty seconds is therefore strictly tighter than what a single
 * long-lived sidebar already does, and long enough that the remount a boot
 * makes in milliseconds costs nothing.
 */
const AUTOMATION_OWNERSHIP_CACHE_TTL_MS = 60_000

/** `${workspaceId}\0${rootDir}` -> that project's last ledger answer. */
const automationOwnershipCache = new Map<string, {
  readonly readAtMs: number
  readonly ownership: ReadonlyMap<string, CodevalancheAutomationThreadOwnership>
}>()

/**
 * The same key -> a read already on the wire for it, so two mounts alive at
 * once (a StrictMode replay, a branch swap) ask the server once between them.
 * An entry whose owner has aborted is not reusable: its body will never land.
 */
const automationOwnershipReads = new Map<string, {
  readonly signal: AbortSignal
  readonly ownership: Promise<ReadonlyMap<string, CodevalancheAutomationThreadOwnership> | null>
}>()

/**
 * How long the project list must hold still before the ledgers are asked for.
 *
 * During a boot the sidebar learns which projects have rows one project at a
 * time, tens of milliseconds apart, and every step re-ran this effect. It used
 * to ask one project per request as it went — nine `automations/runs` answers
 * inside half a second on the installed 0.2.7811 (Q39, 2026-09-25). Now every
 * project still unknown when the list settles is asked for in ONE request.
 * Nothing is hidden meanwhile: the filter is fail-open, so a row with no
 * answer yet is shown, exactly as before an answer arrived.
 */
const AUTOMATION_OWNERSHIP_SETTLE_MS = 400

/**
 * Which threads an automation owns, and whether the user wants them in Tasks.
 *
 * TWO INDEPENDENT READS, joined here. The preference comes from the settings
 * authority (and re-reads on `codevalanche-desktop-settings-changed`, so flipping
 * the switch in the Settings dialog reaches the sidebar without a restart). The
 * durable ownership rides on each conversation row and is consumed by the
 * filter below. Each project's bounded automation-run ledger is read here only
 * to backfill legacy rows whose normalized provenance is null.
 *
 * FAIL-OPEN ON OWNERSHIP, deliberately, and it is the opposite choice from the
 * sweep. A project whose run ledger cannot be read contributes no ownership
 * entries, so its threads are treated as the user's own and stay VISIBLE. Here
 * the cost of guessing wrong is a row the user did not want to see; in the sweep
 * it would be a conversation archived that should not have been. The two
 * defaults point in opposite directions because the two mistakes are not
 * comparable.
 *
 * WHAT IT COSTS, AND WHO DECIDES. Every project in `workspaces` is one ledger
 * open on the server. The caller — not this hook — decides which projects are
 * worth that: `filterCodevalancheAutomationRunRows` consults this map only for
 * a row that is on screen AND carries no durable provenance of its own, so a
 * project with neither contributes nothing whatever its ledger says. Three
 * things keep the rest honest here: a hidden window reads nothing, an answer is
 * remembered across mounts for `AUTOMATION_OWNERSHIP_CACHE_TTL_MS`, and two
 * mounts that want the same project share one request.
 */
export function useCodevalancheStudioAutomationRunVisibility(
  workspaces: readonly { readonly id: string; readonly rootDir: string }[],
): CodevalancheStudioAutomationRunVisibility {
  const [settings, setSettings] = useState<CodevalancheDesktopAutomationsSettings>(
    createDefaultCodevalancheDesktopAutomationsSettings(),
  )
  const [ownership, setOwnership] = useState<ReadonlyMap<string, CodevalancheAutomationThreadOwnership>>(
    () => new Map(),
  )

  useEffect(() => {
    let cancelled = false
    async function read() {
      const result = await fetchCodevalancheDesktopSettings().catch(() => null)
      if (cancelled || !result?.settings) return
      setSettings(normalizeCodevalancheDesktopAutomationsSettings(result.settings.automations))
    }
    void read()
    const handleChanged = () => void read()
    window.addEventListener("codevalanche-desktop-settings-changed", handleChanged)
    return () => {
      cancelled = true
      window.removeEventListener("codevalanche-desktop-settings-changed", handleChanged)
    }
  }, [])

  // Keyed on the roots rather than the array identity: the sidebar rebuilds its
  // workspace list on every render, and refetching every ledger each time would
  // turn a visibility filter into a polling loop.
  const workspaceKey = workspaces.map((workspace) => `${workspace.id}\u0000${workspace.rootDir}`).join("\u0001")

  useEffect(() => {
    let cancelled = false
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const controller = new AbortController()
    const cacheKeyOf = (workspace: { readonly id: string; readonly rootDir: string }) =>
      `${workspace.id}\u0000${workspace.rootDir}`
    /** This project's answer if it is remembered and still fresh. */
    const rememberedOwnership = (workspace: { readonly id: string; readonly rootDir: string }) => {
      const remembered = automationOwnershipCache.get(cacheKeyOf(workspace))
      return remembered && Date.now() - remembered.readAtMs < AUTOMATION_OWNERSHIP_CACHE_TTL_MS
        ? remembered.ownership
        : undefined
    }
    /** A read of this project already on the wire and still wanted. */
    const readInFlight = (workspace: { readonly id: string; readonly rootDir: string }) => {
      const started = automationOwnershipReads.get(cacheKeyOf(workspace))
      return started && !started.signal.aborted ? started.ownership : undefined
    }
    const needsRead = (workspace: { readonly id: string; readonly rootDir: string }) =>
      Boolean(workspace.rootDir) && !rememberedOwnership(workspace) && !readInFlight(workspace)
    /**
     * One request for every project in `missing`, registered per project so a
     * later mount, or the next run of this effect, shares it.
     */
    const readMissingOwnership = (missing: readonly { readonly id: string; readonly rootDir: string }[]) => {
      const batch = runCodevalancheStudioBackgroundRead(
        () => fetchCodevalancheStudioAutomationRunOwnership({
          workspaces: missing.map((workspace) => ({ id: workspace.id, rootDir: workspace.rootDir })),
          signal: controller.signal,
        }),
        controller.signal,
      ).catch(() => null)
      for (const workspace of missing) {
        const cacheKey = cacheKeyOf(workspace)
        const ownership = batch.then((answers) => {
          const runs = answers?.get(workspace.id) ?? null
          // A refusal is not an answer, so it is not remembered either: the
          // next mount asks again rather than inheriting a failure as ownership.
          if (!runs) return null
          const built = buildCodevalancheAutomationThreadOwnership({ runs })
          automationOwnershipCache.set(cacheKey, { readAtMs: Date.now(), ownership: built })
          return built
        })
        const entry = { signal: controller.signal, ownership }
        automationOwnershipReads.set(cacheKey, entry)
        void ownership.then(() => {
          if (automationOwnershipReads.get(cacheKey) === entry) automationOwnershipReads.delete(cacheKey)
        })
      }
    }
    async function read() {
      // A window nobody is looking at is not a reason to open one locked ledger
      // per project. The listener below reads once on the way back.
      if (globalThis.document?.visibilityState === "hidden") return
      const missing = workspaces.filter(needsRead)
      if (missing.length > 0) readMissingOwnership(missing)
      const answers = await Promise.all(workspaces.map((workspace) => (
        workspace.rootDir
          ? rememberedOwnership(workspace) ?? readInFlight(workspace) ?? Promise.resolve(null)
          : Promise.resolve(null)
      )))
      if (cancelled) return
      const next = new Map<string, CodevalancheAutomationThreadOwnership>()
      workspaces.forEach((workspace, index) => {
        for (const [conversationId, entry] of answers[index] ?? []) {
          next.set(buildCodevalancheAutomationOwnershipKey(workspace.id, conversationId), entry)
        }
      })
      setOwnership(next)
    }
    // Everything already known is published at once; anything that still has
    // to be asked for waits for the list to hold still.
    if (workspaces.some(needsRead)) {
      settleTimer = setTimeout(() => {
        settleTimer = null
        void read()
      }, AUTOMATION_OWNERSHIP_SETTLE_MS)
    } else {
      void read()
    }
    const handleVisibilityChange = () => {
      if (globalThis.document?.visibilityState === "visible") void read()
    }
    globalThis.document?.addEventListener("visibilitychange", handleVisibilityChange)
    return () => {
      cancelled = true
      if (settleTimer !== null) clearTimeout(settleTimer)
      controller.abort()
      globalThis.document?.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [workspaceKey])

  return useMemo(() => ({ settings, ownership }), [settings, ownership])
}

/**
 * Apply the filter to sidebar rows.
 *
 * A thin alias over the pure `filterCodevalancheAutomationRunRows`, which lives
 * in `lib/` so it can be driven by `node --test` without pulling React or a
 * browser global into the test process.
 */
export function filterCodevalancheStudioAutomationRunEntries<
  T extends { readonly workspace: { readonly id: string }; readonly conversation: { readonly id: string } },
>(
  entries: readonly T[],
  visibility: CodevalancheStudioAutomationRunVisibility,
): readonly T[] {
  return filterCodevalancheAutomationRunRows(entries, visibility)
}
