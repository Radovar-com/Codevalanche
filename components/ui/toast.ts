"use client"

// Library entry for toasts. The host stays at app/_components/SonnerToastHost
// (mounted once by the studio layout; tests pin it); import from here in new
// code. Every word comes from the caller, already localized.
import { showStudioFeedbackToast, type StudioFeedbackToastInput } from "@/app/_components/studioFeedbackToast"

export { showStudioFeedbackToast as showToast, type StudioFeedbackToastInput as ToastInput }

/** Long enough to read the line and reach Undo, short enough not to linger. */
const UNDO_TOAST_DURATION_MS = 6000

/**
 * A change that already happened, with one way back: "Recipe deleted · Undo".
 * For a small delete that asks nothing first. `onUndo` puts things back
 * exactly as they were; the toast only offers it.
 */
export function showUndoToast(input: {
  readonly message: string
  readonly undoLabel: string
  readonly onUndo: () => void
}): void {
  showStudioFeedbackToast({
    kind: "success",
    message: input.message,
    action: { label: input.undoLabel, onClick: input.onUndo },
    durationMs: UNDO_TOAST_DURATION_MS,
  })
}
