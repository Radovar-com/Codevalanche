import type { CodevalancheTextDirection } from "./codevalancheStudioDirection.ts"

// RC-owner 2026-09-03: 216px crowded a local row's context-window meta onto
// the same line as its name, which is what collapsed the name to a single
// clipped glyph — the defect the owner's screenshot reported. 256px gives the
// two-line row (name, then meta) and the harness/account chip group enough
// room to stay unclipped in every shipped locale without the menu reading as
// oversized on a narrow composer; it stays well under the 420px ceiling a
// content-adaptive width would be allowed to reach.
// Carbon (24 Nov 2026): a 40 px rail of tabs beside a 296 px list.
export const CHAT_MODEL_PICKER_ROOT_WIDTH_PX = 336
/** The open picker keeps one height while tabs change, so the rail never jumps. */
export const CHAT_MODEL_PICKER_FIXED_HEIGHT_PX = 324
export const CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX = 210
export const CHAT_MODEL_PICKER_GAP_PX = 2
export const CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX = 12

/**
 * Leave room for four complete rows and half the next when the viewport permits it.
 * The renderer measures those rows; this anchor is only their outer ceiling.
 * Short lists still shrink, and a cramped side clamps the ceiling to its room.
 */
export const CHAT_MODEL_PICKER_VIEWPORT_HEIGHT_SHARE = 0.5
export const CHAT_MODEL_PICKER_MIN_ROWS = 4.5
/** Ordinary two-line rows plus search/Auto/padding; richer rows are measured by the renderer. */
export const CHAT_MODEL_PICKER_MIN_TARGET_HEIGHT_PX = CHAT_MODEL_PICKER_MIN_ROWS * 44 + 80
/** Search, Auto and three model rows: below this a preferred side gives way to the roomier one. */
export const CHAT_MODEL_PICKER_MIN_USABLE_HEIGHT_PX = 3 * 44 + 80

/** The height the menu would like on a window this tall, before the room on its side clamps it. */
export function resolveCodevalancheStudioModelPickerTargetHeight(viewportHeight: number): number {
  const share = Number.isFinite(viewportHeight) ? Math.round(viewportHeight * CHAT_MODEL_PICKER_VIEWPORT_HEIGHT_SHARE) : 0
  return Math.max(CHAT_MODEL_PICKER_MIN_TARGET_HEIGHT_PX, Math.max(0, share))
}

export type CodevalancheStudioModelPickerAnchor = {
  direction: CodevalancheTextDirection
  maxHeight: number
  placement: "bottom" | "top"
  rootLeft: number
  submenuLeft: number
  top: number
}

function clampHorizontal(left: number, width: number, viewportWidth: number): number {
  const minimum = CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX
  const maximum = Math.max(minimum, viewportWidth - width - minimum)
  return Math.min(Math.max(left, minimum), maximum)
}

export function resolveCodevalancheStudioModelPickerAnchor(input: {
  trigger: { left: number; right: number; top: number; bottom: number }
  viewport: { width: number; height: number }
  direction: CodevalancheTextDirection
  side?: "top" | "bottom"
}): CodevalancheStudioModelPickerAnchor {
  const rootLeft = clampHorizontal(
    input.direction === "rtl"
      ? input.trigger.left
      : input.trigger.right - CHAT_MODEL_PICKER_ROOT_WIDTH_PX,
    CHAT_MODEL_PICKER_ROOT_WIDTH_PX,
    input.viewport.width,
  )
  const preferredSubmenuLeft = input.direction === "rtl"
    ? rootLeft - CHAT_MODEL_PICKER_GAP_PX - CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX
    : rootLeft + CHAT_MODEL_PICKER_ROOT_WIDTH_PX + CHAT_MODEL_PICKER_GAP_PX
  const preferredSubmenuFits = preferredSubmenuLeft >= CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX
    && preferredSubmenuLeft + CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX
      <= input.viewport.width - CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX
  const fallbackSubmenuLeft = input.direction === "rtl"
    ? rootLeft + CHAT_MODEL_PICKER_ROOT_WIDTH_PX + CHAT_MODEL_PICKER_GAP_PX
    : rootLeft - CHAT_MODEL_PICKER_GAP_PX - CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX
  const submenuLeft = clampHorizontal(
    preferredSubmenuFits ? preferredSubmenuLeft : fallbackSubmenuLeft,
    CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX,
    input.viewport.width,
  )
  const roomAbove = Math.max(
    0,
    input.trigger.top - CHAT_MODEL_PICKER_GAP_PX - CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX,
  )
  const roomBelow = Math.max(
    0,
    input.viewport.height - CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX
      - input.trigger.bottom - CHAT_MODEL_PICKER_GAP_PX,
  )
  const targetHeight = resolveCodevalancheStudioModelPickerTargetHeight(input.viewport.height)
  const automatic = roomBelow >= targetHeight || roomBelow >= roomAbove ? "bottom" : "top"
  // A preferred side (the new-task composer opens its menus downward) holds
  // while it leaves a usable menu; on a short window it would squeeze the
  // menu to a sliver, so the side with more room is used instead.
  const preferredRoom = input.side === "bottom" ? roomBelow : roomAbove
  const otherRoom = input.side === "bottom" ? roomAbove : roomBelow
  const placement = input.side
    && (preferredRoom >= Math.min(targetHeight, CHAT_MODEL_PICKER_MIN_USABLE_HEIGHT_PX) || preferredRoom >= otherRoom)
    ? input.side
    : automatic
  const maxHeight = Math.min(
    targetHeight,
    placement === "bottom" ? roomBelow : roomAbove,
  )
  const top = placement === "bottom"
    ? Math.min(
      input.trigger.bottom + CHAT_MODEL_PICKER_GAP_PX,
      input.viewport.height - CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX - maxHeight,
    )
    : Math.max(
      CHAT_MODEL_PICKER_VIEWPORT_PADDING_PX + maxHeight,
      input.trigger.top - CHAT_MODEL_PICKER_GAP_PX,
    )

  return {
    direction: input.direction,
    maxHeight,
    placement,
    rootLeft,
    submenuLeft,
    top,
  }
}

