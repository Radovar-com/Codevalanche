/**
 * When the Activity overlay (the checklist icon, top right) may open without a
 * click (Q40, QA night 25 Sep 2026).
 *
 * WHAT WAS WRONG. The overlay is remounted for every project, and on every
 * mount it opened itself whenever `panelDefaultOpen` was stored — and the icon's
 * own click was what stored it: opening the overlay once wrote "open by
 * default", and closing it with Escape or a click elsewhere never wrote it
 * back. So after one look at Activity, switching to a conversation in another
 * project threw the overlay over the conversation, every time.
 *
 * THE RULE NOW. The overlay opens on a click. The only other way it opens is
 * the Settings switch ("Open Activity when Codevalanche starts"), and that
 * applies ONCE per app session — at the first project load — never again on a
 * project switch. Unread work is a dot in the list, not an opened overlay.
 * RETIRED HERE: `setPanelDefaultOpen(next)` in the icon's click handler, and
 * the per-mount default-open that re-fired on every project switch.
 */

export type CodevalancheActivityOverlayAutoOpenLatch = {
  /** True exactly once per latch, and only when the Settings switch is on. */
  claim(panelDefaultOpen: boolean): boolean
}

export function createCodevalancheActivityOverlayAutoOpenLatch(): CodevalancheActivityOverlayAutoOpenLatch {
  let spent = false
  return {
    claim(panelDefaultOpen) {
      if (spent || !panelDefaultOpen) return false
      spent = true
      return true
    },
  }
}

/** One per page load: a project switch remounts the overlay, not the app. */
export const CODEVALANCHE_ACTIVITY_OVERLAY_SESSION_AUTO_OPEN = createCodevalancheActivityOverlayAutoOpenLatch()
