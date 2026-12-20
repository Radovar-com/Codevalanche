// Lot G — G1 (UI-14): "Switching to <project>…" is progress, not an error. It was
// written into the composer's project error slot (shown in red) and stayed there
// when the navigation did not complete. It is now kept as the target the person
// chose, and reads as a status only while that project is not yet the selected one.
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioMessage,
} from "../../../lib/localization/codevalancheStudioLocalization.ts"

export type CodevalancheStudioProjectSwitch = {
  readonly workspaceId: string
  /** The project's name when the list knows it. */
  readonly name: string | null
}

export function describeCodevalancheStudioProjectSwitch(
  pending: CodevalancheStudioProjectSwitch | null,
  selectedWorkspaceId: string | null | undefined,
): CodevalancheStudioMessage | null {
  if (!pending || pending.workspaceId === selectedWorkspaceId) return null
  return pending.name
    ? createCodevalancheStudioMessage("studio.controls.project.switchingTo", { name: pending.name })
    : createCodevalancheStudioMessage("studio.controls.project.switching")
}
