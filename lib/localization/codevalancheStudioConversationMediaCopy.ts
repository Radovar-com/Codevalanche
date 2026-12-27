import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function studioConversationMediaCopy(locale: CodevalancheUiLocaleTag) {
  return {
    compare: readCodevalancheText(locale, "copy.media.compare"),
    slider: readCodevalancheText(locale, "copy.media.slider"),
    sideBySide: readCodevalancheText(locale, "copy.media.sideBySide"),
    overlay: readCodevalancheText(locale, "copy.media.overlay"),
    dock: readCodevalancheText(locale, "copy.media.dock"),
    resize: readCodevalancheText(locale, "copy.media.resize"),
    previous: readCodevalancheText(locale, "copy.media.previous"),
    next: readCodevalancheText(locale, "copy.media.next"),
    seekAudio: readCodevalancheText(locale, "copy.media.seekAudio"),
    audioUnavailable: readCodevalancheText(locale, "copy.media.audioUnavailable"),
  }
}
