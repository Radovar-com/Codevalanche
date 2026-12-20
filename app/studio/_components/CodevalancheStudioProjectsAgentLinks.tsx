"use client"
import { useCallback, useEffect, useMemo, useState } from "react"
import { FileText, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { describeCodevalancheRelativeTime } from "@/lib/localization/codevalancheTimeFormat"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import type { ProjectsAgentLinkFile, ProjectsAgentLinkPullRequest, ProjectsAgentLinksView } from "../../../lib/projects/codevalancheProjectsView.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"
import { openCodevalancheStudioExternalUrl } from "./codevalancheStudioExternalLinkOpen.ts"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared.ts"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { readProjectsAgentLinksDismissed, selectProjectsAgentLinks, writeProjectsAgentLinksDismissed } from "./codevalancheStudioProjectsAgentLinksModel.ts"

const editablePath = (path: string) => /\.(?:[cm]?[jt]sx?|json5?|ya?ml|toml|ini|conf|mdx?|txt|csv|log|html?|css|scss|less|xml|py|rs|go|java|kt|swift|c|cpp|h|hpp|cs|rb|php|sql|sh|ps1|bat)$/iu.test(path)
  || !path.split(/[\\/]/u).at(-1)?.includes(".")

/** A pull request row takes its state's colour, as on GitHub; one whose state is unknown stays neutral. */
const PULL_REQUEST_TONE: Record<NonNullable<ProjectsAgentLinkPullRequest["state"]> | "unknown", { color: string; Icon: typeof GitPullRequest }> = {
  open: { color: "var(--cv-success)", Icon: GitPullRequest },
  draft: { color: "var(--cv-fg-muted)", Icon: GitPullRequestDraft },
  merged: { color: "var(--codevalanche-group-purple)", Icon: GitMerge },
  closed: { color: "var(--cv-danger)", Icon: GitPullRequestClosed },
  unknown: { color: "var(--cv-fg-muted)", Icon: GitPullRequest },
}
const rowClass = "flex min-h-[var(--cv-control-lg)] min-w-0 items-center gap-1 rounded-xl border pe-1 text-platform-body-lg"
const rowButtonClass = `flex min-h-[var(--cv-control-lg)] min-w-0 flex-1 items-center gap-2 rounded-xl px-3 text-start outline-none ${PLATFORM_FOCUS_RING_CLASS}`

/**
 * The pull requests and files of one Projects conversation, above its composer (owner, 30 Oct 2026, from
 * claude.ai's threads): a coloured row per pull request, a row per produced file with when it last changed,
 * an X to hide a row on this computer, and "Show N more" past two rows. Outside a project it draws nothing.
 */
export function CodevalancheStudioProjectsAgentLinks(input: { workspaceId: string | null; conversationId: string | null; running: boolean }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const surface = useCodevalancheStudioCoordinator()
  const { workspaceId, conversationId } = input
  const inProject = !!surface && !!workspaceId && !!conversationId && surface.workspaceId === workspaceId
    && (surface.conversationId === conversationId || !!surface.overview?.threads.some(thread => thread.conversationId === conversationId))
  const query = useMemo(() => ({ conversationId: conversationId ?? "" }), [conversationId])
  const ignoreAuthorization = useCallback(() => {}, [])
  const { data, reload } = useCodevalancheStudioProjectsView<ProjectsAgentLinksView>({ workspaceId: workspaceId ?? "", view: "links",
    enabled: inProject, query, onAuthorizationFailure: ignoreAuthorization })
  // Read again when this conversation's task moves on or its run ends: that is when a file or a pull request appears.
  const thread = surface?.overview?.threads.find(row => row.conversationId === conversationId)
  const tasks = surface?.overview?.tasks?.filter(task => task.conversationId === conversationId).map(task => `${task.state}:${task.updatedAt}`).join("|")
  const moment = `${thread?.status ?? ""}/${tasks ?? ""}/${input.running}`
  const [seenMoment, setSeenMoment] = useState(moment)
  useEffect(() => { if (moment !== seenMoment) { setSeenMoment(moment); if (inProject) void reload() } }, [moment, seenMoment, inProject, reload])

  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set())
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    setExpanded(false)
    setDismissed(workspaceId && conversationId ? readProjectsAgentLinksDismissed(workspaceId, conversationId) : new Set())
  }, [workspaceId, conversationId])
  const dismiss = (id: string) => setDismissed(current => {
    const next = new Set(current).add(id)
    if (workspaceId && conversationId) writeProjectsAgentLinksDismissed(workspaceId, conversationId, next)
    return next
  })

  if (!inProject || !data || data.conversationId !== conversationId) return null
  const { shown, hiddenCount, canCollapse } = selectProjectsAgentLinks(data, dismissed, expanded)
  if (!shown.length) return null
  const presentation = getCodevalancheTimePresentation(), now = Date.now()

  const pullRequestRow = (item: ProjectsAgentLinkPullRequest) => {
    const tone = PULL_REQUEST_TONE[item.state ?? "unknown"], name = `#${item.number}`
    return <li key={item.id} data-testid="projects-agent-link" data-kind="pull_request" data-state={item.state ?? "unknown"} className={rowClass}
      style={{ borderColor: `color-mix(in srgb, ${tone.color} 34%, var(--cv-border-subtle))`,
        background: `color-mix(in srgb, ${tone.color} ${item.state ? 14 : 0}%, var(--cv-surface-raised))` }}>
      <Button variant="native" size="unstyled" type="button" className={rowButtonClass} title={item.title ?? item.url} onClick={() => openCodevalancheStudioExternalUrl(item.url)}
        style={{ color: `color-mix(in srgb, ${tone.color} 72%, var(--cv-fg))` }}>
        <tone.Icon aria-hidden className="size-[var(--cv-icon)] shrink-0" />
        <span className="shrink-0 font-medium">{name}</span>
        <bdi className="min-w-0 truncate font-mono text-platform-body">{item.branch ?? item.repository}</bdi>
        {item.state ? <span className="ms-auto shrink-0 ps-2 font-medium">{t(`studio.coordinator.links.${item.state}`)}</span> : null}
      </Button>
      <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label={t("studio.coordinator.links.hide", { name })} title={t("studio.coordinator.links.hide", { name })}
        onClick={() => dismiss(item.id)}><X aria-hidden /></Button>
    </li>
  }
  const fileRow = (item: ProjectsAgentLinkFile) => {
    const when = describeCodevalancheRelativeTime(item.updatedAt, presentation, translator, now)
    const content = <>
      <FileText aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-secondary)]" />
      <bdi className="min-w-0 truncate text-[var(--cv-fg)]">{item.label}</bdi>
      {when.valid ? <span className="shrink-0 text-[var(--cv-fg-muted)]" title={when.exact}>{t("studio.coordinator.links.updated", { time: when.label })}</span> : null}
    </>
    return <li key={item.id} data-testid="projects-agent-link" data-kind="file" className={`${rowClass} border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]`}>
      {item.path && editablePath(item.path) && surface
        ? <Button variant="native" size="unstyled" type="button" className={rowButtonClass} onClick={() => surface.onOpenFile(item.path!)}>{content}</Button>
        : <a className={rowButtonClass} href={item.href} target="_blank" rel="noopener noreferrer">{content}</a>}
      <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label={t("studio.coordinator.links.hide", { name: item.label })} title={t("studio.coordinator.links.hide", { name: item.label })}
        onClick={() => dismiss(item.id)}><X aria-hidden /></Button>
    </li>
  }

  return <section data-testid="projects-agent-links" aria-label={t("studio.coordinator.links.region")} className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} min-w-0 pb-2`}>
    <ul className="flex min-w-0 flex-col gap-2">{shown.map(item => item.kind === "pull_request" ? pullRequestRow(item) : fileRow(item))}</ul>
    {hiddenCount > 0 || canCollapse ? <Button variant="ghost" size="sm" className="mt-1 min-h-[var(--cv-control-lg)] text-platform-body-lg text-[var(--cv-fg-secondary)]"
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {hiddenCount > 0 ? t("studio.coordinator.links.showMore", { count: hiddenCount }) : t("studio.coordinator.links.showLess")}</Button> : null}
  </section>
}
