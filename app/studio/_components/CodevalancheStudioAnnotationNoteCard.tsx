"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { CodevalanchePreviewAnnotationTweakButton } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { placeElement } from "@/lib/ui/place-element"
import { PLATFORM_OVERLAY_CONTENT_CLASS } from "@/lib/ui/overlay-styles"
import { PAINTED_COLORS } from "@/lib/ui/painted-colors.ts"
import { isOverStudioAnnotationPage } from "./containers/useStudioAnnotationPagePointer.ts"
import { readStudioAnnotationNoteValue, type StudioAnnotationNote, type useStudioAnnotationNote } from "./containers/useStudioAnnotationNote.ts"

const NOTE_WIDTH_PX = 304
const NOTE_GAP_PX = 8
const NOTE_MAX_CHARS = 2_000
/** Annotation wave 2: the quick tweaks, in the order the note shows them. */
const TWEAKS: ReadonlyArray<{ id: CodevalanchePreviewAnnotationTweakButton; glyph: string }> = [
  { id: "color", glyph: "A" }, { id: "background", glyph: "\u25A3" },
  { id: "smaller", glyph: "A\u2212" }, { id: "larger", glyph: "A+" },
  { id: "tighter", glyph: "\u2192\u2190" }, { id: "looser", glyph: "\u2190\u2192" },
  { id: "squarer", glyph: "\u25A1" }, { id: "rounder", glyph: "\u25CB" }, { id: "text", glyph: "\u270E" },
]

type NotePlacement = { left: number; top: number; width: number }
/** Where the card waits, unseen by the person, for its first measurement. */
const START: NotePlacement = { left: 0, top: 0, width: NOTE_WIDTH_PX }

/** Below the element when it fits, else above, else inside the top of the page; always inside the page's place. */
function placeNote(note: StudioAnnotationNote, surface: Element | null, height: number): NotePlacement {
  const area = surface?.getBoundingClientRect() ?? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth }
  const { rect, box, viewport } = note.picks[note.picks.length - 1].evidence
  const mark = box ?? rect
  // The page is drawn at the host's Fit scale, or zoomed.
  const scale = viewport.width > 0 && area.width > 0 ? area.width / viewport.width : 1
  const minLeft = Math.max(0, area.left) + NOTE_GAP_PX
  const minTop = Math.max(0, area.top) + NOTE_GAP_PX
  const width = Math.max(200, Math.min(NOTE_WIDTH_PX, Math.min(window.innerWidth, area.right) - NOTE_GAP_PX - minLeft))
  const maxLeft = Math.max(minLeft, Math.min(window.innerWidth, area.right) - NOTE_GAP_PX - width)
  const maxTop = Math.max(minTop, Math.min(window.innerHeight, area.bottom) - NOTE_GAP_PX - height)
  const above = area.top + mark.top * scale - NOTE_GAP_PX - height
  let top = area.top + (mark.top + mark.height) * scale + NOTE_GAP_PX
  if (!(top <= maxTop)) top = above >= minTop ? above : area.top + mark.top * scale + NOTE_GAP_PX
  const within = (value: number, min: number, max: number) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min
  return { left: within(area.left + mark.left * scale, minLeft, maxLeft), top: within(top, minTop, maxTop), width }
}

/**
 * The small card beside a marked element: write, Enter keeps it, Shift+Enter
 * breaks the line, Escape closes it without a note. The Studio's window draws
 * it over the page's place, for the project preview and a browser tab alike.
 */
export function CodevalancheStudioAnnotationNoteCard(input: {
  note: StudioAnnotationNote
  /** The chip numbers of its elements, as the page and the composer show them. */
  numbers: readonly number[]
  /** Where the page is drawn. */
  readSurface: () => Element | null
  /** A page in a native tab stands still under the note: nothing on it moves or changes meanwhile. */
  frozenPage: boolean
  actions: Omit<ReturnType<typeof useStudioAnnotationNote>, "note" | "admits" | "open" | "settle" | "point">
}) {
  const { note, actions, readSurface, frozenPage } = input
  const cardRef = useRef<HTMLDivElement | null>(null)
  const fieldRef = useRef<HTMLTextAreaElement | null>(null)
  const colorRef = useRef<HTMLInputElement | null>(null)
  const colorProperty = useRef<"color" | "background-color">("color")
  const [place, setPlace] = useState<(NotePlacement & { height: number }) | null>(null)
  const [field, setField] = useState<"note" | "words">("note")
  const first = note.picks[0]
  const pickIds = note.picks.map((pick) => pick.pickId).join(" ")
  const wordsButton = !frozenPage && note.picks.length === 1 && Boolean(first.evidence.words)

  const layout = useCallback(() => {
    const height = cardRef.current?.offsetHeight ?? 0
    const next = { ...placeNote(note, readSurface(), height), height }
    setPlace((current) => current && (Object.keys(next) as Array<keyof typeof next>).every((key) => current[key] === next[key]) ? current : next)
  }, [note, readSurface])
  // Before `layout` measures: the card's height follows its width.
  const at = place ?? START
  useLayoutEffect(() => placeElement(cardRef.current, { left: `${at.left}px`, top: `${at.top}px`, width: `${at.width}px` }), [at.left, at.top, at.width])
  useLayoutEffect(layout, [layout, field])
  useEffect(() => {
    window.addEventListener("resize", layout)
    return () => window.removeEventListener("resize", layout)
  }, [layout])

  // Every pick gives the keyboard to the note, wherever the press left it.
  useLayoutEffect(() => {
    setField("note")
    fieldRef.current?.focus({ preventScroll: true })
  }, [pickIds])

  // A press anywhere else in the window is done with the note; its words are on the chip.
  // A press on the live page goes on marking there (`useStudioAnnotationPagePointer`).
  const { close } = actions
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      if (!frozenPage && isOverStudioAnnotationPage(event, readSurface())) return
      if (event.target instanceof Node && !cardRef.current?.contains(event.target)) close(true)
    }
    document.addEventListener("pointerdown", onDown, true)
    return () => document.removeEventListener("pointerdown", onDown, true)
  }, [close, frozenPage, readSurface])

  const focusNote = () => fieldRef.current?.focus({ preventScroll: true })
  const pressTweak = (id: CodevalanchePreviewAnnotationTweakButton) => {
    if (id === "text") {
      setField("words")
      return
    }
    if (id === "color" || id === "background") {
      const picker = colorRef.current
      if (!picker) return
      colorProperty.current = id === "color" ? "color" : "background-color"
      picker.value = toHexColor(readStudioAnnotationNoteValue(first, colorProperty.current))
      try { picker.showPicker() } catch { picker.click() }
      return
    }
    actions.step(id)
    focusNote()
  }

  return createPortal(
    <>
      {/* Told to the native tab once its picture is taken: something lies over the page. */}
      {frozenPage && note.settled && place ? (
        <div data-codevalanche-floating-layer="annotation-note" aria-hidden="true" className="pointer-events-none fixed"
          ref={node => placeElement(node, { left: `${place.left}px`, top: `${place.top}px`, width: `${place.width}px`, height: `${place.height}px` })} />
      ) : null}
      <div
        ref={cardRef}
        role="dialog"
        aria-label={studioT("studio.previewAnnotation.note.placeholder")}
        data-testid="codevalanche-annotation-note"
        className={`${PLATFORM_OVERLAY_CONTENT_CLASS} fixed grid gap-2 p-3`}
      >
        <div className="flex items-start gap-2">
          <span className="shrink-0 text-platform-caption font-semibold tabular-nums text-[var(--codevalanche-teal)]">{input.numbers.join("+")}</span>
          <Textarea
            ref={fieldRef}
            variant="bare"
            rows={1}
            dir="auto"
            maxLength={NOTE_MAX_CHARS}
            value={note.text}
            placeholder={studioT("studio.previewAnnotation.note.placeholder")}
            aria-label={studioT("studio.previewAnnotation.note.placeholder")}
            data-testid="codevalanche-annotation-note-field"
            className="max-h-32 flex-1 resize-none overflow-y-auto text-platform-body text-[var(--cv-fg)]"
            onChange={(event) => actions.setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if ((event.key === "Enter" && !event.shiftKey) || event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                close(event.key === "Enter")
              } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !note.text && note.picks.length === 1 && !frozenPage) {
                event.preventDefault()
                actions.move(event.key === "ArrowUp" ? "parent" : "child")
              }
            }}
          />
        </div>
        {field === "words" ? (
          <Input
            autoFocus
            dir="auto"
            value={readStudioAnnotationNoteValue(first, "text")}
            aria-label={studioT("studio.previewAnnotation.tweak.text")}
            data-testid="codevalanche-annotation-note-words"
            onFocus={(event) => event.target.select()}
            onChange={(event) => actions.tweak("text", event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return
              event.preventDefault()
              event.stopPropagation()
              if (event.key === "Escape") actions.tweak("text", first.evidence.words ?? "")
              setField("note")
              focusNote()
            }}
          />
        ) : null}
        {frozenPage ? null : (
          <div className="flex gap-1 border-t border-[var(--cv-border-subtle)] pt-2">
            <Input
              ref={colorRef}
              type="color"
              tabIndex={-1}
              aria-hidden="true"
              data-testid="codevalanche-annotation-note-color"
              className="pointer-events-none absolute size-0 border-0 p-0 opacity-0"
              onChange={(event) => actions.tweak(colorProperty.current, event.target.value)}
            />
            {TWEAKS.filter((tweak) => tweak.id !== "text" || wordsButton).map((tweak) => (
              <Button
                key={tweak.id}
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid={`codevalanche-annotation-note-tweak-${tweak.id}`}
                aria-label={studioT(`studio.previewAnnotation.tweak.${tweak.id}`)}
                title={studioT(`studio.previewAnnotation.tweak.${tweak.id}`)}
                onClick={() => pressTweak(tweak.id)}
              >
                <span aria-hidden="true">{tweak.glyph}</span>
              </Button>
            ))}
          </div>
        )}
        {/* The keys it names move and add elements on a live page. */}
        {frozenPage ? null : <p className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.previewAnnotation.note.hint")}</p>}
      </div>
    </>,
    document.body,
  )
}

function toHexColor(value: string) {
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/iu.exec(value)
  if (!match) return /^#[0-9a-f]{6}$/iu.test(value) ? value : PAINTED_COLORS.annotationUnknownColor
  return `#${match.slice(1, 4).map((part) => Math.min(255, Number(part)).toString(16).padStart(2, "0")).join("")}`
}
