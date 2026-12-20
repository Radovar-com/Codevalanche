"use client"

import * as React from "react"
import { Spinner } from "@/app/_components/Spinner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/**
 * The destructive-action primitive (WO-007 pattern contract):
 * - the affected object's name is visible in the dialog body,
 * - the confirm button is destructive-styled and shows a pending state,
 * - cancel/Escape never fire the action and are blocked while pending,
 * - failures surface inline with the dialog still open (recovery path).
 *
 * The CALLER owns open state and closes on success; the dialog never
 * auto-closes on confirm.
 *
 * FOCUS RETURN (M-FE C03): the dialog is opened by state, so no Radix Trigger
 * is registered and Radix would drop focus on <body>. The element focused at
 * the closed-to-open edge is captured BEFORE the dialog takes focus and gets it
 * back on close, unless it was removed (then `returnFocusFallback`, if given) or
 * focus was deliberately moved to another element outside the dialog.
 */
const useIsomorphicLayoutEffect = typeof window === "undefined" ? React.useEffect : React.useLayoutEffect
const CONFIRM_ACTION_CLASS = "h-auto min-h-[var(--cv-control-md)] whitespace-normal [overflow-wrap:anywhere]"

export function ConfirmDialog(input: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  objectName?: string
  description?: React.ReactNode
  /** Optional controls the owner can change before confirming (a switch the action will save, for example). */
  children?: React.ReactNode
  confirmLabel: string
  pendingLabel?: string
  cancelLabel?: string
  destructive?: boolean
  isPending: boolean
  error?: string | null
  onConfirm: () => void
  testId?: string
  /** Where focus goes when the opener no longer exists (a row removed by the action itself). */
  returnFocusFallback?: () => HTMLElement | null
  /** Optional scoped presentation; existing confirmations keep their current style. */
  contentClassName?: string
}) {
  const destructive = input.destructive !== false
  const opener = React.useRef<HTMLElement | null>(null)
  const pendingStatus = React.useRef<HTMLDivElement | null>(null)
  const confirmAction = React.useRef<HTMLButtonElement | null>(null)
  const wasPending = React.useRef(false)
  useIsomorphicLayoutEffect(() => {
    if (!input.open) { wasPending.current = false; return }
    if (input.isPending) pendingStatus.current?.focus({ preventScroll: true })
    else if (wasPending.current) confirmAction.current?.focus({ preventScroll: true })
    wasPending.current = input.isPending
  }, [input.open, input.isPending])
  useIsomorphicLayoutEffect(() => {
    if (!input.open) return
    const active = document.activeElement
    opener.current = active instanceof HTMLElement && active !== document.body ? active : null
  }, [input.open])

  return (
    <AlertDialog
      open={input.open}
      onOpenChange={(open) => {
        // Escape/overlay must not dismiss a confirm whose action is running.
        if (!open && input.isPending) return
        input.onOpenChange(open)
      }}
    >
      <AlertDialogContent
        className={input.contentClassName}
        data-testid={input.testId}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const target = opener.current
          opener.current = null
          const active = document.activeElement
          if (active instanceof HTMLElement && active !== document.body && !active.closest('[role="alertdialog"]')) return
          const next = target?.isConnected ? target : input.returnFocusFallback?.() ?? null
          if (next?.isConnected) next.focus({ preventScroll: true })
        }}
      >
        <AlertDialogHeader className="min-w-0">
          <AlertDialogTitle>{input.title}</AlertDialogTitle>
          {input.objectName ? (
            <p
              data-slot="confirm-dialog-object"
              className="truncate rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-2 py-1 text-sm font-medium text-[var(--codevalanche-neutral-700)]"
            >
              {input.objectName}
            </p>
          ) : null}
          {input.description ? (
            <AlertDialogDescription>{input.description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {input.children}
        {input.error ? (
          <p role="alert" className="text-sm text-[var(--cv-danger)]">
            {input.error}
          </p>
        ) : null}
        <AlertDialogFooter className={input.isPending ? undefined : "grid w-fit max-w-full grid-cols-2 justify-self-end"}>
          {input.isPending ? <div ref={pendingStatus} tabIndex={-1} role="status" data-testid={input.testId ? `${input.testId}-confirm` : undefined} className="inline-flex items-center gap-2 text-platform-caption">
            <Spinner size="sm" />{input.pendingLabel ?? input.confirmLabel}
          </div> : <>
          <AlertDialogCancel className={CONFIRM_ACTION_CLASS}>
            {input.cancelLabel ?? studioT("studio.core.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            ref={confirmAction}
            variant={destructive ? "destructive" : "default"}
            onClick={(event) => {
              // The caller decides when to close (after success); keep the
              // dialog open so pending and error states stay visible.
              event.preventDefault()
              if (input.isPending) return
              input.onConfirm()
            }}
            aria-busy={input.isPending || undefined}
            aria-label={input.isPending ? input.pendingLabel ?? input.confirmLabel : input.confirmLabel}
            className={`${CONFIRM_ACTION_CLASS} relative`}
            data-testid={input.testId ? `${input.testId}-confirm` : undefined}
          >
            <span data-slot="confirm-action-label">{input.confirmLabel}</span>
            {input.isPending ? (
              <span aria-hidden="true" className="pointer-events-none absolute start-0.5 top-1/2 -translate-y-1/2">
                <Spinner size="sm" className="size-[var(--cv-icon)]" aria-hidden />
              </span>
            ) : null}
          </AlertDialogAction>
          </>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
