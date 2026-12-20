"use client"

import { type CSSProperties, useEffect, useState } from "react"
import { Toaster, toast } from "sonner"
import "./studioToastCompatibility.css"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"

import {
  bindStudioFeedbackToastListener,
  type StudioFeedbackToastInput,
} from "./studioFeedbackToast"
import {
  STUDIO_TOAST_BOUNDS_ATTRIBUTE,
  buildStudioToasterStyle,
  pickStudioToastBoundsElement,
  resolveStudioToastPlacement,
  type StudioToastPlacement,
} from "./studioToastPlacement"

function showToast(input: StudioFeedbackToastInput): void {
  const show = input.kind === "error" ? toast.error : input.kind === "notice" ? toast.warning : toast.success
  show(input.message, {
    description: input.description,
    duration: input.durationMs,
    action: input.action
      ? {
          label: input.action.label,
          onClick: input.action.onClick,
        }
      : undefined,
  })
}

export function SonnerToastHost() {
  // Notices stay inside the conversation column: the Browser side panel is a
  // web view layered above the page, and whatever reaches into it is hidden
  // (see `studioToastPlacement.ts`). Measured when a notice is shown, when the
  // window resizes and when the column itself resizes (a side panel opening).
  const [placement, setPlacement] = useState<StudioToastPlacement | null>(null)
  // Q4: a confirmation whose proof is already on screen is said, not drawn.
  // The region is always mounted (a live region announces only changes it was
  // already watching) and the message is keyed, so the same words twice are
  // still announced twice.
  const [announcement, setAnnouncement] = useState<{ key: number; message: string } | null>(null)

  useEffect(() => {
    let observed: Element | null = null
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure())
    function measure() {
      const element = pickStudioToastBoundsElement(
        Array.from(document.querySelectorAll(`[${STUDIO_TOAST_BOUNDS_ATTRIBUTE}]`)),
        document.activeElement,
      )
      if (element !== observed) {
        if (observed) observer?.unobserve(observed)
        if (element) observer?.observe(element)
        observed = element
      }
      const rect = element?.getBoundingClientRect()
      const next = resolveStudioToastPlacement({
        bounds: rect ? { left: rect.left, width: rect.width } : null,
        viewportWidth: window.innerWidth,
      })
      setPlacement((current) =>
        current?.centerX === next?.centerX && current?.width === next?.width ? current : next)
    }
    measure()
    window.addEventListener("resize", measure)
    const unbind = bindStudioFeedbackToastListener((input) => {
      if (input.presentation === "announcement") {
        setAnnouncement((current) => ({ key: (current?.key ?? 0) + 1, message: input.message }))
        return
      }
      measure()
      showToast(input)
    })
    return () => {
      unbind()
      window.removeEventListener("resize", measure)
      observer?.disconnect()
    }
  }, [])

  return (
    <>
    <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="studio-feedback-announcement">
      {announcement ? <span key={announcement.key}>{announcement.message}</span> : null}
    </p>
    <Toaster
      className="cv-studio-toaster"
      position="bottom-center"
      offset={32}
      gap={8}
      visibleToasts={3}
      style={buildStudioToasterStyle(placement) as CSSProperties}
      toastOptions={{
        duration: 4500,
        classNames: {
          toast:
            "pointer-events-none flex w-full items-center gap-3 rounded-[var(--cv-radius-control)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-4 py-3 text-[var(--ui-text-primary)] shadow-[0_2px_4px_var(--shadow-color),0_12px_24px_var(--shadow-color)]",
          title: "min-w-0 flex-1 whitespace-normal break-words text-platform-body font-semibold text-[var(--ui-text-primary)]",
          icon: "cv-toast-icon shrink-0 text-[var(--ui-info)]",
          actionButton:
            "pointer-events-auto h-8 shrink-0 rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-semibold text-[var(--ui-brand-accent)] transition ui-hover-surface " + PLATFORM_FOCUS_RING_INSET_CLASS,
          error:
            "border-[color-mix(in_srgb,var(--ui-danger)_40%,var(--ui-border-subtle))] bg-[color-mix(in_srgb,var(--ui-danger)_8%,var(--ui-bg-surface))]",
        },
        unstyled: true,
      }}
    />
    </>
  )
}
