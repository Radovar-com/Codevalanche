"use client"

export type StudioPanelId =
  | "files" | "browser" | "terminal"

type StudioPanelPermission =
  | "workspace.read"
  | "workspace.write"
  | "browser.preview"
  | "browser.screenshot"
  | "terminal.exec"

type StudioPanelPreloadPolicy = "route" | "when-opened"

export type StudioPanelDescriptor = {
  id: StudioPanelId
  label: string
  permissions: readonly StudioPanelPermission[]
  loadingState: {
    label: string
  }
  preloadPolicy: StudioPanelPreloadPolicy
}

export const STUDIO_PANEL_REGISTRY = {
  files: {
    id: "files",
    label: "Files",
    permissions: ["workspace.read", "workspace.write"],
    loadingState: { label: "Loading files..." },
    preloadPolicy: "when-opened",
  },
  browser: {
    id: "browser",
    label: "Browser",
    permissions: ["browser.preview", "browser.screenshot"],
    loadingState: { label: "Loading browser..." },
    preloadPolicy: "when-opened",
  },
  terminal: {
    id: "terminal",
    label: "Terminal",
    permissions: ["terminal.exec"],
    loadingState: { label: "Loading terminal..." },
    preloadPolicy: "when-opened",
  },
} satisfies Record<StudioPanelId, StudioPanelDescriptor>

export function getStudioPanelDescriptor(panelId: StudioPanelId): StudioPanelDescriptor {
  return STUDIO_PANEL_REGISTRY[panelId]
}
