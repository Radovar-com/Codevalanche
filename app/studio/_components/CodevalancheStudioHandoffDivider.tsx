"use client"
import { ArrowRight, ArrowLeftRight } from "@/components/ui/icons"
import { ProviderIcon } from "./ProviderIcon"
import type { AgentHandoffMarker } from "./agentHandoffMarker"

/** The thin centred line where one agent handed the conversation to another (owner, 8 Nov 2026). */
export function CodevalancheStudioHandoffDivider({ divider }: { divider: AgentHandoffMarker & { label: string; stateLabel?: string | null } }) {
  const name = `${divider.label}: ${divider.fromLabel} → ${divider.toLabel}${divider.stateLabel ? ` · ${divider.stateLabel}` : ""}`
  return <div role="separator" aria-label={name} data-testid="studio-chat-handoff-divider"
    className="mb-4 flex items-center gap-3 text-platform-caption text-[var(--cv-fg-muted)]">
    <span aria-hidden className="h-px flex-1 bg-[var(--cv-border-subtle)]" />
    <span aria-hidden className="flex min-w-0 max-w-[80%] items-center gap-2" title={name}>
      <ArrowLeftRight className="size-[var(--cv-icon)] shrink-0" />
      <span className="shrink-0">{divider.label}</span>
      <ProviderIcon provider={divider.fromDriver} className="size-[var(--cv-icon)] shrink-0" />
      <span className="min-w-0 truncate">{divider.fromLabel}</span>
      <ArrowRight size="sm" className="rtl:-scale-x-100" />
      <ProviderIcon provider={divider.toDriver} className="size-[var(--cv-icon)] shrink-0" />
      <span className="min-w-0 truncate text-[var(--codevalanche-neutral-900)]">{divider.toLabel}</span>
      {divider.stateLabel ? <span className="shrink-0" data-testid="studio-chat-handoff-state">· {divider.stateLabel}</span> : null}
    </span>
    <span aria-hidden className="h-px flex-1 bg-[var(--cv-border-subtle)]" />
  </div>
}
