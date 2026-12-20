"use client"

import type { RefCallback } from "react"
import { Button } from "@/components/ui/button"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import type { AiConnectionId, AiConnectionsDisplay } from "./aiConnectionsUiContracts"
import { AI_CONNECTION_COPY_CLASS, AI_CONNECTION_NAV_ROW_CLASS, AiConnectionStatusDot, aiConnectionConfirmed, aiConnectionNeedsAttention, aiConnectionTitle, aiConnectionStatus } from "./aiConnectionsPresentation"
import { useCodevalancheSettingsPointerReorder } from "./useCodevalancheSettingsPointerReorder"
import { aiConnectionOrderBrand } from "./aiConnectionsOrder"
import { ProviderOptionLabel } from "@/app/studio/_components/ProviderIcon"
import { resolveCodevalancheProviderDriverAlias } from "@/lib/ai/providerIdentity"

export function AiConnectionsList({ entries, describe, onOpen, rowRef, empty, ordering, selectedId }: {
  entries: readonly CodevalancheConfiguredConnection[]
  describe: (entry: CodevalancheConfiguredConnection) => AiConnectionsDisplay
  onOpen: (id: AiConnectionId) => void
  rowRef: (id: AiConnectionId) => RefCallback<HTMLButtonElement>
  empty: string
  ordering?: { brandIds: readonly string[]; move: (source: string, target: string) => void }
  /**
   * AI-urile tale (owner, 29 Oct 2026): the list stands beside the open
   * connection's page, one short row each; the selected row is the page shown.
   * Rows retain their account names and say how they connect or what they need.
   */
  selectedId?: AiConnectionId | null
}) {
  const visibleBrands = [...new Set(entries.map(entry => aiConnectionOrderBrand(entry)?.id).filter((value): value is NonNullable<typeof value> => value !== undefined))]
  const canReorder = Boolean(ordering && visibleBrands.length > 1)
  const reorder = useCodevalancheSettingsPointerReorder({ ids: visibleBrands, disabled: !canReorder,
    onDrop: (source, _from, to) => { const target = visibleBrands[to]; if (target) ordering?.move(source, target) } })
  return entries.length ? <ul {...reorder.scopeProps} className="grid gap-1" data-testid="ai-connections-nav">
    {entries.map((entry, index) => {
      const display = describe(entry)
      const name = aiConnectionTitle(entry, display)
      const brand = aiConnectionOrderBrand(entry)
      const startsFamily = index > 0 && aiConnectionOrderBrand(entries[index - 1]!)?.id !== brand?.id
      const isCurrent = selectedId === entry.connectionId
      const status = aiConnectionNeedsAttention(entry) || !aiConnectionConfirmed(entry) ? aiConnectionStatus(entry, display.checking) : display.methodLabel
      return <li key={entry.connectionId} {...(brand ? reorder.itemProps(brand.id) : {})}
        data-reorder-target={brand && reorder.targetId === brand.id ? brand.id : undefined}
        data-family-start={startsFamily || undefined}
        className={"group/ai-row relative flex min-w-0 items-center rounded-cv-control " + (startsFamily ? "mt-1 border-t border-[var(--cv-border-subtle)] pt-1 " : "") + (brand && reorder.draggedId === brand.id ? "opacity-60 " : "")
          + (brand && reorder.targetId === brand.id ? "outline outline-2 outline-offset-2 outline-[var(--cv-focus-ring)]" : "")}>
        <Button ref={rowRef(entry.connectionId)} variant="native" size="unstyled" {...(canReorder && brand ? reorder.gripProps(brand.id) : {})}
          className={AI_CONNECTION_NAV_ROW_CLASS + (isCurrent ? "" : " ui-hover-surface") + (canReorder && brand ? " touch-none" : "")} aria-current={isCurrent ? "page" : undefined}
          aria-keyshortcuts={canReorder && brand ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          onKeyDown={event => {
            if (!canReorder || !brand || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return
            event.preventDefault(); event.stopPropagation()
            const index = visibleBrands.indexOf(brand.id), target = visibleBrands[index + (event.key === "ArrowUp" ? -1 : 1)]
            if (target) ordering?.move(brand.id, target)
          }}
          aria-label={t("settings.aiConnections.showDetails", { name })} onClick={() => onOpen(entry.connectionId)}
          data-connection-id={entry.connectionId}>
          <span className="block min-w-0 flex-1 space-y-1">
            <ProviderOptionLabel provider={resolveCodevalancheProviderDriverAlias(entry.driverId)} agentId={entry.externalAgent?.agentId}
              label={<span className="block whitespace-normal break-words">{name}</span>} className="font-semibold text-[var(--cv-fg)]" />
            <span className={"block " + AI_CONNECTION_COPY_CLASS}>{status}</span>
          </span>
          <AiConnectionStatusDot entry={entry} />
        </Button>
      </li>
    })}
  </ul> : <p className={"px-2 py-2 " + AI_CONNECTION_COPY_CLASS}>{empty}</p>
}
