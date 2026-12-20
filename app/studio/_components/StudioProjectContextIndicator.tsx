/**
 * Small visible indicator surfacing the project (+ optional spec) context
 * that the user navigated into Studio with.
 *
 * Added in ADR-018 Stage 2A as the user-visible counterpart to the URL
 * preset (?project=...&spec=...). No new assistant surface; pure read-
 * only context badge.
 */
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

export interface StudioProjectContextIndicatorProps {
  projectContext: { projectId: string; specId: string | null } | null | undefined
}

export function StudioProjectContextIndicator({
  projectContext,
}: StudioProjectContextIndicatorProps) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  if (!projectContext) {
    return null
  }
  return (
    <span
      data-testid="studio-project-context-indicator"
      className="inline-flex items-center gap-2 rounded-full bg-[var(--cv-surface-hover)] px-2 py-0 text-xs text-[var(--cv-fg-secondary)]"
    >
      <span className="font-medium text-[var(--cv-fg)]">{studioT("studio.header.projectContextProject")}</span>
      <span className="font-mono">{projectContext.projectId}</span>
      {projectContext.specId ? (
        <>
          <span aria-hidden="true">{" / "}</span>
          <span className="font-medium text-[var(--cv-fg)]">{studioT("studio.header.projectContextSpec")}</span>
          <span className="font-mono">{projectContext.specId}</span>
        </>
      ) : null}
    </span>
  )
}
