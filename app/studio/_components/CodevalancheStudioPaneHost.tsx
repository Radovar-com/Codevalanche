"use client"

import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheTextDirection } from "@/lib/localization/codevalancheLocalizationRuntime"

import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheStudioPaneControls } from "./CodevalancheStudioPaneChrome"
import {
  CODEVALANCHE_PANE_LAYOUT_LIMITS,
  computeCodevalanchePaneFrames,
  formatCodevalanchePaneAffine,
  resolveCodevalanchePaneDividerRatio,
  type CodevalanchePaneDividerFrame,
  type CodevalanchePaneFrame,
} from "./codevalancheStudioPaneLayout.ts"
import { getCodevalancheStudioPaneDefinition, type CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"
import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"

/** A pane's place in the region, in logical edges so a right-to-left window mirrors it. */
function frameStyle(frame: CodevalanchePaneFrame): CSSProperties {
  return {
    insetInlineStart: formatCodevalanchePaneAffine(frame.x),
    insetBlockStart: formatCodevalanchePaneAffine(frame.y),
    width: formatCodevalanchePaneAffine(frame.width),
    height: formatCodevalanchePaneAffine(frame.height),
  }
}

/** The pane chrome every kind shares: the central container's panel colour, edge and radius. */
export const CODEVALANCHE_STUDIO_PANE_CHROME_CLASS =
  "flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--ui-radius-md)] border border-[var(--cv-border)] bg-[var(--codevalanche-studio-panel-bg)]"

function PaneDivider(input: {
  divider: CodevalanchePaneDividerFrame
  direction: "ltr" | "rtl"
  onRatio: (ratio: number) => void
  ratio: number
}) {
  const { divider } = input
  const ref = useRef<HTMLDivElement | null>(null)
  const dragging = useRef<number | null>(null)
  const vertical = divider.axis === "row"
  const positionOf = (event: PointerEvent<HTMLDivElement>) => {
    const region = ref.current?.closest("[data-codevalanche-pane-region]")?.getBoundingClientRect()
    if (!region) return null
    const position = vertical
      ? (input.direction === "rtl" ? region.right - event.clientX : event.clientX - region.left)
      : event.clientY - region.top
    return { position, size: { width: region.width, height: region.height } }
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging.current !== event.pointerId) return
    const read = positionOf(event)
    if (read) input.onRatio(resolveCodevalanchePaneDividerRatio(divider, read.position, read.size))
  }
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging.current !== event.pointerId) return
    dragging.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.02
    const forward = vertical ? (input.direction === "rtl" ? "ArrowLeft" : "ArrowRight") : "ArrowDown"
    const backward = vertical ? (input.direction === "rtl" ? "ArrowRight" : "ArrowLeft") : "ArrowUp"
    if (event.key !== forward && event.key !== backward) return
    event.preventDefault()
    input.onRatio(input.ratio + (event.key === forward ? step : -step))
  }
  return (
    <div
      ref={ref}
      role="separator"
      tabIndex={0}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={studioT("studio.panes.resize")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(input.ratio * 100)}
      data-testid="codevalanche-pane-divider"
      data-path={divider.path}
      onPointerDown={(event) => {
        dragging.current = event.pointerId
        event.currentTarget.setPointerCapture(event.pointerId)
        event.preventDefault()
      }}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
      style={{ ...frameStyle(divider), touchAction: "none" }}
      className={[
        "group absolute z-10 select-none outline-none",
        vertical ? "cursor-col-resize" : "cursor-row-resize",
      ].join(" ")}
    >
      <span
        aria-hidden="true"
        className={[
          "absolute bg-[var(--cv-border-strong)] opacity-0 transition-opacity duration-[var(--motion-base)] group-hover:opacity-100 group-focus-visible:opacity-100 group-active:opacity-100",
          vertical ? "inset-y-0 start-1/2 w-px" : "inset-x-0 top-1/2 h-px",
        ].join(" ")}
      />
    </div>
  )
}

function readSplitRatio(root: CodevalanchePaneDividerFrame["path"], layoutRoot: CodevalancheStudioPanesController["layout"]["root"]): number {
  let node = layoutRoot
  for (const step of root) {
    if (!node || node.type !== "split") return 0.5
    node = step === "0" ? node.first : node.second
  }
  return node && node.type === "split" ? node.ratio : 0.5
}

type PaneHostProps = {
  panes: CodevalancheStudioPanesController
  keepMounted?: readonly CodevalancheStudioPaneKind[]
  names?: Readonly<Partial<Record<CodevalancheStudioPaneKind, string | undefined>>>
  resetKeys?: Partial<Record<CodevalancheStudioPaneKind, string | null | undefined>>
  renderPane: (kind: CodevalancheStudioPaneKind, chrome: { name: string; controls: ReactNode; hidden: boolean }) => ReactNode
}

// Call the render prop below the boundary. Calling it while constructing the
// boundary's children lets a synchronous failure take down the whole split.
function PaneBody({ renderPane, kind, chrome }: Pick<PaneHostProps, "renderPane"> & {
  kind: CodevalancheStudioPaneKind
  chrome: Parameters<PaneHostProps["renderPane"]>[1]
}) {
  return renderPane(kind, chrome)
}

/**
 * THE PANES, rendered into the region beside the conversation (owner, 14 Oct
 * 2026). Rendered from inside the conversation's container (its render prop)
 * so the Browser keeps the composer's annotation context and the callbacks
 * that send to this conversation, and portaled into the region the shell lays
 * out next to it.
 *
 * Panes are one flat list keyed by kind: a split, a close elsewhere or a
 * maximize moves a pane without remounting it (a terminal keeps its shell, a
 * Browser its native page). A maximized pane covers the content area; the
 * others stay mounted, hidden and inert (a hidden ancestor also hides a native
 * page). `keepMounted` keeps a closed kind's content alive, hidden, while it
 * still works (a side chat that is answering).
 */
export function CodevalancheStudioPaneHost(input: PaneHostProps) {
  const { panes } = input
  const { regionElement, openKinds } = panes
  if (!regionElement) return null
  // A maximized pane hides the conversation. Keep retry inside the portal,
  // but leave Escape on the host even when the layout itself fails.
  return createPortal(
    <div
      className="contents"
      onFocusCapture={(event) => {
        panes.ownedFocusRef.current = event.target instanceof HTMLElement ? event.target : null
        panes.rememberPaneFocus(event.target)
        const kind = event.target instanceof Element
          ? event.target.closest("[data-codevalanche-pane]")?.getAttribute("data-codevalanche-pane")
          : null
        if (kind && panes.openKinds.includes(kind as CodevalancheStudioPaneKind)) panes.focus(kind as CodevalancheStudioPaneKind)
      }}
      onBlurCapture={(event) => panes.rememberPaneFocus(event.target)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !panes.layout.maximized) return
        event.preventDefault()
        panes.restore()
      }}
    >
      <CodevalancheStudioPanelBoundary name="pane-host" resetKey={openKinds.join(",")}>
        <PaneRegion {...input} />
      </CodevalancheStudioPanelBoundary>
    </div>,
    regionElement,
  )
}

function PaneRegion(input: PaneHostProps) {
  const { panes } = input
  const direction = useCodevalancheTextDirection()
  const layout = panes.layout
  const { panes: frames, dividers } = computeCodevalanchePaneFrames(layout.root, CODEVALANCHE_PANE_LAYOUT_LIMITS.gap)

  // A native page follows its pane through a split, a close or a maximize
  // even when its own box keeps its size: geometry listeners read again.
  const geometryKey = `${JSON.stringify(layout.root)}|${layout.maximized ?? ""}|${panes.narrow}|${panes.regionSize?.width ?? 0}x${panes.regionSize?.height ?? 0}`
  useEffect(() => {
    if (typeof window === "undefined") return undefined
    const frame = window.requestAnimationFrame(() => window.dispatchEvent(new Event("resize")))
    return () => window.cancelAnimationFrame(frame)
  }, [geometryKey])

  const kinds = [...panes.openKinds, ...(input.keepMounted ?? []).filter((kind) => !panes.openKinds.includes(kind))]
  return (
    <>
      {kinds.map((kind) => {
        const frame = frames.get(kind)
        const hidden = !frame || (layout.maximized !== null && layout.maximized !== kind)
        const maximized = layout.maximized === kind
        const name = input.names?.[kind] || studioT(getCodevalancheStudioPaneDefinition(kind).labelKey)
        const controls = (
          <CodevalancheStudioPaneControls
            kind={kind}
            name={name}
            maximized={maximized}
            onToggleMaximized={() => panes.toggleMaximized(kind)}
            onClose={() => void panes.close(kind)}
          />
        )
        return (
          <section
            key={kind}
            data-codevalanche-pane={kind}
            data-testid={`codevalanche-pane-${kind}`}
            data-maximized={maximized || undefined}
            aria-label={name}
            tabIndex={-1}
            aria-hidden={hidden || undefined}
            inert={hidden || undefined}
            style={!frame || hidden ? undefined : maximized ? { inset: 0 } : frameStyle(frame)}
            className={hidden ? "hidden" : `absolute ${CODEVALANCHE_STUDIO_PANE_CHROME_CLASS}`}
          >
            <CodevalancheStudioPanelBoundary name={kind === "worker" ? "project-worker" : "pane"} resetKey={input.resetKeys?.[kind]} fallbackAction={controls}>
              <PaneBody renderPane={input.renderPane} kind={kind} chrome={{ name, controls, hidden }} />
            </CodevalancheStudioPanelBoundary>
          </section>
        )
      })}
      {layout.maximized === null ? dividers.map((divider) => (
        <PaneDivider
          key={divider.path || "root"}
          divider={divider}
          direction={direction}
          ratio={readSplitRatio(divider.path, layout.root)}
          onRatio={(ratio) => panes.setSplitRatio(divider.path, ratio)}
        />
      )) : null}
    </>
  )
}
