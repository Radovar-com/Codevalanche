"use client"

import { useRef, type ComponentPropsWithoutRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"

import { resolveCodevalancheLogicalResizeDelta } from "./codevalancheStudioDirection"
import { CODEVALANCHE_PANE_LAYOUT_LIMITS, clampCodevalanchePaneRegionRatio } from "./codevalancheStudioPaneLayout.ts"
import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"

export type CodevalancheStudioPaneRegionMode = "closed" | "docked" | "overlay" | "maximized" | "covering"

function resolveCodevalancheStudioPaneRegionMode(panes: Pick<CodevalancheStudioPanesController, "anyOpen" | "narrow" | "layout" | "openKinds">): CodevalancheStudioPaneRegionMode {
  if (!panes.anyOpen) return "closed"
  if (panes.layout.maximized !== null) return "maximized"
  if (panes.narrow && panes.openKinds.includes("worker")) return "covering"
  return panes.narrow ? "overlay" : "docked"
}

const REGION_FRAME_CLASS: Readonly<Record<CodevalancheStudioPaneRegionMode, string>> = {
  closed: "hidden",
  docked: "relative my-4 ms-2 shrink-0",
  // A narrow window: the panes float over the conversation from the inline end
  // instead of shrinking it below its minimum.
  overlay: "absolute inset-y-4 end-0 z-20 rounded-[var(--cv-radius-control)] shadow-[var(--cv-shadow-pane-workspace-shadow)]",
  // A maximized pane fills the whole content area, over the conversation.
  maximized: "absolute inset-y-4 inset-x-0 z-20",
  // A narrow window has room for one main surface: the project's list or thread takes it, and Back or Close leaves it.
  covering: "absolute inset-y-4 inset-x-0 z-20",
}

/** Tool cards sit outside the conversation frame and align with its top edge. */
const FRAMED_REGION_CLASS: Readonly<Record<CodevalancheStudioPaneRegionMode, string>> = {
  ...REGION_FRAME_CLASS,
  docked: "relative shrink-0",
  overlay: "absolute inset-y-0 end-0 z-20 rounded-[var(--cv-frame-radius)] shadow-[var(--cv-shadow-pane-workspace-shadow)]",
  covering: "absolute inset-0 z-20",
}

/** The edge between the conversation and the panes: drag (or arrows) to share the width. */
function RegionDivider({ panes }: { panes: CodevalancheStudioPanesController }) {
  const direction = useCodevalancheTextDirection()
  const start = useRef<{ pointerId: number; x: number; width: number } | null>(null)
  const contentWidth = panes.content?.width ?? null
  const ratio = clampCodevalanchePaneRegionRatio(panes.layout, panes.layout.regionRatio, contentWidth)
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (start.current?.pointerId !== event.pointerId) return
    start.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={studioT("studio.panes.resize")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(ratio * 100)}
      data-testid="codevalanche-pane-region-divider"
      onPointerDown={(event) => {
        const frame = event.currentTarget.parentElement?.getBoundingClientRect()
        if (!frame) return
        start.current = { pointerId: event.pointerId, x: event.clientX, width: frame.width }
        event.currentTarget.setPointerCapture(event.pointerId)
        event.preventDefault()
      }}
      onPointerMove={(event) => {
        const origin = start.current
        if (!origin || origin.pointerId !== event.pointerId || !contentWidth) return
        const delta = resolveCodevalancheLogicalResizeDelta({ startX: origin.x, currentX: event.clientX, direction })
        panes.setRegionRatio((origin.width - delta) / contentWidth)
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        const grow = direction === "rtl" ? "ArrowRight" : "ArrowLeft"
        const shrink = direction === "rtl" ? "ArrowLeft" : "ArrowRight"
        if (event.key !== grow && event.key !== shrink) return
        event.preventDefault()
        const step = event.shiftKey ? 0.1 : 0.02
        panes.setRegionRatio(ratio + (event.key === grow ? step : -step))
      }}
      style={{ touchAction: "none", width: CODEVALANCHE_PANE_LAYOUT_LIMITS.gap, insetInlineStart: -CODEVALANCHE_PANE_LAYOUT_LIMITS.gap }}
      className="group absolute inset-y-0 z-10 cursor-col-resize select-none outline-none"
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 start-1/2 w-px bg-[var(--cv-border-strong)] opacity-0 transition-opacity duration-[var(--motion-base)] group-hover:opacity-100 group-focus-visible:opacity-100 group-active:opacity-100"
      />
    </div>
  )
}

/**
 * K4 (Maintainer, 13 Nov 2026): inside the one frame under the selected tab the
 * conversation and a lone worker pane are joined to the sidebar by hairlines.
 * Tools have their own cards. The
 * Coordinator is the lightest zone, a task (or a single conversation) one step
 * below it. Each zone also re-points the panel token so what blends with the
 * panel inside it (fades, sticky rows) keeps blending.
 */
export type CodevalancheStudioFrameZone = "lead" | "task"

const FRAME_RADIUS = "var(--cv-frame-radius)"

type FrameCorners = { start: boolean; top: boolean; end: boolean; bottom: boolean }

function frameCorners(input: FrameCorners): CSSProperties {
  return {
    borderStartStartRadius: input.start && input.top ? FRAME_RADIUS : 0,
    borderEndStartRadius: input.start && input.bottom ? FRAME_RADIUS : 0,
    borderStartEndRadius: input.end && input.top ? FRAME_RADIUS : 0,
    borderEndEndRadius: input.end && input.bottom ? FRAME_RADIUS : 0,
  }
}

function frameZoneStyle(zone: CodevalancheStudioFrameZone): CSSProperties {
  const color = zone === "lead" ? "var(--codevalanche-studio-frame-lead)" : "var(--codevalanche-studio-frame-task)"
  return { background: color, "--codevalanche-studio-panel-bg": color } as CSSProperties
}

/** One surface of the content area, the conversation or the panes: its size, and its zone and corners inside the frame. */
function ContentSurface({ as: Surface, zone, corners, size, ...rest }: Omit<ComponentPropsWithoutRef<"div">, "style"> & {
  as: "section" | "div"; zone?: CodevalancheStudioFrameZone; corners: FrameCorners; size?: CSSProperties
}) {
  const sectionStyle: CSSProperties | undefined = zone ? { ...size, ...frameZoneStyle(zone), ...frameCorners(corners) } : size
  return <Surface {...rest} data-cv-frame-zone={zone} style={sectionStyle} />
}

/**
 * THE CONTENT AREA (owner, 14 Oct 2026): the conversation's rounded container,
 * the pane region beside it (its panes are portaled in by
 * `CodevalancheStudioPaneHost`) and the pane bar at the window's inline end.
 */
export function CodevalancheStudioPaneWorkspace(input: {
  panes: CodevalancheStudioPanesController
  sidebarCollapsed: boolean
  bar: ReactNode
  children: ReactNode
  /** A board is on screen: it takes the whole content area, and the panes wait, mounted, behind it. */
  boardOpen?: boolean
  /** K4: the zone the conversation is inside the frame; absent keeps the separate rounded panel. */
  frame?: CodevalancheStudioFrameZone | null
}) {
  const { panes } = input
  const mode = input.boardOpen ? "closed" : resolveCodevalancheStudioPaneRegionMode(panes)
  const regionWidth = mode === "docked"
    ? panes.regionSize ? `${panes.regionSize.width}px` : `${Math.round(panes.layout.regionRatio * 1000) / 10}%`
    : mode === "overlay" ? `calc(100% - ${CODEVALANCHE_PANE_LAYOUT_LIMITS.overlayStartMargin}px)` : undefined
  const framed = !!input.frame
  const glued = framed && (mode === "docked" || mode === "covering") && panes.openKinds.every((kind) => kind === "worker")
  const gap = framed && !glued ? CODEVALANCHE_PANE_LAYOUT_LIMITS.gap : undefined
  const covered = mode === "maximized" || mode === "covering"
  const regionSize: CSSProperties = mode === "docked" ? {
      width: regionWidth,
      // Keep the Composer usable while ResizeObserver catches up with the sidebar transition.
      maxWidth: `max(0px, calc(100% - ${CODEVALANCHE_PANE_LAYOUT_LIMITS.conversationMinWidth + CODEVALANCHE_PANE_LAYOUT_LIMITS.gap}px))`,
      marginInlineStart: gap,
    } : { width: regionWidth }
  const region = framed && !glued
    ? { ...regionSize, "--codevalanche-studio-panel-bg": "var(--codevalanche-studio-frame-task)" } as CSSProperties
    : regionSize
  return (
    <div
      data-testid="codevalanche-pane-workspace"
      data-cv-frame-workspace={framed ? "" : undefined}
      className={framed
        ? "flex min-h-0 min-w-0"
        : `flex min-h-0 min-w-0 transition-[padding] duration-[var(--motion-panel)] ease-[var(--ease-panel)] motion-reduce:transition-none ${input.sidebarCollapsed ? "ps-4" : ""} ${input.bar ? "" : "pe-4"}`}
    >
      <div ref={panes.contentAreaRef} className="relative flex min-h-0 min-w-0 flex-1">
        <ContentSurface
          as="section"
          aria-hidden={covered || undefined}
          zone={input.frame ?? undefined}
          corners={{ start: input.sidebarCollapsed, top: true, end: !glued || mode === "covering", bottom: true }}
          className={[
            "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            framed
              // Glued to the sidebar by a hairline; with the sidebar hidden the frame starts here.
              ? input.sidebarCollapsed ? "" : "border-s border-[var(--codevalanche-studio-frame-hairline)]"
              // A discreet gray edge (owner, 7 Oct 2026: the strong edge read as a
              // bright stroke around the transcript in dark). The default border
              // token stays perceivable in light, where the subtle one vanishes.
              : "my-4 rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] bg-[var(--codevalanche-studio-panel-bg)] shadow-none",
            covered ? "invisible" : "",
          ].join(" ")}
        >
          {input.children}
        </ContentSurface>
        <ContentSurface
          as="div"
          data-testid="codevalanche-pane-region"
          data-mode={mode}
          zone={glued ? "task" : undefined}
          corners={{ start: mode === "covering" && input.sidebarCollapsed, top: true, end: true, bottom: true }}
          size={region}
          data-cv-frame-region={glued ? "" : undefined}
          className={glued
            ? mode === "covering"
              ? `absolute inset-0 z-20 overflow-hidden ${input.sidebarCollapsed ? "" : "border-s border-[var(--codevalanche-studio-frame-hairline)]"}`
              : "relative shrink-0 border-s border-[var(--codevalanche-studio-frame-hairline)]"
            : (framed ? FRAMED_REGION_CLASS : REGION_FRAME_CLASS)[mode]}
        >
          {mode === "docked" ? <RegionDivider panes={panes} /> : null}
          <div ref={panes.regionRef} data-codevalanche-pane-region="" className="absolute inset-0" style={glued ? { borderRadius: "inherit", overflow: "hidden" } : undefined} />
        </ContentSurface>
      </div>
      {input.bar}
    </div>
  )
}
