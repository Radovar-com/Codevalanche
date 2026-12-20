export type CodevalancheStudioFloatingMenuPosition = {
  left: number
  top: number
  placement: "above" | "below"
}

const FLOATING_MENU_VIEWPORT_PADDING_PX = 8
const FLOATING_MENU_GAP_PX = 4

function clampToViewport(value: number, size: number, viewportSize: number) {
  const maximum = Math.max(
    FLOATING_MENU_VIEWPORT_PADDING_PX,
    viewportSize - size - FLOATING_MENU_VIEWPORT_PADDING_PX,
  )
  return Math.min(Math.max(value, FLOATING_MENU_VIEWPORT_PADDING_PX), maximum)
}

export function resolveCodevalancheStudioFloatingMenuPosition(input: {
  trigger: { left: number; right: number; top: number; bottom: number }
  menu: { width: number; height: number }
  viewport: { width: number; height: number }
}): CodevalancheStudioFloatingMenuPosition {
  const roomAbove = input.trigger.top - FLOATING_MENU_VIEWPORT_PADDING_PX
  const roomBelow = input.viewport.height - input.trigger.bottom - FLOATING_MENU_VIEWPORT_PADDING_PX
  const requiredHeight = input.menu.height + FLOATING_MENU_GAP_PX
  const placement = roomAbove >= requiredHeight || roomAbove >= roomBelow
    ? "above"
    : "below"
  const preferredTop = placement === "above"
    ? input.trigger.top - FLOATING_MENU_GAP_PX - input.menu.height
    : input.trigger.bottom + FLOATING_MENU_GAP_PX
  return {
    left: clampToViewport(
      input.trigger.right - input.menu.width,
      input.menu.width,
      input.viewport.width,
    ),
    top: clampToViewport(preferredTop, input.menu.height, input.viewport.height),
    placement,
  }
}

type CodevalancheStudioFloatingMenuBox = { left: number; right: number; top: number; bottom: number }

/**
 * Something scrolled under an open menu: the transcript following new text, a
 * reopened conversation still settling, or the person scrolling. While its
 * trigger is still in sight (inside the scroller that moved, and the window)
 * the menu follows it: the trigger's new box comes back. Once the trigger is
 * gone or out of sight, null: the menu closes.
 */
export function followCodevalancheStudioFloatingMenuTrigger(input: {
  trigger: CodevalancheStudioFloatingMenuBox | null
  scroller: CodevalancheStudioFloatingMenuBox | null
  viewport: { width: number; height: number }
}): CodevalancheStudioFloatingMenuBox | null {
  const trigger = input.trigger
  if (!trigger || trigger.right <= trigger.left || trigger.bottom <= trigger.top) return null
  const sight = {
    left: Math.max(input.scroller?.left ?? 0, 0),
    top: Math.max(input.scroller?.top ?? 0, 0),
    right: Math.min(input.scroller?.right ?? input.viewport.width, input.viewport.width),
    bottom: Math.min(input.scroller?.bottom ?? input.viewport.height, input.viewport.height),
  }
  const inSight = trigger.top >= sight.top && trigger.bottom <= sight.bottom && trigger.right > sight.left && trigger.left < sight.right
  return inSight ? { left: trigger.left, right: trigger.right, top: trigger.top, bottom: trigger.bottom } : null
}
