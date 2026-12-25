// Shared leaf module for the Codevalanche Studio chat panel and its extracted
// section components: panel-scoped UI constants and the cross-component
// types. Keep this file dependency-light so panel sections never form
// import cycles.

import type { StudioChatQueuedPromptDelivery } from "../_state/studioReducer"
import { codevalancheWorkspaceNameFromFolder } from "../../../lib/codevalanche/workspace/workspaceFolderName.ts"

import {
  PLATFORM_FOCUS_RING_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
export const STUDIO_ROUND_ICON_BUTTON_CLASS = [
  "inline-flex shrink-0 items-center justify-center rounded-full",
  PLATFORM_TRANSITION_COLORS_CLASS,
  PLATFORM_FOCUS_RING_CLASS,
].join(" ")

export const CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS =
  "mx-auto w-[calc(100%-2*var(--codevalanche-density-chat-gutter-x))] max-w-[680px] sm:w-[calc(100%-2*var(--codevalanche-density-chat-gutter-x-lg))]"

export const CHAT_INPUT_MIN_ROWS = 1
export const CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID = "codevalanche-studio-slash-command-menu"

export type CodevalancheStudioChatPendingAttachment = {
  localId: string
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
  previewUrl: string | null
  status: "uploading" | "ready" | "error"
  error: string | null
  /** The stored file's id once uploaded (the store's own attachment carries it). */
  id?: string | null
  /** The file's text, cut at the preview limit; a whole paste when it fits. */
  previewText?: string | null
  largePaste?: import("./codevalancheStudioComposerPasteModel.ts").StudioComposerPasteCounts
}

export type CodevalancheStudioQueuedPrompt = {
  queueRowId?: string
  queueRowRevision?: number
  queueEditing?: boolean
  displayBody?: string
  id: string
  body: string
  createdAt: string
  attachments?: readonly CodevalancheStudioChatPendingAttachment[]
  /** Client projection shared with the queue authority and composer state. */
  queueDelivery?: StudioChatQueuedPromptDelivery
}

export type CodevalancheStudioChatModelNotice = {
  id: string
  label: string
  createdAt: string
}

export function formatComposerWorkspaceNameFromPath(path: string) {
  return codevalancheWorkspaceNameFromFolder(path) || "New Codevalanche project"
}
