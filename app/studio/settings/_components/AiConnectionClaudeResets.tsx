"use client"

import { useRef, useState } from "react"
import { openCodevalancheStudioExternalUrl } from "@/app/studio/_components/codevalancheStudioExternalLinkOpen"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { ExternalLink } from "@/components/ui/icons"
import { formatCodevalancheSettingsDate, formatCodevalancheSettingsTime, translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"

/** Where Anthropic lists an account's limit resets and lets the person use one. */
const CLAUDE_USAGE_PAGE_URL = "https://claude.ai/settings/usage"

/**
 * Claude's limit resets (owner, 23 Dec 2026). Claude Code reports neither how
 * many an account has nor when they expire, and offers other apps no way to use
 * one (`get_usage`, 2.1.357), so the count is said to be unknown, never 0. The
 * question states what is known here; the reset itself is chosen and confirmed
 * on Anthropic's own page. Nothing in this app spends one.
 */
export function AiConnectionClaudeResets({ weekResetsAt, nowMs }: {
  /** Seconds; null when Claude Code named no weekly reset. */
  weekResetsAt: number | null
  nowMs: number
}) {
  const [dialog, setDialog] = useState<"closed" | "open">("closed")
  const block = useRef<HTMLElement>(null)
  const weekMs = weekResetsAt !== null && weekResetsAt * 1_000 > nowMs ? weekResetsAt * 1_000 : null
  const week = weekMs === null ? null
    : `${formatCodevalancheSettingsDate(weekMs, { month: "short", year: false })}, ${formatCodevalancheSettingsTime(weekMs)}`
  return <section ref={block} className="min-w-0 space-y-2 border-t border-[var(--cv-border-subtle)] pt-3" data-testid="ai-connection-claude-resets" aria-label={studioT("studio.subscriptions.claudeResets.title")}>
    <h5 className="text-platform-body-lg cv-ai-type-caption font-semibold">{studioT("studio.subscriptions.claudeResets.title")}</h5>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <p className={AI_CONNECTION_COPY_CLASS + " min-w-0 flex-1 basis-60"}>{studioT("studio.subscriptions.claudeResets.body")}</p>
      <Button variant="outline" className="min-h-(--ui-touch-control-height) sm:min-h-[var(--cv-control-lg)] shrink-0 rounded-cv-control text-platform-body-lg cv-ai-type-caption"
        onClick={() => setDialog("open")}>{studioT("studio.subscriptions.claudeResets.use")}<ExternalLink aria-hidden className="size-[var(--cv-icon)]" /></Button>
    </div>
    <ConfirmDialog open={dialog === "open"} onOpenChange={next => setDialog(next ? "open" : "closed")} title={studioT("studio.subscriptions.claudeResets.confirmTitle")}
      description={[studioT("studio.subscriptions.claudeResets.confirmBody"), week ? studioT("studio.subscriptions.claudeResets.confirmWeek", { date: week }) : null,
        studioT("studio.subscriptions.claudeResets.confirmNext")].filter(Boolean).join(" ")}
      confirmLabel={studioT("studio.subscriptions.claudeResets.continue")} cancelLabel={t("common.cancel")}
      destructive={false} isPending={false} returnFocusFallback={() => block.current} testId="ai-connection-claude-reset-confirmation"
      onConfirm={() => { setDialog("closed"); openCodevalancheStudioExternalUrl(CLAUDE_USAGE_PAGE_URL) }} />
  </section>
}
