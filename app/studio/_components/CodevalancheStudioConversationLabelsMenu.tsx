"use client"

import { Check } from "@/components/ui/icons"
import * as ContextMenu from "@/components/ui/context-menu"
import { DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { PLATFORM_OVERLAY_ITEM_CLASS } from "@/lib/ui/overlay-styles"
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

/** The labels as check rows, inside the conversation menu's "Organize >". */
export function CodevalancheConversationLabelItems({ kind, labels }: { kind: "dropdown" | "context"; labels: CodevalancheConversationLabelToggle }) {
  const itemClass = cn(PLATFORM_OVERLAY_ITEM_CLASS, "h-[var(--cv-control-md)] rounded-cv-control")
  return kind === "dropdown"
    ? CODEVALANCHE_STUDIO_CONVERSATION_LABELS.map(label => <DropdownMenuCheckboxItem key={label} data-testid={`conversation-menu-label-${label}`}
      checked={labels.active.includes(label)} onSelect={event => event.preventDefault()} onCheckedChange={() => labels.onToggle(label)}>
      <LabelDot label={label} />
      {studioT(CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label])}
    </DropdownMenuCheckboxItem>)
    : CODEVALANCHE_STUDIO_CONVERSATION_LABELS.map(label => <ContextMenu.CheckboxItem key={label} data-testid={`conversation-context-label-${label}`}
      checked={labels.active.includes(label)} onSelect={event => event.preventDefault()} onCheckedChange={() => labels.onToggle(label)} className={itemClass}>
      <LabelDot label={label} />
      <span className="min-w-0 flex-1">{studioT(CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label])}</span>
      <ContextMenu.ItemIndicator><Check className="size-[var(--cv-icon)]" /></ContextMenu.ItemIndicator>
    </ContextMenu.CheckboxItem>)
}
