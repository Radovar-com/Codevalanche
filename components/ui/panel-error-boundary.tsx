"use client"

import * as React from "react"
import { createPortal } from "react-dom"

import { cn } from "@/lib/utils"

import { Banner } from "./banner"
import { Button } from "./button"

// Some panels are portalled out of an inert parent. Resolve the matching slot
// after commit, even if the child failed on the very first render.
function FailureSlot({ id, children }: { id: string; children: React.ReactElement }) {
  const [slot, setSlot] = React.useState<HTMLElement | null>()
  React.useLayoutEffect(() => { setSlot(document.getElementById(id)) }, [id])
  if (slot === undefined) return null
  return slot ? createPortal(children, slot) : children
}

type EditorSelection = {
  resource: unknown
  range: [number, number, HTMLTextAreaElement["selectionDirection"]]
}

// The draft stays with its existing owner. Save only the selection, immediately
// before React detaches the focused editor. A failed retry doesn't mount this
// component, so the next attempt can still use the same insertion point.
function RecoverEditor({ field, resource, saved, children }: {
  field: React.RefObject<HTMLTextAreaElement | null>
  resource: unknown
  saved: React.RefObject<EditorSelection | null>
  children: React.ReactNode
}) {
  React.useLayoutEffect(() => {
    const selection = saved.current
    saved.current = null
    const editor = field.current
    if (editor && selection && Object.is(selection.resource, resource)) {
      editor.focus({ preventScroll: true })
      editor.setSelectionRange(...selection.range)
    }
    return () => {
      const current = field.current
      if (current && current === current.ownerDocument.activeElement) {
        saved.current = { resource, range: [current.selectionStart, current.selectionEnd, current.selectionDirection] }
      }
    }
  }, [field, resource, saved])
  return children
}

/**
 * One part of a window that can fail by itself (28 Nov 2026).
 *
 * Until now a render error anywhere in the Studio reached the route's error page and replaced
 * the whole window: an error while drawing one side pane took the conversation, the sidebar and
 * the composer's unsent words with it. Wrapped in this, the part that failed is replaced by one
 * line and a "try again" button, and everything outside it stays as it was.
 *
 * The words come from the caller (the library knows no product copy). `resetKey` clears the
 * failure when what the part shows changed (another conversation, another pane): the new content
 * gets its chance without a click.
 */
export class PanelErrorBoundary extends React.Component<{
  children: React.ReactNode
  /** What the person reads in place of the part that failed. */
  message: React.ReactNode
  /** The localized name of the button that draws the part again. */
  retryLabel: string | React.ReactElement
  /** A stable name for this part, for tests and reports (not shown). */
  name?: string
  /** When this value changes, a failed part is drawn again. */
  resetKey?: unknown
  /** Told once per failure; must not throw. */
  onError?: (error: unknown) => void
  /** Keep existing navigation reachable if the panel containing it fails. */
  fallbackAction?: React.ReactNode
  /** Restore only an editor that was focused when its own panel failed. */
  editorRef?: React.RefObject<HTMLTextAreaElement | null>
  fallbackSlotId?: string
  className?: string
}, { failed: boolean; resetKey: unknown }> {
  private readonly selection = React.createRef<EditorSelection>()
  override state = { failed: false, resetKey: this.props.resetKey }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  static getDerivedStateFromProps(props: { resetKey?: unknown }, state: { failed: boolean; resetKey: unknown }) {
    return Object.is(props.resetKey, state.resetKey) ? null : { failed: false, resetKey: props.resetKey }
  }

  override componentDidCatch(error: unknown) {
    try {
      this.props.onError?.(error)
    } catch {
      // A reporter that fails must not turn one failed part into a failed window.
    }
  }

  override render() {
    if (!this.state.failed) {
      const { editorRef, resetKey, children } = this.props
      return editorRef
        ? <RecoverEditor field={editorRef} resource={resetKey} saved={this.selection}>{children}</RecoverEditor>
        : children
    }
    const fallback = (
      <div data-panel-error={this.props.name ?? ""} className={cn("min-h-0 min-w-0 p-3", this.props.className)}>
        <Banner
          tone="danger"
          actionPlacement="end"
          action={<>
            {this.props.fallbackAction}
            <Button type="button" variant="outline" size="sm" onClick={() => this.setState({ failed: false })}>{this.props.retryLabel}</Button>
          </>}
        >
          {this.props.message}
        </Banner>
      </div>
    )
    return this.props.fallbackSlotId
      ? <FailureSlot id={this.props.fallbackSlotId}>{fallback}</FailureSlot>
      : fallback
  }
}
