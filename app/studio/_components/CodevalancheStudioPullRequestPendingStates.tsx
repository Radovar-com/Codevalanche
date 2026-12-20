// What the PR panel shows in place of an action that is under way: the
// action is hidden (no disabled controls), so the person still sees that it
// is happening. Stacheta, 8 Nov 2026: "Creating…" and "Fix requested" were
// written inside the hidden buttons and could never show.
import { StatusPill } from "@/components/ui/status"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

/** While the pull request is being created (Submit and Cancel are hidden). */
export function CodevalancheStudioPullRequestCreatingStatus() {
  return (
    <StatusPill tone="neutral" role="status" aria-live="polite" data-testid="git-pull-request-creating">
      {studioT("studio.controls.editor.creating")}
    </StatusPill>
  )
}

/** After the agent was asked to fix the PR (the ask button is hidden). */
export function CodevalancheStudioPullRequestFixRequestedStatus() {
  return (
    <StatusPill tone="success" dot role="status" data-testid="git-pull-request-fix-requested">
      {studioT("studio.remaining.fixRequested")}
    </StatusPill>
  )
}
