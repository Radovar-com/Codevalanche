"use client"

import { LoadingState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { StudioPanelDescriptor, StudioPanelId } from "./studioPanelRegistry"

// The registry keeps its English labels as data (tests read them); the words a
// person sees come from the Studio bundle for the active language.
const STUDIO_PANEL_LOADING_KEYS = {
  files: "studio.panelLoading.files",
  browser: "studio.panelLoading.browser",
  terminal: "studio.panelLoading.terminal",
} as const satisfies Record<StudioPanelId, string>

export function StudioPanelLoadingState(input: {
  descriptor: StudioPanelDescriptor
  className?: string
  withHeader?: boolean
  label?: string
}) {
  return (
    <div
      className={[
        "flex h-full min-h-0 bg-[var(--cv-bg)] text-platform-caption text-[var(--cv-fg-muted)]",
        input.withHeader ? "flex-col" : "items-center justify-center px-4",
        input.className || "",
      ].join(" ")}
    >
      {input.withHeader ? (
        <>
          <div aria-hidden="true" className="box-border h-10 min-h-10 w-full shrink-0 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]" />
          <div className="flex min-h-0 flex-1 items-center justify-center px-4">
            <LoadingState label={input.label || studioT(STUDIO_PANEL_LOADING_KEYS[input.descriptor.id])} className="w-full" />
          </div>
        </>
      ) : <LoadingState label={input.label || studioT(STUDIO_PANEL_LOADING_KEYS[input.descriptor.id])} className="w-full" />}
    </div>
  )
}
