"use client"
import { memo, useCallback, useSyncExternalStore } from "react"
import Link from "next/link"
import { translateCodevalancheSettings } from "../../../lib/localization/codevalancheSettingsLocalization.ts"
import { Check, Circle, X, ArrowUpRight } from "@/components/ui/icons"
import { Button } from "../../../components/ui/button"
import { Skeleton, SkeletonRegion } from "../../../components/ui/skeleton"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ProjectsAttentionDiscovery, ProjectsAttentionItemView } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import type { ProjectsAttentionMessageAnnotation } from "../../../lib/codevalanche/workspace/workspaceProjectsAttentionMessageAnnotation.ts"
import { readUnavailableStudioProjectsAttention as getUnavailable } from "./codevalancheStudioProjectsAttentionStore.ts"
import { useCodevalancheStudioProjectsAttentionStore } from "./useCodevalancheStudioProjectsAttention.ts"
import { useCodevalancheStudioProjectsNavigation } from "./codevalancheStudioProjectsNavigation.tsx"
import { resolveProjectsAttentionLabelKey } from "../../../lib/projects/codevalancheProjectsAttentionLabel.ts"
import { resolveMissionsAttentionLabel } from "../../../lib/projects/codevalancheMissionsAttentionLabel.ts"

const nothing = () => () => {}
const AttentionRow = memo(function AttentionRow({ item, workspaceId, rowId }: { item: ProjectsAttentionItemView; workspaceId: string; rowId: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const openThread = useCodevalancheStudioProjectsNavigation()
  const accepted = item.status === "approved" || item.status === "answered", Icon = accepted ? Check : item.status === "answered_declined" ? X : Circle
  const query = new URLSearchParams({ workspaceId, conversationId: item.conversationId })
  const href = `/studio?${query}${item.requestEventRef ? `#projects-native-request-${encodeURIComponent(item.requestEventRef)}` : ""}`
  // Review A3-02: a raw scope or fallback token reads as a sentence in the reader's language.
  // A Missions agent's waiting line is a fixed English sentence around its title: shown in the reader's language too.
  const labelKey = resolveProjectsAttentionLabelKey(item.label), missionsLabel = resolveMissionsAttentionLabel(item)
  const label = labelKey ? t(labelKey) : missionsLabel ? t(missionsLabel.key, { agent: missionsLabel.agent }) : item.label
  if (item.unsupported) return <li id={rowId} data-attention-item-id={item.itemId} className="py-2">
    <bdi>{label}</bdi> · <span role="status">{translateCodevalancheSettings("settings.voice.status.notSupported")}</span>
  </li>
  return <li id={rowId} data-attention-item-id={item.itemId} data-request-revision={item.requestRevision}
    className="flex min-w-0 items-start gap-2 border-t border-[var(--cv-border-subtle)] py-2 first:border-t-0">
    <Icon aria-hidden className="mt-3 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
    <div className="min-w-0 flex-1">
      <Link href={href} aria-label={`${t("studio.projects.attention.openThread")}: ${label}`}
        onClick={event => {
          if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
            && openThread?.({ workspaceId, conversationId: item.conversationId, requestEventRef: item.requestEventRef })) event.preventDefault()
        }}
        className="inline-flex min-h-[var(--cv-control-lg)] max-w-full items-center gap-1 break-words text-platform-body-lg text-[var(--cv-fg)] underline decoration-[var(--cv-border-subtle)] underline-offset-4 hover:decoration-current focus-visible:rounded-[var(--cv-radius-control)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
        <bdi className={item.status === "unresolved" ? "min-w-0 break-words" : "min-w-0 break-words text-[var(--cv-fg-muted)]"}>{label}</bdi><ArrowUpRight aria-hidden className="size-[var(--cv-icon)] shrink-0" />
      </Link>
      <p aria-live="polite" className="text-platform-body-lg text-[var(--cv-fg-muted)] sm:text-platform-caption">{t(`studio.projects.attention.${item.status}`)}
        {item.delivery?.state === "pending" ? ` · ${t("studio.projects.attention.deliveryPending")}`
          : item.delivery?.state === "unknown" ? ` · ${t("studio.projects.attention.deliveryUnknown")}`
          : item.delivery?.state === "not_delivered" ? ` · ${t("studio.projects.attention.deliveryFailed")}` : null}</p>
    </div>
  </li>
})
export function CodevalancheStudioProjectsAttentionBlock(input: {
  annotation: ProjectsAttentionMessageAnnotation; discovery?: ProjectsAttentionDiscovery | null; workspaceId: string; conversationId: string | null; surfaceId?: string | null
}) {
  const { t } = useCodevalancheStudioLocalization()
  const qualified = input.discovery?.workspaceId === input.workspaceId && input.discovery.conversationId === input.conversationId ? input.discovery : null
  const store = useCodevalancheStudioProjectsAttentionStore(qualified)
  const subscribe = useCallback((listener: () => void) => store ? store.subscribe(listener) : nothing(), [store])
  const snapshot = useSyncExternalStore(subscribe, store?.getSnapshot ?? getUnavailable, getUnavailable)
  const block = snapshot.view?.blocks.find(value => value.blockRef === input.annotation.blockRef && value.messageId === input.annotation.messageId
    && value.publicationReceiptRef === input.annotation.publicationReceiptRef && value.conversationId === input.conversationId)
  return <section data-testid="projects-attention-block" data-block-ref={input.annotation.blockRef}
    aria-label={t("studio.projects.attention.title")} className="my-3 min-w-0 rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-body-lg">
    <h3 className="font-medium text-[var(--cv-fg)]">{t("studio.projects.attention.title")}</h3>
    {snapshot.phase === "loading" ? <SkeletonRegion label={t("studio.core.loading")} className="space-y-2 py-3"><Skeleton className="h-5 w-4/5" /><Skeleton className="h-5 w-3/5" /></SkeletonRegion>
      : !block ? <p role="status" className="py-2 text-[var(--cv-fg-muted)]">{t("studio.projects.attention.unavailable")}</p>
      : <ul className="min-w-0">{block.items.map(item => <AttentionRow key={`${item.itemId}:${item.requestRevision}:${item.requestReceiptRef}`} item={item}
        workspaceId={input.workspaceId} rowId={`projects-attention-${encodeURIComponent(input.surfaceId ?? "main")}-${encodeURIComponent(block.blockRef)}-${encodeURIComponent(item.itemId)}`} />)}
        {Array.from({ length: block.invalidItems ?? 0 }, (_, index) =>
          <li key={index} className="py-2 text-[var(--cv-fg-muted)]"><span role="status">{t("studio.projects.attention.unavailable")}</span></li>)}
      </ul>}
    {snapshot.phase === "stale" && store ? <div className="flex flex-wrap items-center gap-2 border-t border-[var(--cv-border-subtle)] pt-2">
      <p role="status" className="min-w-0 flex-1 text-platform-body-lg text-[var(--cv-fg-muted)] sm:text-platform-caption">{t("studio.projects.attention.stale")}</p>
      <Button type="button" variant="outline" className="min-h-[var(--cv-control-lg)] whitespace-normal text-platform-body-lg" onClick={() => store.retry()}>{t("studio.core.tryAgain")}</Button>
    </div> : null}
  </section>
}
