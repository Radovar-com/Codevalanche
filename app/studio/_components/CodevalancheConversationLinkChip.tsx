"use client"

import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { MessageSquare, X } from "@/components/ui/icons"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { splitCodevalancheConversationLinks } from "@/lib/codevalanche/workspace/codevalancheConversationLink.ts"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute"
import { Button } from "@/components/ui/button"
import { splitPageLinks } from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import { CodevalancheStudioPageLink } from "./CodevalancheStudioPageLink.tsx"

const CHIP_CLASS = "inline-flex max-w-full items-center gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,currentColor_8%,transparent)] px-2 py-0 align-baseline text-platform-caption text-[var(--cv-fg)]"

/** Another conversation of this project, named by title. A click opens it. */
export function CodevalancheConversationLinkChip(input: { title: string; conversationId: string }) {
  const workspaceId = useSearchParams().get("workspaceId")
  const content = <><MessageSquare aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" /><span className="min-w-0 truncate">{input.title}</span></>
  return workspaceId
    ? <Link data-testid="conversation-link-chip" href={buildCodevalancheStudioFileRoute({ workspaceId, conversationId: input.conversationId })} title={input.title} className={`${CHIP_CLASS} ui-hover-surface`}>{content}</Link>
    : <span data-testid="conversation-link-chip" title={input.title} className={CHIP_CLASS}>{content}</span>
}

/** The words of a person's message, with its conversation links as chips. */
export function CodevalancheConversationLinkedText({ text }: { text: string }) {
  return <>{splitCodevalancheConversationLinks(text).map((part, index) => typeof part === "string"
    ? splitPageLinks(part).map((piece, partIndex) => typeof piece === "string" ? piece :
      <CodevalancheStudioPageLink key={partIndex} href={piece.href} className={CHIP_CLASS}>{piece.label}</CodevalancheStudioPageLink>)
    : <CodevalancheConversationLinkChip key={index} title={part.title} conversationId={part.conversationId} />)}</>
}

/** The links waiting in the composer; they join the message when it is sent. */
export function CodevalancheComposerConversationLinks(input: { links: readonly { title: string; conversationId: string }[]; onRemove(conversationId: string): void }) {
  if (!input.links.length) return null
  return <div data-testid="composer-conversation-links" className="flex flex-wrap gap-1 px-1 pb-1">
    {input.links.map(link => <span key={link.conversationId} className={CHIP_CLASS}>
      <MessageSquare aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
      <span className="min-w-0 max-w-64 truncate" title={link.title}>{link.title}</span>
      <Button variant="native" size="unstyled" type="button" aria-label={t("studio.githubTask.remove")} onClick={() => input.onRemove(link.conversationId)}
        className="grid size-[var(--cv-icon)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface"><X aria-hidden className="size-[var(--cv-icon)]" /></Button>
    </span>)}
  </div>
}
