import { isCodevalancheShortcutRecorderTarget } from "@/lib/ui/keyboard-keymap.ts"

const INLINE_ESCAPE_ATTRIBUTE = "data-settings-inline-escape"

/**
 * Props for a Settings field (or its form) whose Escape cancels only that edit.
 * The dialog hears Escape on the document before the field does, so the field's
 * own `stopPropagation` is too late: without this mark one Escape cancels the
 * edit and closes Settings as well.
 */
export function codevalancheSettingsInlineEscape(active = true) {
  return active ? { [INLINE_ESCAPE_ATTRIBUTE]: "" } : {}
}

/** The Settings dialog's `onEscapeKeyDown`: an edit in progress takes the key. */
export function keepCodevalancheSettingsOpenForInlineEscape(event: KeyboardEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest(`[${INLINE_ESCAPE_ATTRIBUTE}]`) || isCodevalancheShortcutRecorderTarget(target)) event.preventDefault()
}
