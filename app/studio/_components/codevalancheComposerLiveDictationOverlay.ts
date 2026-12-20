/**
 * Provisional dictated words, drawn muted in the composer, and "Listening" in
 * an empty one (owner, 11 Oct 2026: the words appear while you speak, like
 * Claude, and settle when you pause).
 *
 * A textarea cannot colour part of its text. While provisional words exist,
 * the textarea's own glyphs are made transparent (its caret and selection
 * stay) and a mirror beside it draws the same text on top: settled words in
 * the editor's colour, provisional ones muted. The mirror copies the
 * textarea's box, font and scroll position, wraps the same way, takes no
 * input, and is hidden from assistive technology — the textarea still holds
 * the real text.
 *
 * WHY PLAIN DOM. The recorder that knows the words lives in the run bar, and
 * the editor row above it is a file every composer lane touches. Driving the
 * mirror from here keeps range/ASR ownership outside the editor. The textarea
 * only invalidates presentation after a committed external value change.
 * Nothing is drawn when there are no
 * provisional words, or when the draft on screen is not the one the range was
 * computed for, so a stale range can never paint over what the user typed.
 */

export type CodevalancheLiveDictationOverlayPreview = {
  readonly value: string
  readonly provisionalStart: number
  readonly provisionalEnd: number
}

export type CodevalancheLiveDictationOverlay = {
  update(preview: CodevalancheLiveDictationOverlayPreview): void
  dispose(): void
}

const MIRRORED_PROPERTIES = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "letterSpacing", "wordSpacing",
  "lineHeight", "textTransform", "textIndent", "textAlign", "tabSize",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
] as const

const activeOverlays = new WeakMap<HTMLTextAreaElement, { overlay: CodevalancheLiveDictationOverlay; invalidate(): void }>()

/** React may change value without dispatching a native input event. */
export function invalidateCodevalancheLiveDictationOverlayForValue(textarea: HTMLTextAreaElement | null): void {
  if (textarea) activeOverlays.get(textarea)?.invalidate()
}

export function attachCodevalancheLiveDictationOverlay(
  textarea: HTMLTextAreaElement,
  labels: { readonly listening: string },
): CodevalancheLiveDictationOverlay {
  activeOverlays.get(textarea)?.overlay.dispose()
  const savedPlaceholder = textarea.getAttribute("placeholder")
  let savedColor = textarea.style.color
  let savedCaret = textarea.style.caretColor
  textarea.setAttribute("placeholder", labels.listening)
  let mirror: HTMLDivElement | null = null
  let disposed = false
  let previewValue: string | null = null
  let ownsColor = false
  let writtenCaret: string | null = null
  const ownsSurface = () => activeOverlays.get(textarea)?.overlay === overlay

  const followScroll = () => {
    if (mirror) mirror.scrollTop = textarea.scrollTop
  }

  function hide() {
    if (mirror) {
      mirror.remove()
      mirror = null
      textarea.removeEventListener("scroll", followScroll)
    }
    if (ownsSurface()) {
      if (ownsColor && textarea.style.color === "transparent") textarea.style.color = savedColor
      if (writtenCaret !== null && textarea.style.caretColor === writtenCaret) textarea.style.caretColor = savedCaret
    }
    ownsColor = false
    writtenCaret = null
    previewValue = null
  }

  const invalidate = () => {
    if (!disposed && ownsSurface() && previewValue !== null && textarea.value !== previewValue) hide()
  }

  function update(preview: CodevalancheLiveDictationOverlayPreview) {
    if (disposed || !ownsSurface()) return
    const parent = textarea.parentElement
    if (!parent || textarea.value !== preview.value || preview.provisionalEnd <= preview.provisionalStart) {
      hide()
      return
    }
    // Measured with the textarea's own colour, never the transparent one.
    if (ownsColor && textarea.style.color === "transparent") textarea.style.color = savedColor
    else savedColor = textarea.style.color
    if (writtenCaret === null || textarea.style.caretColor !== writtenCaret) savedCaret = textarea.style.caretColor
    const computed = getComputedStyle(textarea)
    if (!mirror) {
      mirror = textarea.ownerDocument.createElement("div")
      mirror.setAttribute("aria-hidden", "true")
      mirror.setAttribute("data-testid", "composer-live-dictation-overlay")
      mirror.dir = "auto"
      Object.assign(mirror.style, {
        position: "absolute",
        pointerEvents: "none",
        overflow: "hidden",
        whiteSpace: "pre-wrap",
        overflowWrap: "break-word",
        boxSizing: "border-box",
        margin: "0",
        border: "0",
        background: "transparent",
      })
      parent.appendChild(mirror)
      textarea.addEventListener("scroll", followScroll)
    }
    mirror.style.left = `${textarea.offsetLeft + textarea.clientLeft}px`
    mirror.style.top = `${textarea.offsetTop + textarea.clientTop}px`
    mirror.style.width = `${textarea.clientWidth}px`
    mirror.style.height = `${textarea.clientHeight}px`
    mirror.style.color = computed.color
    for (const property of MIRRORED_PROPERTIES) mirror.style[property] = computed[property]
    const provisional = textarea.ownerDocument.createElement("span")
    provisional.setAttribute("data-live-dictation", "provisional")
    provisional.style.color = "var(--cv-fg-muted)"
    provisional.textContent = preview.value.slice(preview.provisionalStart, preview.provisionalEnd)
    mirror.replaceChildren(
      preview.value.slice(0, preview.provisionalStart),
      provisional,
      // A trailing line break in a textarea still takes a line; so must the mirror's.
      `${preview.value.slice(preview.provisionalEnd)}\u200B`,
    )
    mirror.scrollTop = textarea.scrollTop
    textarea.style.caretColor = computed.color
    writtenCaret = textarea.style.caretColor
    textarea.style.color = "transparent"
    ownsColor = true
    previewValue = preview.value
  }

  const overlay: CodevalancheLiveDictationOverlay = {
    update,
    dispose() {
      if (disposed) return
      disposed = true
      hide()
      textarea.removeEventListener("input", invalidate)
      textarea.removeEventListener("change", invalidate)
      if (ownsSurface()) {
        if (textarea.getAttribute("placeholder") === labels.listening) {
          if (savedPlaceholder === null) textarea.removeAttribute("placeholder")
          else textarea.setAttribute("placeholder", savedPlaceholder)
        }
        activeOverlays.delete(textarea)
      }
    },
  }
  activeOverlays.set(textarea, { overlay, invalidate })
  textarea.addEventListener("input", invalidate)
  textarea.addEventListener("change", invalidate)
  return overlay
}
