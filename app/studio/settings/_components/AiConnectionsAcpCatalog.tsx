"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { ExternalLink, RefreshCw, Terminal } from "@/components/ui/icons"
import { z } from "zod"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles"
import { translateCodevalancheSettings as t, translateCodevalancheSettingsMessage as message, formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { CODEVALANCHE_ACP_REGISTRY_URL, parseCodevalancheAcpRegistry, type CodevalancheAcpRegistryEntry } from "@/lib/desktop/codevalancheAcpRegistry"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { buildAiConnectionsAcpCatalogRows } from "./aiConnectionsAcpOffers"
import type { AiConnectionsOffer, AiConnectionsResult, AiConnectionsConnectValues } from "./aiConnectionsUiContracts"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const metadata = z.object({ state: z.enum(["live", "cached", "unavailable"]), fetchedAt: z.number().nonnegative().nullable() })
const runtimeSchema = z.object({ platform: z.string(), arch: z.string(), npx: z.boolean(), uvx: z.boolean() })
type Catalog = z.infer<typeof metadata> & { agents: CodevalancheAcpRegistryEntry[]; runtime: z.infer<typeof runtimeSchema> }

/** The official agent registry is setup metadata; execution choices still come only from /models. */
export function AiConnectionsAcpCatalog(input: {
  search: string; offers: readonly AiConnectionsOffer[]; entries: readonly CodevalancheConfiguredConnection[];
  choose: (offer: AiConnectionsOffer) => void; fetchImpl: typeof fetch;
  connect: (agentId: string, label: string, requestId?: string) => Promise<AiConnectionsResult>;
  connectManual?: (values: Extract<AiConnectionsConnectValues, { method: "acp" }>) => Promise<AiConnectionsResult>;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const read = useCallback(async (refresh: boolean) => {
    const ticket = ++generation.current
    setBusy(true); setFailed(false)
    try {
      const response = await input.fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/providers/acp/registry"), { method: refresh ? "POST" : "GET", cache: "no-store" })
      const payload = await response.json()
      if (!response.ok || payload?.ok !== true) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.acpRegistryRequestFailed, "")
      const observed = metadata.parse(payload.registry), runtime = runtimeSchema.parse(payload.runtime)
      const agents = parseCodevalancheAcpRegistry({ version: "1.0.0", agents: payload.registry.entries }).agents
      if (generation.current === ticket) setCatalog({ ...observed, runtime, agents })
    } catch { if (generation.current === ticket) setFailed(true) }
    finally { if (generation.current === ticket) setBusy(false) }
  }, [input.fetchImpl])
  useEffect(() => { void read(false); return () => { generation.current++ } }, [read])
  const catalogRows = catalog ? buildAiConnectionsAcpCatalogRows({ ...input, agents: catalog.agents, runtime: catalog.runtime }) : []
  const advanced = input.offers.filter(offer => offer.advancedOnly && offer.category === "agents" && (offer.title.toLocaleLowerCase().includes(input.search.toLocaleLowerCase())
    || catalogRows.some(row => row.offer === offer)))
  const rows = catalogRows.filter(row => {
    if (row.offer?.advancedOnly) return false
    // A dedicated connection is already shown above; an alias search can still take the user to that same offer.
    return !row.offer || !input.offers.includes(row.offer) || Boolean(input.search.trim() && !row.offer.title.toLocaleLowerCase().includes(input.search.toLocaleLowerCase()))
  })
  const readyRows = rows.filter(row => Boolean(row.offer))
  const unavailableRows = rows.filter(row => !row.offer)
  return <section className="space-y-3" data-testid="ai-connections-acp-catalog">
    {/* Owner, 30 Oct 2026: the catalog is group 4 of Add, which names it; the refresh stays beside it. */}
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_50%,var(--cv-surface))] px-3 py-2" aria-label={t("settings.aiConnections.acpCatalogTitle")} role="group">
      <div className="min-w-0 space-y-0.5">
        {catalog?.fetchedAt !== null && catalog?.fetchedAt !== undefined ? (
          <p className={AI_CONNECTION_COPY_CLASS}>{t(catalog.state === "cached"
            ? "settings.aiConnections.acpCatalogCached" : "settings.aiConnections.observed", { time: formatCodevalancheSettingsRelativeTime(catalog.fetchedAt) })}</p>
        ) : null}
        {failed || catalog?.state === "unavailable" ? (
          <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t(!catalog?.fetchedAt
            ? "settings.aiConnections.acpCatalogNotLoaded" : "settings.aiConnections.operationFailed")}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {busy ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.working")}</p>
          : <Button variant="outline" className={AI_CONNECTION_CONTROL_CLASS + " px-2.5 sm:min-h-[30px]"} onClick={() => void read(true)}>
              <RefreshCw aria-hidden className="size-3.5" />
              {t("settings.aiConnections.acpCatalogRefresh")}
            </Button>}
        <a href={CODEVALANCHE_ACP_REGISTRY_URL} target="_blank" rel="noreferrer" className={cn(AI_CONNECTION_COPY_CLASS, "inline-flex min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[30px] items-center gap-1 rounded-cv-control border border-[var(--cv-border-subtle)] px-2.5 text-[var(--cv-fg)] ui-hover-surface")}>
          <span>{t("settings.aiConnections.acpRegistry")}</span>
          <ExternalLink aria-hidden className="size-3" />
        </a>
      </div>
    </div>

    {readyRows.length ? (
      <ul className="grid grid-cols-1 gap-2 @[460px]:grid-cols-2">
        {readyRows.map(row => (
          <li key={row.id} className="min-w-0">
            <Button variant="native" size="unstyled" className={AI_CONNECTION_CONTROL_CLASS + " ui-hover-card flex w-full items-center justify-between gap-2 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_50%,var(--cv-surface))] p-3 text-start font-medium whitespace-normal break-words"}
              onClick={() => input.choose(row.offer!)}>
              <span className="font-semibold text-[var(--cv-fg)]">{row.title}</span>
              <span className="shrink-0 rounded-cv-pill bg-[color-mix(in_srgb,var(--cv-fg-muted)_12%,transparent)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--cv-fg-muted)]">{row.version}</span>
            </Button>
          </li>
        ))}
      </ul>
    ) : null}

    {unavailableRows.length ? (
      <ul className={SETTINGS_CARD_CLASS + " divide-y divide-[var(--cv-border-subtle)] rounded-cv-panel"}>
        {unavailableRows.map(row => (
          <li key={row.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-3">
            <div className="min-w-0 flex-1">
              <p className="break-words text-platform-caption font-semibold text-[var(--cv-fg)]">{row.title}</p>
              <p className={AI_CONNECTION_COPY_CLASS}>{row.reason === "package_manager_missing" ? t("settings.aiConnections.acpRuntimeMissing", { runtime:
                catalog?.agents.find(agent => agent.id === row.id)?.distribution.npx ? "Node.js / npm" : "uv" })
                : row.reason === "dedicated_unavailable" ? t("settings.aiConnections.acpDedicatedUnavailable")
                  : row.reason === "publisher_checksum_missing" ? t("settings.aiConnections.acpPublisherChecksumRequired")
                  : t("settings.aiConnections.acpUnavailable", { platform: catalog ? catalog.runtime.platform + " / " + catalog.runtime.arch : "" })}</p>
            </div>
            {row.reason === "package_manager_missing" ? (
              <a className="inline-flex min-h-[30px] items-center gap-1 rounded-cv-control border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2.5 text-platform-caption font-medium text-[var(--cv-fg)] ui-hover-surface" target="_blank" rel="noreferrer"
                href={catalog?.agents.find(agent => agent.id === row.id)?.distribution.npx ? "https://nodejs.org/en/download" : "https://docs.astral.sh/uv/getting-started/installation/"}>
                <span>{t("settings.aiConnections.installation")}</span>
                <ExternalLink aria-hidden className="size-3" />
              </a>
            ) : null}
          </li>
        ))}
      </ul>
    ) : null}

    {advanced.length || input.connectManual ? (
      <div className="space-y-2" data-testid="ai-connections-dedicated-advanced">
        <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--cv-fg-muted)]">{t("settings.aiConnections.advanced")}</p>
        <div className="grid grid-cols-1 gap-2 @[460px]:grid-cols-2">
          {advanced.map(offer => (
            <Button key={offer.id} variant="outline" className={AI_CONNECTION_CONTROL_CLASS + " flex h-auto w-full flex-col items-start gap-1 rounded-cv-panel border-dashed p-3 text-start whitespace-normal break-words"}
              aria-label={t("settings.aiConnections.advanced") + ": " + offer.title} onClick={() => input.choose(offer)}>
              <span className="font-semibold text-[var(--cv-fg)]">{offer.title}</span>
              <span className={"block font-normal " + AI_CONNECTION_COPY_CLASS}>{offer.methodLabel ? message(offer.methodLabel) : t("settings.aiConnections.acpMethod")}</span>
            </Button>
          ))}
          {input.connectManual ? (
            <Button variant="outline" className={AI_CONNECTION_CONTROL_CLASS + " flex h-auto w-full items-center justify-start gap-2 rounded-cv-panel border-dashed p-3 text-start whitespace-normal break-words"} onClick={() => input.choose({
              id: "acp:manual", driverId: "acp", category: "agents", title: t("settings.aiConnections.acpManual"),
              description: { key: "settings.aiConnections.acpManualHint" }, method: "acp", manualAcp: true, supportsAdditional: true, existingConnectionIds: [],
              connect: values => values.method === "acp" ? input.connectManual!(values) : Promise.reject(new Error("connection_method_mismatch")),
            })}>
              <Terminal aria-hidden className="size-4 shrink-0 text-[var(--cv-fg-muted)]" />
              <span>{t("settings.aiConnections.advanced") + ": " + t("settings.aiConnections.acpManual")}</span>
            </Button>
          ) : null}
        </div>
      </div>
    ) : null}
  </section>
}
