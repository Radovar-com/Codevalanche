type Rect = Readonly<{ left: number; right: number }>

const CODEVALANCHE_ACTIVITY_MENU_GAP_PX = 8

/**
 * Where an Activity menu opens (1.1.74.1). Beside the panel, on the chat's
 * side, when the window has room for the whole menu there; otherwise under its
 * row, inside the window. A narrow window or a panel at the window's edge
 * never pushes a menu off screen.
 */
export function placeCodevalancheActivityMenu(input: {
  trigger: Rect
  panel: Rect | null
  menuWidth: number
  viewportWidth: number
  direction?: "ltr" | "rtl"
}): { side: "left" | "right" | "bottom"; sideOffset: number } {
  const gap = CODEVALANCHE_ACTIVITY_MENU_GAP_PX
  if (!input.panel) return { side: "bottom", sideOffset: 4 }
  if ((input.direction ?? "ltr") === "rtl") {
    const room = input.viewportWidth - input.panel.right - gap
    return room >= input.menuWidth + gap
      ? { side: "right", sideOffset: Math.max(gap, Math.round(input.panel.right - input.trigger.right) + gap) }
      : { side: "bottom", sideOffset: 4 }
  }
  const room = input.panel.left - gap
  return room >= input.menuWidth + gap
    ? { side: "left", sideOffset: Math.max(gap, Math.round(input.trigger.left - input.panel.left) + gap) }
    : { side: "bottom", sideOffset: 4 }
}

/** Reads the live geometry of a trigger inside the Activity panel. */
export function placeCodevalancheActivityMenuFrom(trigger: HTMLElement | null, menuWidth: number) {
  if (!trigger) return { side: "bottom" as const, sideOffset: 4 }
  const panel = trigger.closest("#codevalanche-studio-activity-summary")?.getBoundingClientRect() ?? null
  const direction = getComputedStyle(trigger).direction === "rtl" ? "rtl" as const : "ltr" as const
  return placeCodevalancheActivityMenu({ trigger: trigger.getBoundingClientRect(), panel, menuWidth, viewportWidth: window.innerWidth, direction })
}
