"use client"

// The one sanctioned toast API for studio chrome (WO-007). Call sites pass
// registry copy; the Sonner host owns rendering and package integration
// (pinned by tests/governance/ux-pattern-pins).
export type StudioFeedbackToastInput = {
  /** `notice`: something worth knowing that is neither a success nor a failure (Astra 85 limits). */
  kind: "success" | "error" | "notice"
  message: string
  /** A second line under the message; only `notice` uses it today. */
  description?: string
  action?: {
    label: string
    onClick: () => void
  }
  /**
   * `announcement`: said to assistive technology only, never drawn. For a
   * confirmation whose visible proof is already on screen where the change
   * happened (a queued follow-up's own row), so no notice covers the controls
   * next to it (Q4, QA night 25 Sep 2026: "Follow-up queued" sat over the
   * composer's model picker and permission control). Omitted: a toast.
   */
  presentation?: "toast" | "announcement"
  /** How long the toast stays, in ms; omitted, the host's default. An Undo needs time to be read and reached. */
  durationMs?: number
}

type StudioFeedbackToastListener = (input: StudioFeedbackToastInput) => void

let listener: StudioFeedbackToastListener | null = null
const pendingToasts: StudioFeedbackToastInput[] = []

export function showStudioFeedbackToast(input: StudioFeedbackToastInput): void {
  if (listener) {
    listener(input)
    return
  }
  pendingToasts.push(input)
}

export function bindStudioFeedbackToastListener(nextListener: StudioFeedbackToastListener): () => void {
  listener = nextListener
  for (const pending of pendingToasts.splice(0)) {
    nextListener(pending)
  }
  return () => {
    if (listener === nextListener) {
      listener = null
    }
  }
}
