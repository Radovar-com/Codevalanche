"use client"

import { Check, Tag } from "@/components/ui/icons"
import * as ContextMenu from "@/components/ui/context-menu"
import {
  DropdownMenuCheckboxItem,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { PLATFORM_OVERLAY_CONTENT_CLASS, PLATFORM_OVERLAY_ITEM_CLASS } from "@/lib/ui/overlay-styles"
import { cn } from "@/lib/utils"
import {
  CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS,
  CODEVALANCHE_STUDIO_CONVERSATION_LABELS,
  type CodevalancheStudioConversationLabel,
} from "./codevalancheStudioSidebarOrganizerModel.ts"

/** f47 labels: what a conversation menu needs to put labels on its card. */
export type CodevalancheConversationLabelToggle = {
  active: readonly CodevalancheStudioConversationLabel[]
  onToggle(label: CodevalancheStudioConversationLabel): void
}

function LabelDot({ label }: { label: CodevalancheStudioConversationLabel }) {
  return <span className="cv-sbc-label" data-label={label} aria-hidden="true" />
}

/** "Label >" in the ... menu, next to Snooze. */
export function CodevalancheConversationLabelsDropdownSub({ labels }: { labels: CodevalancheConversationLabelToggle }) {
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger data-testid="conversation-menu-labels">
      <Tag className="size-[var(--cv-icon)]" />
      {studioT("studio.sidebar.label.menu")}
    </DropdownMenuSubTrigger>
    <DropdownMenuPortal>
      <DropdownMenuSubContent>
        {CODEVALANCHE_STUDIO_CONVERSATION_LABELS.map(label => <DropdownMenuCheckboxItem key={label} data-testid={`conversation-menu-label-${label}`}
          checked={labels.active.includes(label)} onSelect={event => event.preventDefault()} onCheckedChange={() => labels.onToggle(label)}>
          <LabelDot label={label} />
          {studioT(CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label])}
        </DropdownMenuCheckboxItem>)}
      </DropdownMenuSubContent>
    </DropdownMenuPortal>
  </DropdownMenuSub>
}

/** The same "Label >" in the right-click menu. */
export function CodevalancheConversationLabelsContextSub({ labels }: { labels: CodevalancheConversationLabelToggle }) {
  const itemClass = cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-lg")
  return <ContextMenu.Sub>
    <ContextMenu.SubTrigger data-testid="conversation-context-labels" className={itemClass}>
      <Tag className="size-[var(--cv-icon)]" />
      {studioT("studio.sidebar.label.menu")}
    </ContextMenu.SubTrigger>
    <ContextMenu.Portal>
      <ContextMenu.SubContent className={cn(PLATFORM_OVERLAY_CONTENT_CLASS, "z-[141] min-w-[calc(var(--cv-u)*176)] p-1 shadow-2xl")}>
        {CODEVALANCHE_STUDIO_CONVERSATION_LABELS.map(label => <ContextMenu.CheckboxItem key={label} data-testid={`conversation-context-label-${label}`}
          checked={labels.active.includes(label)} onSelect={event => event.preventDefault()} onCheckedChange={() => labels.onToggle(label)} className={itemClass}>
          <LabelDot label={label} />
          <span className="min-w-0 flex-1">{studioT(CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label])}</span>
          <ContextMenu.ItemIndicator><Check className="size-[var(--cv-icon)]" /></ContextMenu.ItemIndicator>
        </ContextMenu.CheckboxItem>)}
      </ContextMenu.SubContent>
    </ContextMenu.Portal>
  </ContextMenu.Sub>
}
