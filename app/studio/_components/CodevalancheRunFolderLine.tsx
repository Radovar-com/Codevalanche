import { Folder } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CHAT_META_CLASS } from "@/lib/ui/conversation-styles"

/**
 * "Working in <folder>": the folder a live run's agent works in. It opens the
 * run -- the conversation draws it above the run's answer, the timeline under
 * the transcript only while the run has no answer yet (Maintainer, 5 Dec 2026).
 */
export function CodevalancheRunFolderLine({ path }: { path: string }) {
  const label = studioT("studio.runCard.folder.workingIn", { folder: path })
  return (
    <div data-testid="codevalanche-run-folder-line" className={`flex min-h-[var(--cv-control-sm)] min-w-0 max-w-full items-center gap-[var(--cv-space-2)] ${CHAT_META_CLASS}`}>
      <Folder aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" />
      <span className="min-w-0 truncate" title={label}>{label}</span>
    </div>
  )
}
