"use client"

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { Download, MonitorCog, Plus } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { translateCodevalancheSettings as t, translateCodevalancheSettingsMessage as message } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import type { AiConnectionId, AiConnectionsSectionProps } from "./aiConnectionsUiContracts"
import { AiConnectionsList } from "./AiConnectionsList"
import { AiConnectionDetails, AiConnectionOperations } from "./AiConnectionDetails"
import { AiConnectionWizard } from "./AiConnectionWizard"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS, AI_CONNECTION_NAV_ROW_CLASS } from "./aiConnectionsPresentation"
import { useAiConnectionsOrder } from "./useAiConnectionsOrder"
import { aiConnectionsNeighborAfterRemoval } from "./aiConnectionsOrder"
import { AI_CONNECTIONS_FOCUS_VIEW_EVENT } from "./aiConnectionsFocus"
import { InlineError } from "@/components/ui/screen-states"

type View = { kind: "default" } | { kind: "detail"; id: AiConnectionId; quiet?: boolean } | { kind: "apps" }
/** The two kinds of AI a person has: accounts they connect, and models they download to this PC. */
type Side = "connections" | "local"
/** The action at the end of the switch's line: as tall as the switch on a desktop, finger-sized on a phone. */
const TOOLBAR_ACTION_CLASS = AI_CONNECTION_CONTROL_CLASS + " sm:min-h-[var(--cv-control-md)]"
export type AiConnectionsLocalView = "main" | "discover" | "advanced"

/**
 * AI-urile tale (owner-approved design, 29 Oct 2026) over the connections
 * centre: the list of the person's AIs stands beside the page of the one
 * chosen, with the PC's AI apps as their own row. Favorite models stand above
 * both, across the whole width (round 2, owner, 9 Nov 2026, #11). Add
 * opens the connection wizard over the current page. Presentation and navigation
 * only: the parent owns the shared snapshot and every action.
 *
 * Owner, 11 Nov 2026: one menu for every AI. "Local models" is no longer its
 * own Settings page. Under the shared favorites the page has two sides, chosen
 * with the segmented control every Settings page uses (as Plugins does):
 * "Connections", the list beside the page exactly as before, and "Local
 * models", the models of this PC across the whole width. A model of this PC is
 * not a connection, so it is not a row of the connections list. The one action
 * of each side stands at the end of the same line: "Add connection" or
 * "Download models".
 */
export function AiConnectionsSection(input: AiConnectionsSectionProps & { canConnect?: boolean }) {
  const order = useAiConnectionsOrder(input.inventory?.entries ?? [], input.ordering)
  const hasLocal = Boolean(input.localContent)
  const [side, setSide] = useState<Side>(input.initialView === "local" && hasLocal ? "local" : "connections")
  const [localView, setLocalView] = useState<AiConnectionsLocalView>("main")
  const [view, setView] = useState<View>(input.initialConnectionId ? { kind: "detail", id: input.initialConnectionId } : { kind: "default" })
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardBounds, setWizardBounds] = useState<{ width: number; height: number } | null>(null)
  const add = useRef<HTMLButtonElement>(null)
  const requestedView = useRef(input.initialView ?? null)
  const ids = useId()
  const rows = useRef(new Map<AiConnectionId, HTMLButtonElement>())
  const focusReturn = useRef<AiConnectionId | "add" | null>(null)
  const wizardResult = useRef<AiConnectionId | null>(null)
  const initial = useRef(input.initialConnectionId)
  // The ids in the order the list shows them, as one value so the effect below
  // re-reads them when a family is dragged, not only when the inventory changes.
  const shownKey = order.entries.map(entry => entry.connectionId).join("\n")
  const lastShown = useRef<readonly AiConnectionId[]>([])
  useLayoutEffect(() => {
    if (!wizardOpen) return
    const settings = add.current?.closest<HTMLElement>('[data-slot="dialog-content"]')
    if (!settings) return
    const measure = () => setWizardBounds({
      width: Math.max(0, settings.clientWidth - 32),
      height: Math.min(580, Math.floor(settings.clientHeight * 0.78)),
    })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(settings)
    return () => observer.disconnect()
  }, [wizardOpen])
  useEffect(() => {
    const reveal = (event: Event) => {
      const id = (event as CustomEvent<{ connectionId: AiConnectionId | null }>).detail?.connectionId
      setSide("connections")
      setView(current => {
        if (id) { focusReturn.current = null; return { kind: "detail", id } }
        if (current.kind === "detail") focusReturn.current = current.id
        return { kind: "default" }
      })
    }
    document.addEventListener(AI_CONNECTIONS_FOCUS_VIEW_EVENT, reveal)
    return () => document.removeEventListener(AI_CONNECTIONS_FOCUS_VIEW_EVENT, reveal)
  }, [])
  useEffect(() => {
    if (input.initialConnectionId && input.initialConnectionId !== initial.current) { setSide("connections"); setView({ kind: "detail", id: input.initialConnectionId }) }
    initial.current = input.initialConnectionId
  }, [input.initialConnectionId])
  useEffect(() => {
    // An old "Local models" link asked for this page: show it once per request, then the person navigates freely.
    if (input.initialView === "local" && requestedView.current !== "local" && hasLocal) { setSide("local"); setLocalView("main") }
    requestedView.current = input.initialView ?? null
  }, [input.initialView, hasLocal])
  useEffect(() => {
    // When the open AI is deleted, its page and focus go to the row beside it
    // in the list the person sees. RETIRED HERE: the neighbour came from
    // `input.inventory.entries`, which is sorted by connection id, not by the
    // provider families the list groups by -- so deleting OpenAI could open
    // Gemini three rows down instead of Claude, which moved up into its place.
    if (!input.inventory) return
    const previous = lastShown.current
    const current = (shownKey ? shownKey.split("\n") : []) as AiConnectionId[]
    lastShown.current = current
    if (view.kind !== "detail" || !previous.includes(view.id) || current.includes(view.id)) return
    const neighbor = aiConnectionsNeighborAfterRemoval(previous, current, view.id)
    focusReturn.current = neighbor ?? "add"
    setView(neighbor ? { kind: "detail", id: neighbor } : { kind: "default" })
  }, [input.inventory, shownKey, view])
  useEffect(() => {
    if (wizardOpen || !focusReturn.current) return
    const id = focusReturn.current
    focusReturn.current = null
    const row = id === "add" ? null : rows.current.get(id)
    ;(row ?? add.current)?.focus({ preventScroll: true })
  }, [view, wizardOpen])
  const firstId = order.entries[0]?.connectionId ?? null
  useEffect(() => {
    // The first AI's page, once shown, stays the page: reordering the list must not swap it.
    // It is shown quietly: opening the page does not pull focus away from where the person is.
    if (view.kind === "default" && firstId) setView({ kind: "detail", id: firstId, quiet: true })
  }, [view.kind, firstId])
  function finishWizard(id: AiConnectionId | null) {
    wizardResult.current = id
    setWizardOpen(false)
    if (id) setView({ kind: "detail", id, quiet: true })
  }
  const entries = order.entries
  // The page shown when nothing was chosen: the first AI; with none yet, the PC's AI apps.
  const page: Exclude<View, { kind: "default" }> = view.kind !== "default" ? view
    : entries[0] ? { kind: "detail", id: entries[0].connectionId, quiet: true } : { kind: "apps" }
  const shownSide: Side = side === "local" && hasLocal ? "local" : "connections"
  const sideId = (id: Side) => ids + "side-" + id, panelId = ids + "panel"
  const selectedEntry = page.kind === "detail" ? input.inventory?.entries.find(item => item.connectionId === page.id) ?? null : null
  const title = t("settings.aiConnections.title")
  return <div className={SETTINGS_PAGE_CLASS} data-testid="ai-connections-section" data-inventory-generation={input.inventory?.generation}>
    <h2 tabIndex={-1} data-ai-connections-list-heading className={SETTINGS_PAGE_TITLE_CLASS}>{t("settings.aiConnections.title")}</h2>
    {input.notice ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{message(input.notice)}</p> : null}
    {/* 1.1.69.7 live: the line stood for ever. Only a reading that is out of date says so ("stale"); one still
        being made ("cold") is the page's loading state, and a source this build cannot read ("unavailable",
        e.g. no agents source wired) is not out of date. A fresh reading clears it. */}
    {input.inventory && Object.values(input.inventory.sources).some(state => state === "stale") ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.sourceStale")}</p> : null}
    <AiConnectionOperations operations={input.operations.filter(operation => !operation.connectionId || !entries.some(entry => entry.connectionId === operation.connectionId))} />
    {order.error ? <InlineError>{t("settings.aiConnections.operationFailed")}</InlineError> : null}
    <p className="sr-only" aria-live="polite" aria-atomic="true">{order.announcement}</p>
    {input.favoritesContent ? <div data-testid="settings-ai-favorites-row">{input.favoritesContent}</div> : null}
    <section
      className={SETTINGS_GROUP_CLASS}
      data-ai-connection-dialog-open={wizardOpen ? "" : undefined}
      data-local-discover-dialog-open={localView === "discover" ? "" : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3" data-testid="settings-ai-toolbar">
        {hasLocal ? <SegmentedControl role="tablist" ariaLabel={title} value={shownSide} onValueChange={setSide} phoneSize="roomy" options={[
          { value: "connections", label: t("settings.connections.title"), id: sideId("connections"), controls: panelId, testId: "settings-ai-side-connections" },
          { value: "local", label: t("settings.localModels.title"), id: sideId("local"), controls: panelId, testId: "settings-ai-side-local" },
        ]} /> : <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.connections.title")}</h3>}
        {shownSide === "connections" ? input.offers.length ? (
          <Dialog open={wizardOpen} onOpenChange={setWizardOpen}>
            <DialogTrigger asChild>
              <Button ref={add} variant="secondary" className={TOOLBAR_ACTION_CLASS} data-testid="settings-ai-add">
                <Plus aria-hidden />{t("settings.aiConnections.add")}
              </Button>
            </DialogTrigger>
            <DialogContent
              closeLabel={t("common.close")}
              aria-describedby={undefined}
              overlayClassName="bg-black/30 backdrop-blur-[4px]"
              className="flex min-h-0 flex-col gap-0 overflow-hidden border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-0 text-[var(--cv-fg)] sm:max-w-[var(--cv-size-dialog-roomy)]"
              style={{
                "--ui-dialog-max-height": wizardBounds ? `${wizardBounds.height}px` : "min(580px, 76dvh)",
                width: wizardBounds ? `min(${wizardBounds.width}px, calc(100vw - 32px))` : undefined,
              } as CSSProperties}
              onOpenAutoFocus={event => {
                if (!(event.target instanceof HTMLElement)) return
                const heading = event.target.querySelector<HTMLElement>("h2[tabindex='-1']")
                if (!heading) return
                event.preventDefault()
                heading.focus({ preventScroll: true })
              }}
              onCloseAutoFocus={event => {
                const id = wizardResult.current
                wizardResult.current = null
                const target = (id ? rows.current.get(id) : null) ?? add.current
                if (!target?.isConnected) return
                event.preventDefault()
                target.focus({ preventScroll: true })
              }}
            >
              <DialogTitle className="sr-only" aria-hidden="true">{t("settings.aiConnections.add")}</DialogTitle>
              <AiConnectionWizard {...input} inDialog onFinish={finishWizard} onExisting={finishWizard} />
            </DialogContent>
          </Dialog>
        ) : null
          // On the models' own pages (Find a model, Advanced) the action is not repeated above them.
          : localView === "main" ? <Button variant="secondary" className={TOOLBAR_ACTION_CLASS} data-testid="settings-ai-download-models"
            onClick={() => setLocalView("discover")}>
            <Download aria-hidden />{t("settings.aiConnections.downloadModels")}
          </Button> : null}
      </div>
      <div className="@container" role={hasLocal ? "tabpanel" : undefined} id={hasLocal ? panelId : undefined}
        aria-labelledby={hasLocal ? sideId(shownSide) : undefined} data-testid="settings-ai-side-panel" data-side={shownSide}>
        {shownSide === "local" ? <div className="min-w-0" data-testid="settings-ai-local">{input.localContent?.({ view: localView, onViewChange: setLocalView })}</div>
          // overflow-clip, not the card's overflow-hidden: the list stays in sight while a long page scrolls, which a scroll container would prevent.
          : <div className={SETTINGS_CARD_CLASS + " flex min-w-0 flex-col overflow-clip! @[720px]:flex-row"} data-testid="settings-ai-split">
        <nav aria-label={title} className="min-w-0 shrink-0 border-b border-[var(--cv-border-subtle)] p-2 @[720px]:sticky @[720px]:top-0 @[720px]:max-h-[calc(100dvh-6rem)] @[720px]:w-[calc(var(--cv-u)*256)] @[720px]:self-start @[720px]:overflow-y-auto @[720px]:border-b-0" data-testid="settings-ai-list">
          <AiConnectionsList entries={entries} describe={input.describeConnection} onOpen={id => setView({ kind: "detail", id })}
            ordering={order.ordering} selectedId={selectedEntry?.connectionId ?? null}
            rowRef={id => node => { if (node) rows.current.set(id, node); else rows.current.delete(id) }}
            empty={t(!input.inventory ? "settings.aiConnections.loading" : "settings.aiConnections.empty")} />
          {input.listFooter ? <div className="mx-2 my-2 border-t border-[color-mix(in_srgb,var(--cv-border-subtle)_60%,transparent)]" aria-hidden /> : null}
          {input.listFooter ? <Button variant="native" size="unstyled" className={AI_CONNECTION_NAV_ROW_CLASS + (page.kind === "apps" ? "" : " ui-hover-surface")} data-testid="settings-ai-row-apps"
            aria-current={page.kind === "apps" ? "page" : undefined} onClick={() => setView({ kind: "apps" })}>
            <span className="flex min-w-0 flex-1 items-center gap-2 font-semibold text-[var(--cv-fg)]"><MonitorCog className="size-[var(--cv-icon)] shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{t("settings.providers.pcApps")}</span></span>
          </Button> : null}
        </nav>
        <div className="min-w-0 flex-1 p-4 sm:p-4 @[720px]:border-s @[720px]:border-[var(--cv-border-subtle)]" data-testid="settings-ai-page">
          {page.kind === "detail" ? selectedEntry ? <AiConnectionDetails key={selectedEntry.connectionId} entry={selectedEntry} display={input.describeConnection(selectedEntry)}
              actions={input.actionsForConnection(selectedEntry)} operations={input.operations} modelsContent={input.modelsContent?.(selectedEntry)}
              limitsContent={input.limitsContent?.(selectedEntry)} cliContent={input.cliContent?.(selectedEntry)}
              advancedContent={input.advancedContent?.(selectedEntry)} repairContent={input.repairContent?.(selectedEntry)}
              connectionProofFetch={input.connectionProofFetch} connectionProofRevision={input.connectionProofRevision?.(selectedEntry)}
              focusHeading={!(page.kind === "detail" && page.quiet)} />
              : <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.loading")}</p>
            : input.listFooter}
        </div>
      </div>}
      </div>
    </section>
  </div>
}
