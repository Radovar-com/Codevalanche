"use client"
import { Button } from "@/components/ui/button"
import { readCodevalancheStudioFormattingLocale, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"
import type { ProjectsMemorySeen } from "../../../lib/codevalanche/workspace/workspaceProjectsMemoryTypes.ts"

const FOUND_SHOWN = 3
/** A file name keeps its own direction inside a sentence of another. */
const isolated = (name: string) => `\u2068${name}\u2069`

function list(items: readonly string[]): string {
  try { return new Intl.ListFormat(readCodevalancheStudioFormattingLocale(), { style: "long", type: "conjunction" }).format(items) } catch { return items.join(", ") }
}

/** Files found are named up to a few, then counted; a file that is not as it was is always named. */
function describe(seen: Exclude<ProjectsMemorySeen, { folderUnreadable: true }>): string {
  const rest = seen.found.length - FOUND_SHOWN
  const found = rest > 1 ? [...seen.found.slice(0, FOUND_SHOWN).map(isolated), studioT("studio.count.files", { count: rest })] : seen.found.map(isolated)
  const whole = !seen.changed.length && !seen.unreadable.length && !seen.missing.length
  const named = (names: readonly string[], key: "seenChanged" | "seenUnreadable" | "seenMissing") => names.length ? studioT(`studio.projects.configuration.${key}`, { files: list(names.map(isolated)) }) : null
  return [
    seen.moved ? studioT(seen.moved === "project" ? "studio.projects.configuration.seenProjectMoved" : "studio.projects.configuration.seenMemoryMoved") : null,
    whole ? studioT("studio.projects.configuration.seenAllFound") : found.length ? studioT("studio.projects.configuration.seenFound", { files: list(found) }) : null,
    named(seen.changed, "seenChanged"), named(seen.unreadable, "seenUnreadable"), named(seen.missing, "seenMissing"),
  ].filter(Boolean).join(" ")
}

/** F08: after the project's folder moved or a memory file went, what is there and what is not, until the owner read it. */
export function CodevalancheStudioMemorySeen({ seen, onAccept }: { seen: ProjectsMemorySeen | null | undefined; onAccept: ((version: string) => void) | null }) {
  if (!seen) return null
  if (seen.folderUnreadable) return <p data-testid="projects-memory-seen" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{studioT("studio.projects.configuration.seenFolderUnreadable")}</p>
  return <div data-testid="projects-memory-seen" className="flex min-w-0 flex-wrap items-baseline gap-x-2">
    <p className={`${SETTINGS_ROW_DESCRIPTION_CLASS} min-w-0 [overflow-wrap:anywhere]`}>{describe(seen)}</p>
    {onAccept ? <Button type="button" variant="link" size="sm" className="px-0" onClick={() => onAccept(seen.version)}>{studioT("studio.controls.titleBar.ok")}</Button> : null}
  </div>
}
