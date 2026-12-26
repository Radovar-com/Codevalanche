"use client"

import type { ReactNode } from "react"
import { AlarmClock, ChevronRight, CodeXml, Download, ExternalLink, FileText, FolderOpen, Link2, Send, Tag } from "@/components/ui/icons"
import * as ContextMenu from "@/components/ui/context-menu"
import {
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { PLATFORM_OVERLAY_CONTENT_CLASS, PLATFORM_OVERLAY_ITEM_CLASS, PLATFORM_OVERLAY_SEPARATOR_CLASS } from "@/lib/ui/overlay-styles"
import { cn } from "@/lib/utils"
import { downloadConversationMarkdown, downloadConversationTransfer, translateConversationTransfer } from "./CodevalancheConversationTransfer"
import { CodevalancheConversationLabelItems, type CodevalancheConversationLabelToggle } from "./CodevalancheStudioConversationLabelsMenu.tsx"
import { useCodevalancheStudioOpenInEditor } from "./CodevalancheStudioOpenInEditorMenu"

/**
 * The conversation menu's submenus (owner, 26 Dec 2026: fifteen rows were too
 * many): "Open in", "Share" and "Organize", the same in the ... menu and on a
 * right-click. `kind` picks the Radix parts, which do not mix between the two.
 */
export type CodevalancheConversationMenuKind = "dropdown" | "context"

const CONTEXT_ITEM_CLASS = cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]")
const ICON_CLASS = "size-[var(--cv-icon)]"

function Row({ kind, testId, onSelect, children }: { kind: CodevalancheConversationMenuKind; testId: string; onSelect(): void; children: ReactNode }) {
  return kind === "context"
    ? <ContextMenu.Item data-testid={testId} onSelect={onSelect} className={CONTEXT_ITEM_CLASS}>{children}</ContextMenu.Item>
    : <DropdownMenuItem data-testid={testId} onSelect={onSelect}>{children}</DropdownMenuItem>
}

function Group({ kind, testId, icon, label, children }: { kind: CodevalancheConversationMenuKind; testId: string; icon: ReactNode; label: string; children: ReactNode }) {
  return kind === "context"
    ? <ContextMenu.Sub>
        <ContextMenu.SubTrigger data-testid={testId} className={CONTEXT_ITEM_CLASS}>
          {icon}{label}<ChevronRight aria-hidden className={cn("ms-auto rtl:rotate-180", ICON_CLASS)} />
        </ContextMenu.SubTrigger>
        <ContextMenu.Portal>
          <ContextMenu.SubContent className={cn(PLATFORM_OVERLAY_CONTENT_CLASS, "z-[var(--z-popover)] min-w-[var(--cv-size-menu-minimum)] p-1 shadow-2xl")}>{children}</ContextMenu.SubContent>
        </ContextMenu.Portal>
      </ContextMenu.Sub>
    : <DropdownMenuSub>
        <DropdownMenuSubTrigger data-testid={testId}>{icon}{label}</DropdownMenuSubTrigger>
        <DropdownMenuPortal><DropdownMenuSubContent>{children}</DropdownMenuSubContent></DropdownMenuPortal>
      </DropdownMenuSub>
}

/** "Open in >": the file manager and the installed editors. With no editor, the one row stands on its own. */
export function CodevalancheConversationOpenInGroup({ kind, rootDir, onReveal }: { kind: CodevalancheConversationMenuKind; rootDir: string | null | undefined; onReveal(): void }) {
  const { editors, open } = useCodevalancheStudioOpenInEditor(rootDir)
  const id = kind === "context" ? "conversation-context" : "conversation-menu"
  if (editors.length === 0) return <Row kind={kind} testId={`${id}-explorer`} onSelect={onReveal}><FolderOpen className={ICON_CLASS} />{studioT("studio.remaining.openInExplorer")}</Row>
  return <Group kind={kind} testId={`${id}-open-in`} icon={<ExternalLink className={ICON_CLASS} />} label={studioT("studio.conversation.menu.openIn")}>
    <Row kind={kind} testId={`${id}-explorer`} onSelect={onReveal}><FolderOpen className={ICON_CLASS} />{studioT("studio.conversation.menu.explorer")}</Row>
    {editors.map(editor => <Row key={editor.id} kind={kind} testId={`${id}-editor-${editor.id}`} onSelect={() => void open(editor.id)}><CodeXml className={ICON_CLASS} />{editor.name}</Row>)}
  </Group>
}

/** "Share >": the link for another chat, and the two exports. */
export function CodevalancheConversationShareGroup({ kind, workspaceId, conversation, onCopyLink }: {
  kind: CodevalancheConversationMenuKind
  workspaceId: string
  conversation: { id: string; title: string }
  onCopyLink(): void
}) {
  const id = kind === "context" ? "conversation-context" : "conversation-menu"
  return <Group kind={kind} testId={`${id}-share`} icon={<Send className={ICON_CLASS} />} label={studioT("studio.conversation.menu.share")}>
    <Row kind={kind} testId={`${id}-copy-link`} onSelect={onCopyLink}><Link2 className={ICON_CLASS} />{studioT("studio.remaining.copyLink")}</Row>
    <Row kind={kind} testId={`${id}-export`} onSelect={() => void downloadConversationTransfer(workspaceId, conversation.id)}>
      <Download className={ICON_CLASS} />{translateConversationTransfer("studio.transfer.export")}</Row>
    <Row kind={kind} testId={`${id}-export-markdown`} onSelect={() => void downloadConversationMarkdown(workspaceId, conversation.id, conversation.title)}>
      <FileText className={ICON_CLASS} />{translateConversationTransfer("studio.transfer.exportMarkdown")}</Row>
  </Group>
}

/** "Organize >": Snooze and the labels. Where a card has no labels, Snooze stands on its own. */
export function CodevalancheConversationOrganizeGroup({ kind, labels, onSnooze }: { kind: CodevalancheConversationMenuKind; labels?: CodevalancheConversationLabelToggle; onSnooze?(): void }) {
  const id = kind === "context" ? "conversation-context" : "conversation-menu"
  const snooze = onSnooze ? <Row kind={kind} testId={`${id}-snooze`} onSelect={onSnooze}><AlarmClock className={ICON_CLASS} />{studioT("studio.sidebar.snoozeUntilTomorrow")}</Row> : null
  if (!labels) return snooze
  return <Group kind={kind} testId={`${id}-organize`} icon={<Tag className={ICON_CLASS} />} label={studioT("studio.conversation.menu.organize")}>
    {snooze}
    {snooze ? kind === "context" ? <ContextMenu.Separator className={cn(PLATFORM_OVERLAY_SEPARATOR_CLASS, "-mx-1 my-1")} /> : <DropdownMenuSeparator /> : null}
    <CodevalancheConversationLabelItems kind={kind} labels={labels} />
  </Group>
}
