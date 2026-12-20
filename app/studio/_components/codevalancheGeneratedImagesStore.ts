"use client"

import { useCallback, useSyncExternalStore } from "react"

import type { CodevalancheAgentEvent } from "@/lib/agent/codevalancheAgentWireTypes"
import {
  readCodevalancheGeneratedImageEvidence,
  type CodevalancheGeneratedImageItem,
} from "@/lib/desktop/codevalancheDesktopHarnessSemanticEvent"

/**
 * #200 (13 Oct 2026): THE PICTURES A LIVE RUN GENERATED, while its turn is
 * still being written.
 *
 * A finished turn carries its pictures as attachments, written with the turn
 * and read back after a restart. A running turn has none yet, so the
 * conversation's streamed events are handed here too (from
 * `acceptCodevalancheAgentRunStepsLiveEvent`): each Codex `imageGeneration`
 * item, from its start to its end, by the reference the run journaled. The
 * bytes never travel this way; only the id the app kept them under.
 */
export type CodevalancheLiveGeneratedImage = Omit<CodevalancheGeneratedImageItem, "inlineResult">

type GeneratedRunImages = {
  images: readonly CodevalancheLiveGeneratedImage[]
  listeners: Set<() => void>
}

/** Runs remembered; the oldest one nobody watches leaves first. */
const MAX_REMEMBERED_RUNS = 16
/** The per-turn attachment bound. */
const MAX_IMAGES_PER_RUN = 12

const EMPTY_IMAGES: readonly CodevalancheLiveGeneratedImage[] = Object.freeze([])

const runs = new Map<string, GeneratedRunImages>()

/** One streamed event of a live run; every event that is not a generated picture costs a kind check. */
export function acceptCodevalancheGeneratedImageLiveEvent(event: CodevalancheAgentEvent): void {
  if (event?.kind !== "evidence.added") return
  const runId = typeof event.runId === "string" ? event.runId : ""
  const payload = event.payload && typeof event.payload === "object" ? event.payload as { kind?: unknown; content?: unknown } : null
  if (!runId || payload?.kind !== "stream_json" || typeof payload.content !== "string") return
  const item = readCodevalancheGeneratedImageEvidence(payload.content)
  if (!item) return
  const next: CodevalancheLiveGeneratedImage = Object.freeze({ itemId: item.itemId, status: item.status, image: item.image })
  const entry = ensureEntry(runId)
  const index = entry.images.findIndex((image) => image.itemId === next.itemId)
  // A start read after the end (a replay) never undoes the end.
  if (index >= 0 && entry.images[index]!.status !== "in_progress" && next.status === "in_progress") return
  if (index < 0 && entry.images.length >= MAX_IMAGES_PER_RUN) return
  entry.images = Object.freeze(index >= 0
    ? entry.images.map((image, position) => position === index ? next : image)
    : [...entry.images, next])
  for (const listener of [...entry.listeners]) listener()
}

function ensureEntry(runId: string): GeneratedRunImages {
  const existing = runs.get(runId)
  if (existing) return existing
  const entry: GeneratedRunImages = { images: EMPTY_IMAGES, listeners: new Set() }
  runs.set(runId, entry)
  if (runs.size > MAX_REMEMBERED_RUNS) {
    for (const [key, value] of runs) {
      if (runs.size <= MAX_REMEMBERED_RUNS) break
      if (value.listeners.size === 0 && key !== runId) runs.delete(key)
    }
  }
  return entry
}

export function readCodevalancheLiveGeneratedImages(runId: string | null): readonly CodevalancheLiveGeneratedImage[] {
  return (runId ? runs.get(runId)?.images : null) ?? EMPTY_IMAGES
}

function subscribe(runId: string, listener: () => void): () => void {
  const entry = ensureEntry(runId)
  entry.listeners.add(listener)
  return () => {
    entry.listeners.delete(listener)
  }
}

const NO_SUBSCRIPTION = () => () => {}

/** One run's generated pictures, re-rendering only this subscriber when they change. */
export function useCodevalancheLiveGeneratedImages(runId: string | null): readonly CodevalancheLiveGeneratedImage[] {
  const subscribeRun = useCallback(
    (listener: () => void) => runId ? subscribe(runId, listener) : NO_SUBSCRIPTION(),
    [runId],
  )
  const read = useCallback(() => readCodevalancheLiveGeneratedImages(runId), [runId])
  return useSyncExternalStore(subscribeRun, read, read)
}

/** Tests only: forget every run. */
export function resetCodevalancheGeneratedImagesStoreForTests(): void {
  runs.clear()
}
