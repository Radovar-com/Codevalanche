"use client"

import dynamic from "next/dynamic"

/**
 * The Studio workspace's window-level parts that load on first use: What's new,
 * the Automations dialog and the command palette. Moved out of
 * `CodevalancheStudioShellWorkspaceView` (execuție 36) so that file stays under
 * its line law; each is still a client-only dynamic import, as before.
 */
export const CodevalancheDesktopWhatsNewGate = dynamic(
  () => import("@/app/studio/settings/_components/CodevalancheDesktopWhatsNewGate")
    .then((module) => module.CodevalancheDesktopWhatsNewGate),
  { ssr: false },
)
export const CodevalancheStudioCommandPalette = dynamic(
  () => import("./CodevalancheStudioCommandPalette").then((module) => module.CodevalancheStudioCommandPalette),
  { ssr: false },
)
export const CodevalancheStudioAutomationsDialog = dynamic(
  () => import("./CodevalancheStudioAutomationsDialog")
    .then((module) => module.CodevalancheStudioAutomationsDialog),
  { ssr: false },
)
