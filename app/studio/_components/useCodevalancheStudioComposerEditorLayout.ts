"use client"

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { CHAT_INPUT_MIN_ROWS } from "./codevalancheStudioChatPanelShared"

/**
 * Seven and a HALF lines, not eight.
 *
 * At a whole number of lines the box looks complete: the last line sits neatly
 * against the bottom edge and nothing on screen says the draft continues, so a
 * reader stops scrolling with text still below. Cutting the eighth line through
 * the middle is the affordance — a half-rendered line is unambiguous, costs no
 * chrome, and survives every theme.
 */
const CHAT_INPUT_MAX_ROWS = 7.5
/** Used only when the element reports no line height or padding in pixels (not laid out yet). */
const CHAT_INPUT_LINE_HEIGHT_PX = 22
const CHAT_INPUT_VERTICAL_PADDING_PX = 10

/**
 * The CSS custom property, set on the editor row, holding the editor's height
 * with ONE line of text. Send's slot is that tall and sits at the bottom of the
 * row (CodevalancheStudioComposerEditorRow.tsx), so Send is centred on the
 * draft's last line however many lines the draft has.
 */
const CODEVALANCHE_STUDIO_COMPOSER_EDITOR_LINE_BOX_VAR = "--cv-composer-editor-line-box"

/**
 * Sizes the composer textarea. The editor ALWAYS stays beside Send (owner,
 * 10 Oct 2026, "like Claude"): the text wraps at the editor's own width, i.e.
 * before Send, the editor grows a line at a time up to seven and a half lines
 * and then scrolls, and Send stays at the right, on the last line. This
 * replaces the stacked editor of 7 Oct, which unwrapped the row the moment the
 * draft needed a second line: the text took the card's full width and Send
 * dropped onto a row of its own.
 *
 * It also publishes the editor's one-line height on the row
 * (CODEVALANCHE_STUDIO_COMPOSER_EDITOR_LINE_BOX_VAR), from the textarea's real
 * line height and padding and the density minimum, so Send's slot follows any
 * chat font size and density. With one line the slot is exactly the editor, so
 * Send is centred on that line as before; with more, it is the bottom line.
 *
 * The line height and the padding are read from the element, not assumed: the composer's stylesheet sets the line
 * at `--chat-font-size-px * 22 / 14` and the class sets the padding at what is left of the 32 px control around
 * that line (5 px at the default size), so one line is exactly as tall as Send at every text size, and the cap
 * is seven and a half of the lines actually drawn (16 Nov 2026: the rows were counted at a fixed 20 px, so the
 * box stopped at 160 px, a little under seven lines of the real 22, and did not grow with the text size).
 *
 * The text size setting writes its variables on the root element's style; the sizer measures again when that
 * changes, so the box never keeps the height of the previous size.
 *
 * A layout effect, so the height lands in the same frame as the keystroke: no
 * flash of the wrong height, and no animation to reduce.
 */
export function useCodevalancheStudioComposerEditorLayout(input: {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  value: string
  densityScale: number
  /** Starting or ending a recording re-measures the editor. */
  isVoiceRecording: boolean
  /** Anything else that re-parents or restyles the editor (the new-task placement). */
  layoutKey: unknown
}): void {
  const { textareaRef, value, densityScale, isVoiceRecording, layoutKey } = input
  // The row's width: a narrower panel wraps the draft onto more lines, a wider
  // one onto fewer. Width changes only -- the row's height follows the editor.
  const [rowWidth, setRowWidth] = useState(0)
  useEffect(() => {
    const row = textareaRef.current?.parentElement
    if (!row || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0)
      setRowWidth((current) => (current === width ? current : width))
    })
    observer.observe(row)
    return () => observer.disconnect()
  }, [textareaRef, layoutKey])

  // The root's inline style is where the appearance runtime writes the text size (and density) variables.
  const [rootStyleVersion, setRootStyleVersion] = useState(0)
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return
    const observer = new MutationObserver(() => setRootStyleVersion((current) => current + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] })
    return () => observer.disconnect()
  }, [])

  const metricsRef = useRef<{ minHeight: number; maxHeight: number; maxSafeSingleLineChars: number } | null>(null)
  const expandedRef = useRef(false)

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    const computed = window.getComputedStyle(textarea)
    const lineHeight = Number.parseFloat(computed.lineHeight) || CHAT_INPUT_LINE_HEIGHT_PX
    const paddingTop = Number.parseFloat(computed.paddingTop), paddingBottom = Number.parseFloat(computed.paddingBottom)
    const padding = Number.isFinite(paddingTop) && Number.isFinite(paddingBottom) ? paddingTop + paddingBottom : CHAT_INPUT_VERTICAL_PADDING_PX
    const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0
    const paddingRight = Number.parseFloat(computed.paddingRight) || 0
    const fontSize = Number.parseFloat(computed.fontSize) || 14
    const innerWidth = Math.max(0, textarea.clientWidth - paddingLeft - paddingRight)
    // Conservative upper bound per UTF-16 code unit (covers uppercase W, CJK, and wide glyphs).
    // Skipping forced `scrollHeight` reflow is safe only when wrapping is impossible at this width/font size.
    const maxSafeSingleLineChars = innerWidth > 0 ? Math.floor(innerWidth / (fontSize * 1.25)) : 0
    const oneLineHeight = lineHeight + padding
    const minHeight = CHAT_INPUT_MIN_ROWS * lineHeight + padding
    const maxHeight = CHAT_INPUT_MAX_ROWS * lineHeight + padding
    metricsRef.current = { minHeight, maxHeight, maxSafeSingleLineChars }
    textarea.style.minHeight = `${minHeight}px`
    textarea.style.maxHeight = `${maxHeight}px`
    const editorRow = textarea.closest<HTMLElement>('[data-testid="codevalanche-composer-editor-row"]') ?? textarea.parentElement
    editorRow?.style.setProperty(CODEVALANCHE_STUDIO_COMPOSER_EDITOR_LINE_BOX_VAR, `${Math.max(minHeight, oneLineHeight)}px`)
    // Re-measure on container/font/density resize.
    expandedRef.current = true
  }, [textareaRef, densityScale, layoutKey, rowWidth, rootStyleVersion])

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    const metrics = metricsRef.current
    if (!textarea || !metrics) return
    const { minHeight, maxHeight, maxSafeSingleLineChars } = metrics
    // Fast path for short single-line typing: skip synchronous forced reflow (`scrollHeight`)
    // whenever the box is already at minHeight and the text cannot wrap at this width/font size.
    const canWrap = value.length > maxSafeSingleLineChars || value.includes("\n")
    if (!canWrap && !expandedRef.current) {
      if (textarea.style.height !== `${minHeight}px`) textarea.style.height = `${minHeight}px`
      if (textarea.style.overflowY !== "hidden") textarea.style.overflowY = "hidden"
      return
    }
    // Collapsed to the minimum first, so a draft that got shorter shrinks too.
    textarea.style.height = `${minHeight}px`
    textarea.style.overflowY = "hidden"
    const scrollHeight = textarea.scrollHeight
    const nextHeight = Math.min(scrollHeight, maxHeight)
    const clampedHeight = Math.max(minHeight, nextHeight)
    expandedRef.current = clampedHeight > minHeight || scrollHeight > maxHeight
    textarea.style.height = `${clampedHeight}px`
    textarea.style.overflowY = scrollHeight > maxHeight ? "auto" : "hidden"
  }, [textareaRef, value, densityScale, isVoiceRecording, layoutKey, rowWidth, rootStyleVersion])
}
