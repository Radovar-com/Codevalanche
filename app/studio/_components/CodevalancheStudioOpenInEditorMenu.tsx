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
import * as ContextMenu from "@/components/ui/context-menu"
import { PLATFORM_OVERLAY_CONTENT_CLASS, PLATFORM_OVERLAY_ITEM_CLASS } from "@/lib/ui/overlay-styles"
import { cn } from "@/lib/utils"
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
  const [installed, setInstalled] = useState<readonly CodevalancheStudioExternalEditor[] | null>(null)
  const [preferred, setPreferred] = useState<CodevalancheStudioExternalEditor | null>(() => enabled ? readCodevalancheStudioPreferredEditor() : null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    void readCodevalancheStudioInstalledEditors().then(editors => { if (live) setInstalled(editors) })
    return () => { live = false }
  }, [enabled])
  return {
    ...selectCodevalancheStudioOfferedEditors(enabled ? installed : [], preferred),
    pick: (editor) => { rememberCodevalancheStudioPreferredEditor(editor); setPreferred(editor) },
  }
}

/**
 * f45 ("Open in"): "Open in editor › VS Code / Cursor / Windsurf" for a
 * project folder, shared by the project menu and the conversation menu. Only
 * the editors installed on this PC are listed; with none, the entry hides.
 */
export function CodevalancheStudioOpenInEditorMenu(input: { rootDir: string | null | undefined; testIdPrefix: string; kind?: "dropdown" | "context" }) {
  const offered = useCodevalancheStudioOfferedEditors()
  const rootDir = input.rootDir
  if (!rootDir || offered.editors.length === 0) return null
  async function open(editor: CodevalancheStudioExternalEditor) {
    offered.pick(editor)
    const message = describeCodevalancheStudioEditorOpenOutcome(await openCodevalancheStudioPathInEditor(rootDir!, editor), editor)
    if (message) showToast({ kind: "error", message })
  }
  // MENIURI-24n (M3): the right-click menu offers it too, built from the context-menu parts (a dropdown sub there would not render).
  if (input.kind === "context") {
    const itemClass = cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-lg")
    return <ContextMenu.Sub>
      <ContextMenu.SubTrigger data-testid={`${input.testIdPrefix}-open-in-editor`} className={itemClass}>
        <CodeXml className="size-[var(--cv-icon)]" />
        {studioT("studio.controls.projectMenu.openInEditor")}
      </ContextMenu.SubTrigger>
      <ContextMenu.Portal>
        <ContextMenu.SubContent className={cn(PLATFORM_OVERLAY_CONTENT_CLASS, "z-[141] min-w-[calc(var(--cv-u)*176)] p-1 shadow-2xl")}>
          {offered.editors.map(editor => <ContextMenu.Item key={editor.id} data-testid={`${input.testIdPrefix}-editor-${editor.id}`} onSelect={() => void open(editor.id)} className={itemClass}>
            {editor.name}
          </ContextMenu.Item>)}
        </ContextMenu.SubContent>
      </ContextMenu.Portal>
    </ContextMenu.Sub>
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid={`${input.testIdPrefix}-open-in-editor`}>
        <CodeXml className="size-[var(--cv-icon)]" />
        {studioT("studio.controls.projectMenu.openInEditor")}
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent>
          {offered.editors.map(editor => (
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
