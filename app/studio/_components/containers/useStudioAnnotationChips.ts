"use client"

import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  addCodevalanchePreviewAnnotationChip,
  isSameCodevalanchePreviewAnnotationChipTarget,
  type CodevalanchePreviewAnnotationChip,
} from "../../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import type { CodevalancheVerifiedPreviewSource } from "../../../../lib/codevalanche/workspace/visual/sourceBinding.ts"

/**
 * THE COMPOSER'S ANNOTATION CHIPS.
 *
 * A click in annotate mode (Browser panel) becomes a chip here; the chat
 * composer shows the chips of the conversation on screen, a chip can be
 * removed, and Send takes them all into one turn. The Browser panel is a
 * render prop of the chat container, so it reaches the chips through
 * `StudioAnnotationChipsContext` rather than through five layers of props.
 *
 * Chips live in memory for the session, one list per conversation. They hold a
 * picture (a File and its object URL) and are never persisted: a chip is a
 * draft of the next message, not a record.
 */

type StudioAnnotationChipImage = {
  file: File
  previewUrl: string
  /**
   * Settings > Browser > Annotation screenshots was "ask" when the element was
   * picked: the picture goes with the turn only when the person switched
   * "Include pictures" on beside the chips. ("never" captures no picture.)
   */
  askBeforeSending: boolean
}

export type StudioAnnotationChip = CodevalanchePreviewAnnotationChip & {
  image: StudioAnnotationChipImage | null
  /** Host-only identity of the original measurement. Never included in evidence. */
  recheck?: { scope: string; epoch: number }
  previousPickId?: string | null
}

export type StudioAnnotationChipPatch = {
  image?: StudioAnnotationChipImage | null
  source?: CodevalancheVerifiedPreviewSource | null
}

export type StudioAnnotationChipAdmission =
  /** `update` adds what arrives later (the picture, the source file) to THIS chip, in the conversation it was added to. */
  | { added: true; update: (patch: StudioAnnotationChipPatch) => boolean }
  | { added: false; reason: "duplicate" | "full" }

/** Annotation wave 2: a chip already sent, still numbered on the page while (and after) the agent works on it. */
export type StudioAnnotationSentMark = Pick<StudioAnnotationChip, "id" | "evidence" | "previewKey" | "recheck"> & { state: "working" | "done" }

/** What annotate mode talks to: the chips of the conversation on screen. */
export type StudioAnnotationChipSink = {
  chips: readonly StudioAnnotationChip[]
  /** Annotation wave 2: what this conversation last sent; drawn only while no new chip waits. */
  sent: readonly StudioAnnotationSentMark[]
  /**
   * `quiet`: the person is writing the note on the page (annotation wave 1),
   * so the composer does not take the keyboard from them.
   */
  add: (chip: StudioAnnotationChip, options?: { quiet?: boolean }) => StudioAnnotationChipAdmission
  /**
   * Annotation wave 1, the arrow keys: the chip of pick `pickId` becomes this
   * chip, in its place and with its note. Not found: added like a new pick.
   */
  replaceByPick: (pickId: string, chip: StudioAnnotationChip, options?: { quiet?: boolean }) => StudioAnnotationChipAdmission
  /** Annotation wave 1: the note written on the page, on every chip of these picks. */
  noteByPicks: (previewKey: string, pickIds: readonly string[], note: string, tweaks?: StudioAnnotationChip["tweaks"]) => void
  /** A short sentence for the person (a refused pick), shown where they are looking. */
  notify: (message: string) => void
}

export const StudioAnnotationChipsContext = createContext<StudioAnnotationChipSink | null>(null)

const NO_CHIPS: readonly StudioAnnotationChip[] = Object.freeze([])

export function useStudioAnnotationChips(input: {
  conversationKey: string
  /** A chip was added to the conversation on screen. */
  onAdded?: () => void
  onNotice?: (message: string) => void
}) {
  const storeRef = useRef(new Map<string, readonly StudioAnnotationChip[]>())
  // Annotation wave 2: the chips each conversation last sent, as numbers still on the page.
  const sentRef = useRef(new Map<string, { turnId: string; marks: readonly StudioAnnotationSentMark[] }>())
  // The in-app answer to "ask" (never a native dialog): per conversation, off
  // until the person switches it on, and off again once the chips are sent.
  const includePicturesRef = useRef(new Map<string, boolean>())
  const [, setVersion] = useState(0)
  const bump = useCallback(() => setVersion((version) => version + 1), [])
  const latestRef = useRef(input)
  latestRef.current = input

  useEffect(() => {
    const store = storeRef.current
    return () => {
      for (const chips of store.values()) revokeChipImages(chips)
      store.clear()
    }
  }, [])

  const update = useCallback((conversationKey: string, chipId: string, patch: StudioAnnotationChipPatch) => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const index = current.findIndex((chip) => chip.id === chipId)
    if (index === -1) {
      // Removed or sent while the picture was being made: nobody will show it.
      if (patch.image) URL.revokeObjectURL(patch.image.previewUrl)
      return false
    }
    const chip = current[index]
    if (patch.image !== undefined && chip.image && chip.image.previewUrl !== patch.image?.previewUrl) {
      URL.revokeObjectURL(chip.image.previewUrl)
    }
    const next = [...current]
    next[index] = { ...chip, ...patch }
    storeRef.current.set(conversationKey, next)
    bump()
    return true
  }, [bump])

  const add = useCallback((conversationKey: string, chip: StudioAnnotationChip): StudioAnnotationChipAdmission => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const result = addCodevalanchePreviewAnnotationChip(current, chip)
    if (!result.added) {
      // The note card has a fresh id even on a duplicate click. The old card
      // can still send its closing note just after the new selection.
      if (result.reason === "duplicate" && chip.evidence.pickId) {
        const index = current.findIndex((item) => isSameCodevalanchePreviewAnnotationChipTarget(item, chip))
        if (index >= 0) {
          const previous = current[index]
          const next = [...current]
          next[index] = {
            ...previous,
            // A duplicate focus must not transfer an old measurement to a new tab or session.
            recheck: previous.previewKey === chip.previewKey && previous.recheck?.scope === chip.recheck?.scope
              ? previous.recheck : undefined,
            previewKey: chip.previewKey,
            previousPickId: previous.previewKey === chip.previewKey ? previous.evidence.pickId : null,
            evidence: { ...previous.evidence, previewKey: chip.evidence.previewKey, pickId: chip.evidence.pickId },
          }
          storeRef.current.set(conversationKey, next)
          bump()
        }
      }
      return { added: false, reason: result.reason }
    }
    storeRef.current.set(conversationKey, result.chips)
    bump()
    return { added: true, update: (patch) => update(conversationKey, chip.id, patch) }
  }, [bump, update])

  const replaceByPick = useCallback((conversationKey: string, pickId: string, chip: StudioAnnotationChip): StudioAnnotationChipAdmission => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const index = current.findIndex((existing) => existing.previewKey === chip.previewKey && existing.evidence.pickId === pickId)
    if (index === -1) return add(conversationKey, chip)
    const previous = current[index]
    const others = current.filter((_, position) => position !== index)
    // Landing on another mark focuses that target and preserves both drafts.
    const result = addCodevalanchePreviewAnnotationChip(others, { ...chip, note: chip.note ?? previous.note ?? null })
    if (!result.added) return add(conversationKey, chip)
    revokeChipImages([previous])
    const next = [...others]
    next.splice(index, 0, result.chips[result.chips.length - 1])
    storeRef.current.set(conversationKey, next)
    bump()
    return { added: true, update: (patch) => update(conversationKey, chip.id, patch) }
  }, [add, bump, update])

  const noteByPicks = useCallback((conversationKey: string, previewKey: string, pickIds: readonly string[], note: string, tweaks?: StudioAnnotationChip["tweaks"]) => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const ids = new Set(pickIds.filter(Boolean))
    const text = note.trim() ? note : null
    const matches = (chip: StudioAnnotationChip) => chip.previewKey === previewKey &&
      (ids.has(chip.evidence.pickId ?? "") || ids.has(chip.previousPickId ?? ""))
    if (!current.some(matches)) return
    storeRef.current.set(conversationKey, current.map((chip) => matches(chip)
      ? { ...chip, previousPickId: null, note: text ?? chip.note, tweaks: tweaks?.length ? tweaks : chip.tweaks }
      : chip))
    bump()
  }, [bump])

  const remove = useCallback((conversationKey: string, chipId: string) => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const removed = current.filter((chip) => chip.id === chipId)
    if (removed.length === 0) return
    revokeChipImages(removed)
    const remaining = current.filter((chip) => chip.id !== chipId)
    storeRef.current.set(conversationKey, remaining)
    if (remaining.length === 0) includePicturesRef.current.delete(conversationKey)
    bump()
  }, [bump])

  /** The chips a turn carried leave the composer, and their markers with them. */
  const clear = useCallback((conversationKey: string, chipIds: readonly string[], turnId?: string, sentKey = conversationKey) => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const ids = new Set(chipIds)
    const removed = current.filter((chip) => ids.has(chip.id))
    if (removed.length === 0) return
    // Annotation wave 2: what was just sent keeps its numbers on the page, as
    // a request being worked on, until the turn ends (settleSent) and the next one is sent.
    if (turnId) {
      sentRef.current.set(sentKey, { turnId, marks: removed.map((chip) => ({
        id: chip.id, evidence: chip.evidence, previewKey: chip.previewKey, recheck: chip.recheck, state: "working" as const,
      })) })
    } else sentRef.current.delete(sentKey)
    revokeChipImages(removed)
    const remaining = current.filter((chip) => !ids.has(chip.id))
    storeRef.current.set(conversationKey, remaining)
    if (remaining.length === 0) includePicturesRef.current.delete(conversationKey)
    bump()
  }, [bump])

  /** A cancelled or failed request must never look completed. */
  const settleSent = useCallback((conversationKey: string, turnId: string, completed: boolean) => {
    const sent = sentRef.current.get(conversationKey)
    if (!sent || sent.turnId !== turnId || sent.marks.every((mark) => mark.state === "done")) return
    if (!completed) sentRef.current.delete(conversationKey)
    else sentRef.current.set(conversationKey, { turnId, marks: sent.marks.map((mark) => ({ ...mark, state: "done" as const })) })
    bump()
  }, [bump])

  /**
   * H-A8: an explicit New task empties ONE draft: its chips (pictures revoked)
   * and its "Include pictures" answer, beside the words and files the composer
   * empties. A picture or source still being made for a forgotten chip finds
   * no chip and is released by `update`, never put back. Navigation does not
   * call this, so other conversations' drafts stay.
   */
  const forget = useCallback((conversationKey: string) => {
    const current = storeRef.current.get(conversationKey) ?? NO_CHIPS
    const hadPictureChoice = includePicturesRef.current.delete(conversationKey)
    const hadSent = sentRef.current.delete(conversationKey)
    if (current.length === 0 && !hadPictureChoice && !hadSent) return
    revokeChipImages(current)
    storeRef.current.delete(conversationKey)
    bump()
  }, [bump])

  const conversationKey = input.conversationKey
  const chips = storeRef.current.get(conversationKey) ?? NO_CHIPS
  const sent = sentRef.current.get(conversationKey)?.marks ?? NO_SENT
  const sink = useMemo<StudioAnnotationChipSink>(() => ({
    chips,
    sent,
    add: (chip, options) => {
      const admission = add(conversationKey, chip)
      if (admission.added && !options?.quiet) latestRef.current.onAdded?.()
      return admission
    },
    replaceByPick: (pickId, chip, options) => {
      const admission = replaceByPick(conversationKey, pickId, chip)
      if (admission.added && !options?.quiet) latestRef.current.onAdded?.()
      return admission
    },
    noteByPicks: (previewKey, pickIds, note, tweaks) => noteByPicks(conversationKey, previewKey, pickIds, note, tweaks),
    notify: (message) => latestRef.current.onNotice?.(message),
  }), [add, chips, conversationKey, noteByPicks, replaceByPick, sent])

  return {
    chips,
    sink,
    /** "Include pictures", for the conversation on screen. */
    includePictures: includePicturesRef.current.get(conversationKey) === true,
    setIncludePictures: useCallback((value: boolean) => {
      includePicturesRef.current.set(conversationKey, value)
      bump()
    }, [bump, conversationKey]),
    readIncludePictures: useCallback((key: string) => includePicturesRef.current.get(key) === true, []),
    remove: useCallback((chipId: string) => remove(conversationKey, chipId), [conversationKey, remove]),
    clear,
    forget,
    settleSent,
    /** The chips of any conversation, read at the moment of a send. */
    read: useCallback((key: string) => storeRef.current.get(key) ?? NO_CHIPS, []),
  }
}

const NO_SENT: readonly StudioAnnotationSentMark[] = []

function revokeChipImages(chips: readonly StudioAnnotationChip[]) {
  for (const chip of chips) {
    if (chip.image) URL.revokeObjectURL(chip.image.previewUrl)
  }
}
