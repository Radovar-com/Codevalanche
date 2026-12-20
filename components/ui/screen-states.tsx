"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { boneCount, SkeletonRow } from "@/components/ui/skeleton"
import { Spinner, type SpinnerSize } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import { formatCodevalancheVisibleFailureSentence } from "@/lib/agent/codevalancheUserFacingFailure"
import { translateCodevalancheStudio } from "@/lib/localization/codevalancheStudioLocalization"

/** Reserves the skeleton's space immediately; short requests stay silent. */
export function LoadingState({ label, rows = 3, active = true, className, testId, children }: {
  label: string
  children?: ReactNode
  rows?: number
  active?: boolean
  className?: string
  testId?: string
}) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => setVisible(true), 150)
    return () => { clearTimeout(timer); setVisible(false) }
  }, [active])
  if (!active) return null
  return (
    <div data-screen-loading="" data-testid={testId} className={cn("min-w-0", className)}>
      <div role={visible && !children ? "status" : undefined} aria-live={visible && !children ? "polite" : undefined}
        aria-busy={visible ? true : undefined}
        style={{ visibility: visible ? "visible" : "hidden" }}>
        {!children ? <span className="sr-only">{label}</span> : null}
        {children ?? Array.from({ length: boneCount(rows) }, (_, index) => (
          <div key={index} className="min-h-[var(--cv-control-md)] py-1"><SkeletonRow lines={1} leading="none" /></div>
        ))}
      </div>
    </div>
  )
}

type EmptyStateProps = {
  message: ReactNode
  className?: string
  testId?: string
} & ({
  /** A panel's empty list: the sentence and its one action. */
  variant?: "panel"
  actionLabel: string
  onAction: () => void
} | {
  /** One quiet line where nothing matches (a filter, a menu, a section): the caller's own look, no action. */
  variant: "inline"
  as?: "p" | "div"
  role?: "status"
})

export function EmptyState(props: EmptyStateProps) {
  const { message, className, testId } = props
  if (props.variant === "inline") {
    const Tag = props.as ?? "p"
    return <Tag data-screen-empty="" data-testid={testId} role={props.role} className={className}>{message}</Tag>
  }
  const { actionLabel, onAction } = props
  return (
    <div data-screen-empty="" data-testid={testId} className={cn("grid justify-items-start gap-2 px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]", className)}>
      <p>{message}</p>
      <Button type="button" variant="outline" size="sm" onClick={onAction}>{actionLabel}</Button>
    </div>
  )
}

/**
 * Work under way that is not a list's placeholder: a save, an upload, a
 * measurement. A spinner and, unless `decorative`, a localized label that is
 * read out (`showLabel` writes it too). Inside a button pass `decorative`: the
 * button's own text says what is happening.
 */
export function BusyIndicator({ label, showLabel = false, decorative = false, size = "md", className, testId }: {
  label?: string
  showLabel?: boolean
  decorative?: boolean
  size?: SpinnerSize
  className?: string
  testId?: string
}) {
  if (decorative) return <Spinner size={size} aria-hidden />
  return (
    <span data-screen-busy="" data-testid={testId} role="status" className={cn("inline-flex items-center gap-2", className)}>
      <Spinner size={size} aria-hidden />
      {showLabel ? label : <span className="sr-only">{label}</span>}
    </span>
  )
}

/** Place retained content in children so a failed refresh never unmounts it. */
export function ErrorState({ message, retryLabel, onRetry, children, className, testId, presentation = "inline" }: {
  message: ReactNode
  retryLabel: string
  onRetry: () => void
  children?: ReactNode
  className?: string
  testId?: string
  presentation?: "inline" | "panel"
}) {
  const visibleMessage = typeof message === "string" ? formatCodevalancheVisibleFailureSentence(message, () => translateCodevalancheStudio("studio.failure.actionFailed")) : message
  if (presentation === "panel") return <>
    <div className={cn("min-w-0 px-3 py-3", className)}><Banner tone="danger" data-screen-error="" data-testid={testId}
      actionPlacement="end" action={<Button type="button" variant="outline" size="sm" onClick={onRetry}>{retryLabel}</Button>}>
      {typeof visibleMessage === "string" ? visibleMessage.replace(/\s*\(\s*\)/gu, "") : visibleMessage}
    </Banner></div>
    {children}
  </>
  return (
    <>
      <div role="alert" data-screen-error="" data-testid={testId} className={cn("grid justify-items-start gap-2 px-3 py-3 text-platform-caption text-[var(--cv-danger)]", className)}>
        <p>{visibleMessage}</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>{retryLabel}</Button>
      </div>
      {children}
    </>
  )
}

/**
 * One red line for a failure that has no retry of its own: a field that is
 * wrong, or an action that did not go through and is simply tried again with
 * the same button. Same red token and size everywhere; a support code in the
 * text is left out (report "utilizator nou" #9). For a read that can be
 * retried use ErrorState; for a failure that needs room, Banner tone="danger".
 */
export function InlineError({ children, id, testId, className }: {
  children: ReactNode
  id?: string
  testId?: string
  className?: string
}) {
  const text = typeof children === "string" ? formatCodevalancheVisibleFailureSentence(children, children) : children
  return <p role="alert" id={id} data-testid={testId} data-inline-error="" className={cn("text-platform-caption text-[var(--cv-danger)] break-words", className)}>{text}</p>
}
