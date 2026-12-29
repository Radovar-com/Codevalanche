import { CodeXml, Earth, FileDiff, FileText, Files, Film, Folder, FolderOpen, Gamepad2, SquareTerminal } from "@/components/ui/icons"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import type { CodevalancheStudioProjectPurpose, CodevalancheStudioProjectTool } from "./codevalancheStudioProjectKind.ts"

type Look = { readonly label: CodevalancheStudioLocaleKey; readonly Icon: typeof Film }

/** The name and the sign of each project type, the same wherever a type is shown. */
export const NEW_PROJECT_KIND_LOOKS: Readonly<Record<CodevalancheStudioProjectPurpose, Look>> = {
  code: { label: "studio.newProject.kind.code", Icon: CodeXml },
  video: { label: "studio.newProject.kind.video", Icon: Film },
  game: { label: "studio.newProject.kind.game", Icon: Gamepad2 },
  document: { label: "studio.newProject.kind.document", Icon: FileText },
  empty: { label: "studio.newProject.kind.empty", Icon: Folder },
}

export const NEW_PROJECT_TOOL_LOOKS: Readonly<Record<CodevalancheStudioProjectTool, Look>> = {
  files: { label: "studio.panes.files", Icon: FolderOpen },
  changes: { label: "studio.panes.changes", Icon: FileDiff },
  terminal: { label: "studio.panes.terminal", Icon: SquareTerminal },
  browser: { label: "studio.panes.browser", Icon: Earth },
  video: { label: "studio.video.name", Icon: Film },
  game: { label: "studio.arcade.workshop", Icon: Gamepad2 },
  artifacts: { label: "studio.newProject.tool.page", Icon: Files },
}

/** The address in the example browser: an address, the same in every language. */
export const EXAMPLE_SITE = new URL("http://localhost:3000")
