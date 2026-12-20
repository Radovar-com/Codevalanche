"use client"

import type { ReactNode, RefObject } from "react"

import { PanelErrorBoundary } from "@/components/ui/panel-error-boundary"
import { recordCodevalancheError } from "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

// Resolve the copy only when the fallback actually mounts. Healthy panels
// need neither a locale subscription nor translations on each keystroke.
function FailureText({ id }: { id: "studio.core.panelCouldNotBeDisplayed" | "studio.core.tryAgain" }) {
  const { t } = useCodevalancheStudioLocalization()
  return t(id)
}

const failureMessage = <FailureText id="studio.core.panelCouldNotBeDisplayed" />
const retryLabel = <FailureText id="studio.core.tryAgain" />
const reportFailure = () => recordCodevalancheError({ code: "SCREEN_CRASHED", step: "load_screen" })

/**
 * A part of the Studio that fails by itself: the sidebar, the conversation, a side pane.
 * The rest of the window stays; the person reads one line in their language and can draw the
 * part again. The failure is counted like a crashed screen (only when "Help improve the app" is
 * on, and nothing of the error itself is sent).
 */
export function CodevalancheStudioPanelBoundary({ name, resetKey, className, fallbackAction, fallbackSlotId, editorRef, children }: {
  /** Which part this is ("sidebar", "conversation", "pane"); for tests and reports, not shown. */
  name: string
  resetKey?: unknown
  className?: string
  editorRef?: RefObject<HTMLTextAreaElement | null>
  fallbackAction?: ReactNode
  fallbackSlotId?: string
  children: ReactNode
}) {
  return (
    <PanelErrorBoundary
      name={name}
      resetKey={resetKey}
      className={className}
      editorRef={editorRef}
      fallbackAction={fallbackAction}
      fallbackSlotId={fallbackSlotId}
      message={failureMessage}
      retryLabel={retryLabel}
      onError={reportFailure}
    >
      {children}
    </PanelErrorBoundary>
  )
}
