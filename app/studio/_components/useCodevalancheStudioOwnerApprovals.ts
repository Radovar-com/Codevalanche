"use client"

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { getStateNotificationClient } from "../../../lib/desktop/notifications/stateNotificationClient.ts"
import { observeStateWithQuietFallback } from "../../../lib/desktop/notifications/observeStateWithQuietFallback.ts"
import { codevalancheStudioOwnerApprovalCount, fetchCodevalancheStudioOwnerApprovals, mergeCodevalancheStudioOwnerCopy, type OwnerApprovals } from "./codevalancheStudioOwnerApprovalsModel.ts"
import { fetchCodevalancheStudioOwnerCards } from "./codevalancheStudioWakeGaveUpCardModel.ts"

/**
 * n10 U1a (RV1 A2, B2; integrator, 14 Nov): ONE copy, for the whole window, of each watched project's
 * approval cards (S3's read-only route). The project's tab at the top and DECISIONS in the left bar
 * read the same copy, so they always say the same number.
 *
 * Nothing runs on a clock. A project is read when something starts watching it, when the app's
 * notification stream says the approvals changed (source `approvals`, S3 0043), once when the window
 * comes back into view, and after the owner answers. While the window is hidden a signal reads
 * nothing. Only when the stream itself is unavailable (an app without it, or while it reconnects)
 * does the copy fall back to a read every `CODEVALANCHE_STUDIO_APPROVALS_FALLBACK_POLL_MS`.
 * A failed read keeps its part of the last copy and is retried on that cadence even on a healthy
 * stream: the notification was already delivered. Fallback never reads while the window is hidden.
 */
export const CODEVALANCHE_STUDIO_APPROVALS_FALLBACK_POLL_MS = 15_000

let copies: ReadonlyMap<string, OwnerApprovals> = new Map()
const listeners = new Set<() => void>()
const watchers = new Map<string, number>()
const reading = new Map<string, AbortController>(), readAgain = new Set<string>()
const failedReads = new Set<string>()
const invalidated = new Set<string>()
let release: (() => void) | null = null

const emit = () => { for (const listener of [...listeners]) listener() }
const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"

function readProject(workspaceId: string, caller?: AbortSignal) {
  if (reading.has(workspaceId)) { readAgain.add(workspaceId); return }
  const controller = new AbortController()
  const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal
  reading.set(workspaceId, controller)
  // n10 A3 UI 0002: the owner's cards of a wake that did not get through change on the same signal.
  return Promise.all([fetchCodevalancheStudioOwnerApprovals(workspaceId, signal).catch(() => null), fetchCodevalancheStudioOwnerCards(workspaceId, signal).catch(() => null)])
    .then(([approvals, cards]) => {
      if (signal.aborted || invalidated.has(workspaceId) || !watchers.has(workspaceId)) return
      if (approvals && !approvals.incomplete && cards) failedReads.delete(workspaceId)
      else failedReads.add(workspaceId)
      getStateNotificationClient().reportRead("approvals", failedReads.size === 0)
      const answer = mergeCodevalancheStudioOwnerCopy(copies.get(workspaceId), approvals, cards)
      if (answer) { copies = new Map(copies).set(workspaceId, answer); emit() }
    })
    .catch(() => {})
    .finally(() => {
      // A reopened project can own a fresh read before the cancelled one settles.
      if (reading.get(workspaceId) !== controller) return
      invalidated.delete(workspaceId)
      reading.delete(workspaceId)
      if (readAgain.delete(workspaceId) && !hidden() && watchers.has(workspaceId)) void readProject(workspaceId)
    })
}

function watch(workspaceId: string) {
  watchers.set(workspaceId, (watchers.get(workspaceId) ?? 0) + 1)
  if (watchers.get(workspaceId) === 1 && !hidden()) void readProject(workspaceId)
  if (release) return
  const notifications = getStateNotificationClient()
  const observation = observeStateWithQuietFallback("approvals", async (signal, cause) => {
    // After a failed read on a connected feed, only that project needs a retry.
    const projects = cause === "quiet" && notifications.healthy() ? failedReads : watchers.keys()
    await Promise.all([...projects].map(id => readProject(id, signal)))
  }, CODEVALANCHE_STUDIO_APPROVALS_FALLBACK_POLL_MS,
  () => !notifications.healthy("approvals"), { visibility: document })
  release = observation.release
}
function unwatch(workspaceId: string) {
  const left = (watchers.get(workspaceId) ?? 1) - 1
  if (left > 0) { watchers.set(workspaceId, left); return }
  watchers.delete(workspaceId)
  reading.get(workspaceId)?.abort()
  reading.delete(workspaceId)
  readAgain.delete(workspaceId)
  invalidated.delete(workspaceId)
  if (failedReads.delete(workspaceId) && failedReads.size === 0) getStateNotificationClient().reportRead("approvals", true)
  if (copies.has(workspaceId)) { const next = new Map(copies); next.delete(workspaceId); copies = next; emit() }
  if (!watchers.size) { release?.(); release = null }
}

/** Called before refreshOverview. Only a read started after this receipt may unlock another choice. */
export function markCodevalancheStudioOwnerSettlement(workspaceId: string, actionId: string, closed: boolean) {
  if (reading.has(workspaceId)) invalidated.add(workspaceId)
  const next = new Map(copies)
  for (const [id, previous] of copies) {
    // The same action from a conversation without a project is listed in every watched project.
    if (!previous.openActions.some(row => row.actionId === actionId)) continue
    next.set(id, closed ? {
      ...previous, openActions: previous.openActions.filter(row => row.actionId !== actionId),
      closedActionIds: [...(previous.closedActionIds ?? []), actionId],
    } : { ...previous, checkingActionIds: [...(previous.checkingActionIds ?? []), actionId] })
    if (id !== workspaceId) {
      if (reading.has(id)) { invalidated.add(id); readAgain.add(id) }
      else if (!closed && !hidden()) void readProject(id)
    }
  }
  copies = next
  emit()
}

/** Reads this project again now (after the owner answered a card). */
export function refreshCodevalancheStudioOwnerApprovals(workspaceId: string) {
  if (watchers.has(workspaceId)) readProject(workspaceId)
}

/** Keeps these projects' approvals in the shared copy while the caller is mounted. */
export function useCodevalancheStudioWatchOwnerApprovals(workspaceIds: readonly string[]) {
  const key = [...new Set(workspaceIds.filter(Boolean))].sort().join("\u0000")
  // Changing one tab must not discard the shared copies of all remaining projects.
  const watched = useRef(new Set<string>())
  useEffect(() => {
    const next = new Set(key ? key.split("\u0000") : [])
    for (const id of next) if (!watched.current.has(id)) watch(id)
    for (const id of watched.current) if (!next.has(id)) unwatch(id)
    watched.current = next
  }, [key])
  useEffect(() => () => {
    for (const id of watched.current) unwatch(id)
    watched.current.clear()
  }, [])
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const read = () => copies
const EMPTY: ReadonlyMap<string, OwnerApprovals> = new Map()

/** The shared copy: each watched project's approvals, as last read. */
export function useCodevalancheStudioOwnerApprovals(): ReadonlyMap<string, OwnerApprovals> {
  return useSyncExternalStore(subscribe, read, () => EMPTY)
}

/** How many approval cards each watched project shows (what DECISIONS and the top tab add). */
export function useCodevalancheStudioOwnerApprovalCounts(): ReadonlyMap<string, number> {
  const all = useCodevalancheStudioOwnerApprovals()
  return useMemo(() => new Map([...all].map(([id, approvals]) => [id, codevalancheStudioOwnerApprovalCount(approvals)])), [all])
}
