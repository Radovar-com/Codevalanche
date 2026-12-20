"use client"

import * as React from "react"
import { Check } from "@/components/ui/icons"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"

type MorphState = "idle" | "asking" | "pending" | "done"

/**
 * A small destructive action that asks in place instead of opening a dialog:
 * "Delete task" widens into "Sure? No / Delete", then shows "Deleted · Undo"
 * for a few seconds. Only the pill's width moves; each face keeps its natural
 * width and fades in. Escape or an outside press cancels; a press within
 * 280 ms of the question appearing is ignored (no double-click accidents).
 * For irreversible or large actions use HoldToConfirm or ConfirmDialog.
 */
export function ConfirmMorph({
  label,
  icon,
  question,
  confirmLabel,
  cancelLabel,
  doneLabel,
  undoLabel,
  onConfirm,
  onUndo,
  askTimeoutMs = 6000,
  doneTimeoutMs = 5000,
  className,
}: {
  label: string
  icon?: React.ReactNode
  question: string
  confirmLabel: string
  cancelLabel: string
  doneLabel: string
  undoLabel?: string
  onConfirm: () => void | Promise<void>
  onUndo?: () => void | Promise<void>
  askTimeoutMs?: number
  doneTimeoutMs?: number
  className?: string
}) {
  const [state, setState] = React.useState<MorphState>("idle")
  const rootRef = React.useRef<HTMLDivElement>(null)
  const facesRef = React.useRef<Partial<Record<MorphState, HTMLDivElement | null>>>({})
  const askedAt = React.useRef(0)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const openerRef = React.useRef<HTMLButtonElement>(null)
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  const restoreOpener = React.useRef(false)

  const clearTimer = () => { if (timer.current) clearTimeout(timer.current) }
  React.useEffect(() => clearTimer, [])

  function cancel() {
    restoreOpener.current = true
    setState("idle")
  }

  // The pill takes the width of the face it shows, and follows it when the
  // face itself changes size (a late web font, a new language).
  React.useLayoutEffect(() => {
    const root = rootRef.current
    const face = facesRef.current[state === "pending" ? "asking" : state]
    if (!root || !face) return
    const fit = () => { root.style.width = `${face.scrollWidth + 2}px` }
    fit()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(fit)
    observer.observe(face)
    return () => observer.disconnect()
  }, [state, label, question, doneLabel])

  React.useEffect(() => {
    clearTimer()
    if (state === "asking") {
      askedAt.current = Date.now()
      cancelRef.current?.focus({ preventScroll: true })
      timer.current = setTimeout(() => {
        restoreOpener.current = rootRef.current?.contains(document.activeElement) ?? false
        setState("idle")
      }, askTimeoutMs)
    } else if (state === "done") {
      timer.current = setTimeout(() => setState("idle"), doneTimeoutMs)
    } else if (state === "idle" && restoreOpener.current) {
      restoreOpener.current = false
      openerRef.current?.focus({ preventScroll: true })
    }
  }, [state, askTimeoutMs, doneTimeoutMs])

  React.useEffect(() => {
    if (state !== "asking") return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setState("idle")
    }
    document.addEventListener("pointerdown", onPointerDown)
    return () => document.removeEventListener("pointerdown", onPointerDown)
  }, [state])

  async function confirm() {
    if (state !== "asking" || Date.now() - askedAt.current < 280) return
    setState("pending")
    try {
      await onConfirm()
      setState("done")
    } catch {
      setState("idle")
    }
  }

  const face = (name: MorphState) => ({
    ref: (node: HTMLDivElement | null) => { facesRef.current[name] = node },
    "data-current": (state === name || (name === "asking" && state === "pending")) ? "" : undefined,
    "aria-hidden": (state === name || (name === "asking" && state === "pending")) ? undefined : true,
    inert: !(state === name || (name === "asking" && state === "pending")),
    className: "cv-morph-face absolute inset-y-0 start-0 flex items-center gap-2 whitespace-nowrap ps-3 pe-2",
  })
  const smallButton = cn("cv-control cv-press h-[var(--cv-control-sm)] rounded-cv-pill px-2 text-platform-caption font-semibold", PLATFORM_FOCUS_RING_CLASS)

  return (
    <div
      ref={rootRef}
      data-slot="confirm-morph"
      data-state={state}
      onKeyDown={event => { if (event.key === "Escape" && (state === "asking" || state === "done")) { event.stopPropagation(); cancel() } }}
      className={cn(
        "cv-morph relative inline-flex h-[var(--cv-control-md)] overflow-hidden rounded-cv-pill border bg-[var(--cv-surface)] text-platform-label font-medium text-[var(--cv-fg)]",
        state === "asking" || state === "pending"
          ? "border-[color-mix(in_srgb,var(--cv-danger)_40%,var(--cv-border-subtle))]"
          : state === "done" ? "border-[color-mix(in_srgb,var(--cv-success)_40%,var(--cv-border-subtle))]" : "border-[var(--cv-border-subtle)]",
        className,
      )}
    >
      <div {...face("idle")} className={cn(face("idle").className, "pe-3")}>
        <button ref={openerRef} type="button" onClick={() => setState("asking")} className={cn("flex h-full items-center gap-2 outline-none", PLATFORM_FOCUS_RING_CLASS)}>
          {icon ? <span aria-hidden="true" className="[&_svg]:size-[var(--cv-icon)]">{icon}</span> : null}
          {label}
        </button>
      </div>
      <div {...face("asking")} role="group" aria-label={question}>
        <span className="pe-1">{question}</span>
        <button ref={cancelRef} type="button" onClick={cancel} disabled={state === "pending"} className={cn(smallButton, "ui-hover-surface bg-[var(--cv-surface-raised)] text-[var(--cv-fg)]")}>{cancelLabel}</button>
        <button type="button" onClick={() => { void confirm() }} aria-busy={state === "pending" || undefined} className={cn(smallButton, "ui-hover-destructive [--cv-hover-destructive-fill:var(--cv-danger-hover)] bg-[var(--cv-danger)] text-[var(--cv-danger-contrast)]")}>{confirmLabel}</button>
      </div>
      <div {...face("done")} role="status">
        <Check aria-hidden="true" className="size-[var(--cv-icon)] text-[var(--cv-success)]" />
        <span className="pe-1">{doneLabel}</span>
        {onUndo && undoLabel ? (
          <button type="button" onClick={() => { void Promise.resolve(onUndo()).finally(() => setState("idle")) }} className={cn(smallButton, "ui-hover-surface bg-[var(--cv-surface-raised)] text-[var(--cv-fg)]")}>{undoLabel}</button>
        ) : null}
      </div>
    </div>
  )
}

/**
 * For a heavy action (delete a project, wipe history): hold the button for a
 * second; the fill grows from the start edge. Let go early and it drains back
 * and nothing happens. Works with Space or Enter held the same way.
 * `hint` (localized) tells screen-reader users how to use it.
 */
export function HoldToConfirm({ label, hint, durationMs = 1000, onConfirm, tone = "danger", className }: {
  label: string
  hint: string
  durationMs?: number
  onConfirm: () => void
  tone?: "danger" | "accent"
  className?: string
}) {
  const [holding, setHolding] = React.useState(false)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const hintId = React.useId()
  const stop = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    setHolding(false)
  }
  const start = () => {
    if (timer.current) return
    setHolding(true)
    timer.current = setTimeout(() => {
      timer.current = null
      setHolding(false)
      onConfirm()
    }, durationMs)
  }
  React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  const ink = tone === "danger" ? "var(--cv-danger)" : "var(--cv-accent)"
  return (
    <>
      <button
        type="button"
        data-slot="hold-to-confirm"
        data-holding={holding ? "" : undefined}
        aria-describedby={hintId}
        onPointerDown={event => { if (event.button === 0) { event.preventDefault(); start() } }}
        onPointerUp={stop}
        onPointerLeave={stop}
        onPointerCancel={stop}
        onKeyDown={event => { if ((event.key === " " || event.key === "Enter") && !event.repeat) { event.preventDefault(); start() } }}
        onKeyUp={event => { if (event.key === " " || event.key === "Enter") stop() }}
        onBlur={stop}
        onClick={event => event.preventDefault()}
        style={{ ["--cv-hold-duration" as string]: `${durationMs}ms`, ["--cv-hold-ink" as string]: ink } as React.CSSProperties}
        className={cn(
          "cv-control relative inline-flex h-[var(--cv-control-md)] select-none items-center justify-center overflow-hidden rounded-[var(--cv-radius-control)] border bg-[var(--cv-surface)] px-3 text-platform-body font-semibold outline-none",
          "border-[color-mix(in_srgb,var(--cv-hold-ink)_45%,var(--cv-border-subtle))] text-[var(--cv-hold-ink)]",
          PLATFORM_FOCUS_RING_CLASS,
          className,
        )}
      >
        <span>{label}</span>
        <span aria-hidden="true" className="cv-hold-fill absolute inset-0 grid place-items-center bg-[var(--cv-hold-ink)] text-[var(--cv-accent-contrast)]">{label}</span>
      </button>
      <span id={hintId} className="sr-only">{hint}</span>
    </>
  )
}
