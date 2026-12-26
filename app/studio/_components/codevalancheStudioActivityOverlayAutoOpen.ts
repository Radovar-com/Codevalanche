import { useEffect } from "react"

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
 *
 * The first preferences READ from storage decide, on or off (Dec 2026). The
 * latch used to stay unspent while the switch was off, so turning it on in
 * Settings opened the overlay right then instead of at the next start.
 */

export type CodevalancheActivityOverlayAutoOpenLatch = {
  /** Decides once, with the first stored value; true only when the Settings switch was on. */
  claim(panelDefaultOpen: boolean): boolean
  /** The person changed the switch: the new value is for the next start. */
  spend(): void
}

export function createCodevalancheActivityOverlayAutoOpenLatch(): CodevalancheActivityOverlayAutoOpenLatch {
  let spent = false
  return {
    claim(panelDefaultOpen) {
      if (spent) return false
      spent = true
      return panelDefaultOpen
    },
    spend() {
      spent = true
    },
  }
}

/** One per page load: a project switch remounts the overlay, not the app. */
export const CODEVALANCHE_ACTIVITY_OVERLAY_SESSION_AUTO_OPEN = createCodevalancheActivityOverlayAutoOpenLatch()

/** Opens the overlay at the first project load of the session, when the Settings switch asks for it. */
export function useCodevalancheActivityOverlayAutoOpen(input: {
  open: boolean
  panelDefaultOpen: boolean
  preferencesRead: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { open, panelDefaultOpen, preferencesRead, onOpenChange } = input
  useEffect(() => {
    if (!preferencesRead) return
    if (!CODEVALANCHE_ACTIVITY_OVERLAY_SESSION_AUTO_OPEN.claim(panelDefaultOpen) || open) return
    onOpenChange(true)
  }, [onOpenChange, open, panelDefaultOpen, preferencesRead])
}
