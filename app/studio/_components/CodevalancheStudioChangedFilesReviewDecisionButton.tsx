"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import type { CodevalancheWorkspaceVisualDiffContract } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { STATUS_TONE_BORDER_BG_TEXT } from "@/lib/ui/status-tone-styles"
import { formatChatHoverTimestamp } from "./codevalancheStudioChatTimelineFormat"

export function ReviewDecisionButton(input: {
  active: boolean
  label: string
  tone: "accept" | "reject"
  disabled?: boolean
  onClick: () => void
}) {
  const activeClass = input.tone === "accept"
    ? STATUS_TONE_BORDER_BG_TEXT.success
    : STATUS_TONE_BORDER_BG_TEXT.danger
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      aria-pressed={input.active}
      disabled={input.disabled}
      onClick={input.onClick}
      className={[
        "inline-flex h-[var(--cv-control-sm)] items-center rounded-[var(--cv-radius-control)] border px-2 text-platform-caption font-medium",
        input.active
          ? activeClass
          : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--codevalanche-neutral-600)] ui-hover-surface",
        input.disabled ? "cursor-not-allowed opacity-50" : "",
      ].join(" ")}
    >
      {input.label}
    </Button>
  )
}

export function VisualDiffPreview(input: {
  label: string
  artifact: CodevalancheWorkspaceVisualDiffContract["artifacts"][number] | null
}) {
  const { state } = useCodevalancheAppearance()
  return (
    <div className="min-w-0 overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--cv-border-subtle)] px-2 py-1">
        <span className="font-medium text-[var(--codevalanche-neutral-700)]">{input.label}</span>
        {input.artifact?.capturedAt ? (
          <span className="text-[var(--ui-text-placeholder)]">{formatChatHoverTimestamp(input.artifact.capturedAt, state.timestampFormat)}</span>
        ) : null}
      </div>
      {input.artifact ? (
        <img
          src={input.artifact.url}
          alt={studioT("studio.controls.changes.visualCapture", { label: input.label })}
          className="aspect-video w-full bg-[var(--codevalanche-neutral-100)] object-cover"
          loading="lazy"
        />
      ) : (
        <div className="flex aspect-video items-center justify-center px-3 text-center text-[var(--cv-fg-muted)]">
          {studioT("studio.remaining.notCaptured")}
        </div>
      )}
    </div>
  )
}

export function VisualDiffSlider(input: {
  beforeArtifact: CodevalancheWorkspaceVisualDiffContract["artifacts"][number]
  afterArtifact: CodevalancheWorkspaceVisualDiffContract["artifacts"][number]
  regions: CodevalancheWorkspaceVisualDiffContract["changedRegions"]
}) {
  const [position, setPosition] = useState(50)
  const updatePositionFromClientX = (element: HTMLDivElement, clientX: number) => {
    const bounds = element.getBoundingClientRect()
    if (bounds.width <= 0) return
    setPosition(clampVisualDiffSliderPosition(((clientX - bounds.left) / bounds.width) * 100))
  }

  return (
    <div className="mt-2 overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]">
      <div className="relative aspect-video w-full overflow-hidden bg-[var(--codevalanche-neutral-100)]">
        <img
          src={input.beforeArtifact.url}
          alt={studioT("studio.remaining.beforeVisualDiffCapture")}
          className="absolute inset-0 h-full w-full object-cover"
          loading="lazy"
        />
        <div
          className="absolute inset-0 overflow-hidden"
          style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}
        >
          <img
            src={input.afterArtifact.url}
            alt={studioT("studio.remaining.afterVisualDiffCapture")}
            className="h-full w-full object-cover"
            loading="lazy"
          />
        </div>
        {input.regions.slice(0, 6).map((region, index) => (
          <span
            key={`visual-region-${region.x}-${region.y}-${index}`}
            className="pointer-events-none absolute rounded-[var(--cv-radius-control)] border border-[var(--cv-danger)]/80 bg-[var(--cv-danger)]/10"
            style={{
              height: `${region.height / (input.afterArtifact.height || 1) * 100}%`,
              left: `${region.x / (input.afterArtifact.width || 1) * 100}%`,
              top: `${region.y / (input.afterArtifact.height || 1) * 100}%`,
              width: `${region.width / (input.afterArtifact.width || 1) * 100}%`,
            }}
          />
        ))}
        <span
          className="pointer-events-none absolute inset-y-0 w-px bg-[var(--cv-surface)] shadow-[0_0_0_1px_rgba(15,23,42,0.3)]"
          style={{ left: `${position}%` }}
        />
      </div>
      <div className="flex items-center gap-2 px-2 py-2">
        <span className="shrink-0 font-medium text-[var(--codevalanche-neutral-600)]">{studioT("studio.remaining.before")}</span>
        <div
          aria-label={studioT("studio.remaining.visualBeforeAfterComparison")}
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={position}
          aria-valuetext={studioT("studio.changes.percentAfterVisible", { percent: Math.round(position) })}
          className="relative h-6 min-w-0 flex-1 cursor-ew-resize rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30"
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
              event.preventDefault()
              setPosition((value) => clampVisualDiffSliderPosition(value - 5))
            } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
              event.preventDefault()
              setPosition((value) => clampVisualDiffSliderPosition(value + 5))
            } else if (event.key === "Home") {
              event.preventDefault()
              setPosition(0)
            } else if (event.key === "End") {
              event.preventDefault()
              setPosition(100)
            }
          }}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            updatePositionFromClientX(event.currentTarget, event.clientX)
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              updatePositionFromClientX(event.currentTarget, event.clientX)
            }
          }}
          role="slider"
          tabIndex={0}
        >
          <span className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-[var(--cv-border-subtle)]" />
          <span
            className="absolute left-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-[var(--codevalanche-teal)]"
            style={{ width: `${position}%` }}
          />
          <span
            className="absolute top-1/2 size-[var(--cv-icon)] -translate-x-1/2 -translate-y-1/2 rounded-full border border-[var(--codevalanche-teal)] bg-[var(--cv-surface)] shadow-sm"
            style={{ left: `${position}%` }}
          />
        </div>
        <span className="shrink-0 font-medium text-[var(--codevalanche-neutral-600)]">{studioT("studio.remaining.after")}</span>
      </div>
    </div>
  )
}

function clampVisualDiffSliderPosition(value: number) {
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function formatVisualDiffStatus(status: CodevalancheWorkspaceVisualDiffContract["status"]) {
  if (status === "available") return studioT("studio.componentCopy.visualAvailable")
  if (status === "partial") return studioT("studio.componentCopy.visualPartial")
  if (status === "foundation_only") return studioT("studio.componentCopy.visualPending")
  return studioT("studio.componentCopy.visualNA")
}
