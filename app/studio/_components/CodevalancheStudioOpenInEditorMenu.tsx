"use client"

import { useEffect, useState } from "react"
import { ChevronDown, CodeXml } from "@/components/ui/icons"
import { showToast } from "@/components/ui/toast"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import {
  describeCodevalancheStudioEditorOpenOutcome,
  openCodevalancheStudioPathInEditor,
  readCodevalancheStudioInstalledEditors,
  readCodevalancheStudioPreferredEditor,
  rememberCodevalancheStudioPreferredEditor,
  selectCodevalancheStudioOfferedEditors,
  type CodevalancheStudioExternalEditor,
  type CodevalancheStudioOfferedEditors,
} from "./codevalancheStudioFileExternalActions.ts"

/** f45: the installed editors, read when the control mounts; every editor until the shell answers. */
export function useCodevalancheStudioOfferedEditors(enabled = true): CodevalancheStudioOfferedEditors & { pick: (editor: CodevalancheStudioExternalEditor) => void } {
  const [discovery, setDiscovery] = useState<Awaited<ReturnType<typeof readCodevalancheStudioInstalledEditors>> | null>(null)
  const [preferred, setPreferred] = useState<CodevalancheStudioExternalEditor | null>(() => enabled ? readCodevalancheStudioPreferredEditor() : null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    void readCodevalancheStudioInstalledEditors().then(result => { if (live) setDiscovery(result) })
    return () => { live = false }
  }, [enabled])
  // The web and older hosts cannot enumerate editors. A refusal or a broken
  // receipt must not offer every editor as though no native method existed.
  const installed = !discovery || discovery.status === "unavailable" ? null
    : discovery.status === "ready" ? discovery.editors : []
  return {
    ...selectCodevalancheStudioOfferedEditors(enabled ? installed : [], preferred),
    pick: (editor) => { rememberCodevalancheStudioPreferredEditor(editor); setPreferred(editor) },
  }
}

/** The installed editors for one folder, and opening it in one of them. No folder, no editors. */
export function useCodevalancheStudioOpenInEditor(rootDir: string | null | undefined) {
  const { editors } = useCodevalancheStudioOfferedEditors(Boolean(rootDir))
  async function open(editor: CodevalancheStudioExternalEditor) {
    const message = describeCodevalancheStudioEditorOpenOutcome(await openCodevalancheStudioPathInEditor(rootDir!, editor), editor)
    if (message) showToast({ kind: "error", message })
  }
  return { editors: rootDir ? editors : [], open }
}

/**
 * f45 ("Open in"): "Open in editor › VS Code / Cursor / Windsurf" for a
 * project folder, in the project menu. Only the editors installed on this PC
 * are listed; with none, the entry hides.
 */
export function CodevalancheStudioOpenInEditorMenu(input: { rootDir: string | null | undefined; testIdPrefix: string }) {
  const { editors, open } = useCodevalancheStudioOpenInEditor(input.rootDir)
  if (editors.length === 0) return null
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid={`${input.testIdPrefix}-open-in-editor`}>
        <CodeXml className="size-[var(--cv-icon)]" />
        {studioT("studio.controls.projectMenu.openInEditor")}
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent>
          {editors.map(editor => (
            <DropdownMenuItem key={editor.id} data-testid={`${input.testIdPrefix}-editor-${editor.id}`} onSelect={() => void open(editor.id)}>
              {editor.name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  )
}

const FILE_EDITOR_CHOICE_CLASS = `grid h-8 w-6 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface ${PLATFORM_TRANSITION_COLORS_CLASS} ${PLATFORM_FOCUS_RING_INSET_CLASS}`

/**
 * f45: the chevron beside the file view's "Open": the other installed editors
 * for THIS file. Picking one opens the file there and makes it the editor
 * "Open" uses next time. Hidden with a single editor.
 */
export function CodevalancheStudioFileEditorChoice(input: {
  offered: CodevalancheStudioOfferedEditors
  onOpen: (editor: CodevalancheStudioExternalEditor) => void
}) {
  if (input.offered.editors.length < 2) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="unstyled" aria-label={studioT("studio.files.chooseEditor")} title={studioT("studio.files.chooseEditor")} data-testid="codevalanche-studio-file-choose-editor" className={FILE_EDITOR_CHOICE_CLASS}>
          <ChevronDown className="size-[var(--cv-icon)]" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {input.offered.editors.map(editor => (
          <DropdownMenuItem key={editor.id} data-testid={`codevalanche-studio-file-editor-${editor.id}`} onSelect={() => input.onOpen(editor.id)}>
            {studioT("studio.files.openInEditorNamed", { editor: editor.name })}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
