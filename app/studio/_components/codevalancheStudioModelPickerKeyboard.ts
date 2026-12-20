export type CodevalancheModelPickerKeyboardIntent = "next" | "previous" | "first" | "last"
export type CodevalancheModelPickerHorizontalIntent = "open-submenu" | "close-submenu"

export function consumeCodevalancheModelPickerSuppressedFocus(
  suppressNextFocus: { current: boolean },
): boolean {
  if (!suppressNextFocus.current) return false
  suppressNextFocus.current = false
  return true
}

export function restoreCodevalancheModelPickerParentFocus(input: {
  parentRow: HTMLElement
  activeElement: Element | null
  suppressNextFocus: { current: boolean }
}): void {
  const focusWillChange = input.activeElement !== input.parentRow
  input.suppressNextFocus.current = focusWillChange
  input.parentRow.focus()
  if (!focusWillChange) input.suppressNextFocus.current = false
}

export function resolveCodevalancheModelPickerHorizontalIntent(
  key: string,
  direction: "ltr" | "rtl",
): CodevalancheModelPickerHorizontalIntent | null {
  const openKey = direction === "rtl" ? "ArrowLeft" : "ArrowRight"
  const closeKey = direction === "rtl" ? "ArrowRight" : "ArrowLeft"
  if (key === openKey) return "open-submenu"
  if (key === closeKey) return "close-submenu"
  return null
}

/**
 * Focus-movement vocabulary for the model picker menus. Only the four
 * roving-focus keys are claimed; Enter/Space/Tab/Escape and printable
 * characters keep their native behavior (activation, tab order, close,
 * search typing).
 */
export function resolveCodevalancheModelPickerKeyboardIntent(
  key: string,
): CodevalancheModelPickerKeyboardIntent | null {
  switch (key) {
    case "ArrowDown":
      return "next"
    case "ArrowUp":
      return "previous"
    case "Home":
      return "first"
    case "End":
      return "last"
    default:
      return null
  }
}

/**
 * Resolve the menu item index that should receive focus. `currentIndex` is -1
 * when focus sits outside the item list (search field or trigger); arrow keys
 * then enter the list at the matching boundary. Movement wraps.
 */
export function resolveCodevalancheModelPickerNextFocusIndex(input: {
  intent: CodevalancheModelPickerKeyboardIntent
  currentIndex: number
  itemCount: number
}): number | null {
  if (input.itemCount <= 0) return null
  switch (input.intent) {
    case "first":
      return 0
    case "last":
      return input.itemCount - 1
    case "next":
      return input.currentIndex < 0 || input.currentIndex >= input.itemCount - 1
        ? 0
        : input.currentIndex + 1
    case "previous":
      return input.currentIndex <= 0
        ? input.itemCount - 1
        : input.currentIndex - 1
  }
}

export type CodevalancheModelPickerSourcesIntent = "open-sources" | "close-sources"

/**
 * The connections vocabulary, layered on the roving keys above without
 * touching them: ArrowRight (LTR; ArrowLeft in RTL) on a model row with more
 * than one connection opens them under it, the opposite arrow or Escape from
 * one of them folds them back to the row. Inside a text field the arrows keep
 * moving the caret.
 */
export function resolveCodevalancheModelPickerSourcesIntent(input: {
  key: string
  direction: "ltr" | "rtl"
  inTextField: boolean
}): CodevalancheModelPickerSourcesIntent | null {
  if (input.key === "Escape") return "close-sources"
  if (input.inTextField) return null
  const horizontal = resolveCodevalancheModelPickerHorizontalIntent(input.key, input.direction)
  if (horizontal === "open-submenu") return "open-sources"
  if (horizontal === "close-submenu") return "close-sources"
  return null
}

/**
 * The picker no longer focuses its search field on open (owner, 10 Oct 2026:
 * the field's focus ring met every open). Typing still filters: a printable
 * character pressed anywhere in the menu outside a text field is the first
 * character of a search. Space keeps activating the focused row, and chords
 * and IME composition keep their native meaning.
 */
export function resolveCodevalancheModelPickerTypeaheadCharacter(input: {
  readonly key: string
  readonly inTextField: boolean
  readonly isComposing?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
}): string | null {
  if (input.inTextField || input.isComposing === true) return null
  if (input.ctrlKey === true || input.metaKey === true || input.altKey === true) return null
  if ([...input.key].length !== 1 || input.key.trim() === "") return null
  return input.key
}

/**
 * Q23 (0.2.7811, 25 Sep 2026): typing "astra" in the model search and pressing
 * Enter did nothing — the model stayed on 5.6 Luna. The search field had no
 * Enter handling at all. Enter in a non-empty search now picks the FIRST
 * result, which is the first row the list shows under the query (the Auto row
 * is not a search result: it is not filtered by the query). An empty search
 * keeps Enter's native behaviour, and so does an IME composition in progress.
 */
export function resolveCodevalancheModelPickerSearchPick(input: {
  readonly key: string
  readonly isComposing?: boolean
  readonly query: string
  readonly groups: readonly { readonly preferred: { readonly id: string } }[]
}): string | null {
  if (input.key !== "Enter" || input.isComposing === true) return null
  if (!input.query.trim()) return null
  return input.groups[0]?.preferred.id ?? null
}
