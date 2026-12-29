"use client"

import { useSyncExternalStore } from "react"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"

// The way into Arcade. Light on purpose: the first screen loads this and none of the games.
export type ArcadeMessage = { agentConversationId: string; generatedRequestId: string; generatedLevel: string; edit?: boolean }
type ArcadeEntry = { open: () => void; startBreak?: () => void; play: (message: ArcadeMessage) => void }

/** The six games a person can start from, or their own idea. */
type ArcadeStart = "stars" | "slide" | "beams" | "crate" | "portal" | "door" | "own"
type ArcadeWorkshopRequest = { workspaceId: string; conversationId: string; template?: ArcadeStart; at: number }

/** The projects and conversations of this window, for choosing where an agent makes a game. */
export type ArcadeStudio = {
  projects: readonly { id: string; name: string }[]
  /** Put away, not deleted: their conversations still open, but nothing new starts there. */
  archived: () => readonly { id: string; name: string }[]
  selected: { workspaceId: string; conversationId: string }
  conversations: (workspaceId: string) => readonly CodevalancheWorkspaceConversationSummary[] | null
  /** Asked before anything is made or shown elsewhere. Unfinished work on screen can say no; no conversation means a new one. */
  mayOpen: (workspaceId?: string, conversationId?: string) => boolean
  /** `created` when the project was made just now and the lists do not have it yet. */
  reveal: (workspaceId: string, conversationId: string, created?: boolean) => void
  /** A project was made and nothing in it is on screen yet: the lists read it. */
  projectMade: () => void
}

function box<T>() {
  let value: T | undefined
  const listeners = new Set<() => void>()
  const set = (next: T | undefined) => { value = next; for (const listener of listeners) listener() }
  return {
    set,
    /** Leaves whatever a newer owner put here. */
    drop: (own: T) => { if (value === own) set(undefined) },
    read: () => value,
    listen: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
const none = () => undefined
const entry = box<ArcadeEntry>()
const studio = box<ArcadeStudio>()
const workshop = box<ArcadeWorkshopRequest>()

function hold<T>(slot: ReturnType<typeof box<T>>, value: T) {
  slot.set(value)
  return () => slot.drop(value)
}
export const bindArcadeEntry = (value: ArcadeEntry) => hold(entry, value)
export const bindArcadeStudio = (value: ArcadeStudio) => hold(studio, value)
export const useArcadeEntry = () => useSyncExternalStore(entry.listen, entry.read, none)
export const useArcadeStudio = () => useSyncExternalStore(studio.listen, studio.read, none)
export const useCompanionArcadeEntry = () => useArcadeEntry()?.open

/** A project that took longer than this to open must not surprise the person later. */
const EXPIRES_MS = 30_000
/** Opens the game workshop beside this conversation as soon as it is the one on screen. Nothing is sent. */
export const openArcadeWorkshop = (request: Omit<ArcadeWorkshopRequest, "at">) => workshop.set({ ...request, at: Date.now() })
export const useArcadeWorkshopRequest = () => useSyncExternalStore(workshop.listen, workshop.read, none)
/** Answered once. An old request is dropped without an answer. */
export function takeArcadeWorkshopRequest(request: ArcadeWorkshopRequest) {
  workshop.drop(request)
  return Date.now() - request.at <= EXPIRES_MS
}
