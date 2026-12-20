"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { PointerEvent as ReactPointerEvent } from "react"

/**
 * The sidebar's drag edge, shared by both shell layouts.
 *
 * The start screen renders the same rail as an open project, so it has to
 * render the same drag edge; keeping one copy is what stops the two layouts
 * from drifting into different sidebars.
 */
export function CodevalancheStudioSidebarResizeHandle(input: {
  minWidth: number
  maxWidth: number
  width: number
  isResizing: boolean
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerEnd: (event: ReactPointerEvent<HTMLDivElement>) => void
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={studioT("studio.sidebar.resizeProjectSidebar")}
      aria-valuemin={input.minWidth}
      aria-valuemax={input.maxWidth}
      aria-valuenow={input.width}
      onPointerDown={input.onPointerDown}
      onPointerMove={input.onPointerMove}
      onPointerUp={input.onPointerEnd}
      onPointerCancel={input.onPointerEnd}
      onLostPointerCapture={input.onPointerEnd}
      style={{ touchAction: "none" }}
      className={[
        "group absolute inset-y-0 end-0 z-20 flex w-2 cursor-ew-resize select-none items-center justify-end bg-transparent max-[640px]:hidden",
        "[app-region:no-drag]",
      ].join(" ")}
    >
      <span
        aria-hidden="true"
        className={[
          "my-6 h-[var(--cv-size-sidebar-resize-handle-h)] w-px rounded-full bg-[var(--cv-border)] opacity-0 transition-[background-color,opacity]",
          "[mask-image:linear-gradient(to_bottom,transparent_0%,black_18%,black_82%,transparent_100%)]",
          "[-webkit-mask-image:linear-gradient(to_bottom,transparent_0%,black_18%,black_82%,transparent_100%)]",
          input.isResizing
            ? "bg-[var(--cv-border-strong)] opacity-100"
            : "group-hover:opacity-60",
        ].join(" ")}
      />
    </div>
  )
}
