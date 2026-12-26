import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"

const NONE: readonly CodevalancheStudioPaneKind[] = Object.freeze([])
const ANDROID: readonly CodevalancheStudioPaneKind[] = Object.freeze(["android"])
const PROJECT: readonly CodevalancheStudioPaneKind[] = Object.freeze(["worker"])
const BOTH: readonly CodevalancheStudioPaneKind[] = Object.freeze(["android", "worker"])

/** The panes the bar offers only when there is something in them; the same list each time, so the bar does not draw again. */
export function codevalancheStudioPresentKinds(present: { android: boolean; project: boolean }): readonly CodevalancheStudioPaneKind[] {
  return present.project ? present.android ? BOTH : PROJECT : present.android ? ANDROID : NONE
}
