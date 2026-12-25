"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import {
  CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY,
  type CodevalanchePreviewAnnotationTweak,
  type CodevalanchePreviewAnnotationTweakButton,
  type CodevalanchePreviewInspectorElementEvidence,
  type CodevalanchePreviewInspectorHostMessage,
  type CodevalanchePreviewInspectorPointer,
} from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import type { StudioAnnotationChip, StudioAnnotationChipSink } from "@/app/studio/_components/containers/useStudioAnnotationChips.ts"

/**
 * THE NOTE BESIDE A MARKED ELEMENT (annotation wave 1 and 2).
 *
 * The note belongs to the Studio's window: `CodevalancheStudioAnnotationNoteCard`
 * draws it and this hook keeps it. The page says which element was picked and
 * shows the changes it is asked to show; the words, and what the quick tweaks
 * changed, are only ever written here.
 *
 * Every letter goes straight onto the element's chip in the composer. There is
 * no moment of "saving" at which words could go missing: a page that reloads, a
 * tab that changes or a conversation left finds them on the chip.
 *
 * Only a person marks. While annotate mode is on the window has the pointer
 * over the page (`point`), so it knows when the person presses there; for a
 * native tab the shell says it. A pick no press led to opens nothing, and
 * leaves an open note as it is.
 */

type TweakProperty = CodevalanchePreviewAnnotationTweak["property"]
type NotePick = {
  pickId: string
  evidence: CodevalanchePreviewInspectorElementEvidence
  tweaks: readonly CodevalanchePreviewAnnotationTweak[]
  /** What the chip said before this note; Escape puts it back. */
  before: Pick<StudioAnnotationChip, "note" | "tweaks">
}
export type StudioAnnotationNote = {
  previewKey: string
  text: string
  picks: readonly NotePick[]
  /** The page's own picture is taken: the note may now be laid over a native page. */
  settled: boolean
}

const MAX_NOTE_PICKS = 8
const MAX_TWEAK_WORDS = 300
/** How long the page has to answer a press or an arrow with its pick. */
const PICK_ANSWER_MS = 2_000
/** The style a button changes, by how much, and where the element's own value is. */
const TWEAK_STEPS: Partial<Record<CodevalanchePreviewAnnotationTweakButton, { property: "font-size" | "padding" | "border-radius"; step: number }>> = {
  smaller: { property: "font-size", step: -1 },
  larger: { property: "font-size", step: 1 },
  tighter: { property: "padding", step: -2 },
  looser: { property: "padding", step: 2 },
  squarer: { property: "border-radius", step: -2 },
  rounder: { property: "border-radius", step: 2 },
}

/** A value as the page's styles say it; anything that is not shaped like one is left out. */
function readOwnValue(evidence: CodevalanchePreviewInspectorElementEvidence, property: TweakProperty): string {
  if (property === "text") return (evidence.words ?? "").slice(0, MAX_TWEAK_WORDS)
  const style = evidence.style
  const value = property === "color" ? style?.color
    : property === "background-color" ? style?.backgroundColor
      : property === "font-size" ? style?.fontSize
        : property === "padding" ? style?.padding
          : style?.borderRadius
  return typeof value === "string" && /^[a-z0-9#%.,/()\s-]{1,80}$/iu.test(value) ? value : ""
}

/** What the element shows now: the last change, or its own value. */
export function readStudioAnnotationNoteValue(pick: NotePick, property: TweakProperty): string {
  return pick.tweaks.find((tweak) => tweak.property === property)?.to ?? readOwnValue(pick.evidence, property)
}

export function useStudioAnnotationNote(input: {
  chipSink: StudioAnnotationChipSink | null
  sendHostMessage: (message: CodevalanchePreviewInspectorHostMessage) => boolean
  /** Annotate mode is on and this surface is the one on screen. */
  active: boolean
}) {
  const [note, setNote] = useState<StudioAnnotationNote | null>(null)
  const noteRef = useRef(note)
  const askedAtRef = useRef(Number.NEGATIVE_INFINITY)
  const latestRef = useRef(input)
  latestRef.current = input

  const show = useCallback((next: StudioAnnotationNote | null) => {
    noteRef.current = next
    setNote(next)
  }, [])
  /** The note as it now reads, on screen and on its chips at once. */
  const write = useCallback((next: StudioAnnotationNote) => {
    show(next)
    for (const pick of next.picks) latestRef.current.chipSink?.noteByPicks(next.previewKey, [pick.pickId], next.text, pick.tweaks)
  }, [show])

  const endTweaks = useCallback((current: StudioAnnotationNote, keep: boolean) => {
    if (!current.picks.some((pick) => pick.tweaks.length > 0)) return
    latestRef.current.sendHostMessage({ [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "tweaks_end", keep })
  }, [])

  /** Keep: the chips have it all already. Not kept (Escape): the chips and the page go back to what they were. */
  const close = useCallback((keep: boolean) => {
    const current = noteRef.current
    if (!current) return
    endTweaks(current, keep)
    show(null)
    if (keep) return
    for (const pick of current.picks) {
      latestRef.current.chipSink?.noteByPicks(current.previewKey, [pick.pickId], pick.before.note ?? "", pick.before.tweaks ?? [])
    }
  }, [endTweaks, show])

  /** Whether a pick the page reports may be taken: once for each press or arrow. */
  const admits = useCallback((pressed: boolean) => {
    const asked = performance.now() - askedAtRef.current < PICK_ANSWER_MS
    askedAtRef.current = Number.NEGATIVE_INFINITY
    return asked || pressed
  }, [])

  const point = useCallback((pointer: CodevalanchePreviewInspectorPointer) => {
    if (pointer.phase === "up") askedAtRef.current = performance.now()
    latestRef.current.sendHostMessage({ [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "pointer", ...pointer })
  }, [])

  /** A pick became a chip, or landed on one that waits already (`existing`). */
  const open = useCallback((
    evidence: CodevalanchePreviewInspectorElementEvidence,
    previewKey: string,
    existing: StudioAnnotationChip | null,
  ) => {
    const pickId = evidence.pickId
    if (!pickId) return
    const current = noteRef.current?.previewKey === previewKey ? noteRef.current : null
    const before = { note: existing?.note ?? null, tweaks: existing?.tweaks ?? null }
    // Shift: one more element under this note, unless it has words of its own (they are kept).
    if (current && evidence.extend && !existing?.note && current.picks.length < MAX_NOTE_PICKS) {
      write({ ...current, picks: [...current.picks, { pickId, evidence, tweaks: existing?.tweaks ?? [], before }] })
      return
    }
    const [only, ...others] = current?.picks ?? []
    if (current && only && !others.length && !existing && evidence.replacesPickId === only.pickId) {
      // The arrows moved the pick: its words go along, a tweak stays undone on the element it left.
      endTweaks(current, false)
      write({ ...current, settled: false, picks: [{ pickId, evidence, tweaks: [], before: only.before }] })
      return
    }
    close(true)
    show({ previewKey, text: existing?.note ?? "", settled: false, picks: [{ pickId, evidence, tweaks: existing?.tweaks ?? [], before }] })
  }, [close, endTweaks, show, write])

  const settle = useCallback((pickId: string) => {
    const current = noteRef.current
    if (current && !current.settled && current.picks.some((pick) => pick.pickId === pickId)) show({ ...current, settled: true })
  }, [show])

  const setText = useCallback((text: string) => {
    if (noteRef.current) write({ ...noteRef.current, text })
  }, [write])

  const tweak = useCallback((property: TweakProperty, value: string) => {
    const current = noteRef.current
    if (!current) return
    const to = value.slice(0, property === "text" ? MAX_TWEAK_WORDS : 80)
    latestRef.current.sendHostMessage({
      [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "tweak", pickIds: current.picks.map((pick) => pick.pickId), property, value: to,
    })
    write({
      ...current,
      picks: current.picks.map((pick) => {
        const from = pick.tweaks.find((made) => made.property === property)?.from ?? readOwnValue(pick.evidence, property)
        const rest = pick.tweaks.filter((made) => made.property !== property)
        return { ...pick, tweaks: from === to ? rest : [...rest, { property, from, to }] }
      }),
    })
  }, [write])

  const step = useCallback((button: CodevalanchePreviewAnnotationTweakButton) => {
    const change = TWEAK_STEPS[button]
    const first = noteRef.current?.picks[0]
    if (!change || !first) return
    const now = Number.parseFloat(readStudioAnnotationNoteValue(first, change.property)) || 0
    tweak(change.property, `${Math.max(0, Math.round(now + change.step))}px`)
  }, [tweak])

  const move = useCallback((direction: "parent" | "child") => {
    askedAtRef.current = performance.now()
    latestRef.current.sendHostMessage({ [CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY]: true, type: "move_pick", direction })
  }, [])

  // The note goes with its chips (sent, removed, another conversation) and with annotate mode; the words stay where they are.
  const chips = input.chipSink?.chips
  useEffect(() => {
    const current = noteRef.current
    if (!current) return
    const waiting = new Set(chips?.filter((chip) => chip.previewKey === current.previewKey).map((chip) => chip.evidence.pickId))
    if (!input.active || !current.picks.some((pick) => waiting.has(pick.pickId))) close(true)
  }, [chips, close, input.active])

  return { note, admits, open, settle, setText, tweak, step, move, point, close }
}
