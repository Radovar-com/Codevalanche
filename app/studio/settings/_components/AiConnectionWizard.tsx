"use client"

import { useEffect, useRef, useState } from "react"
import { ChevronRight, ArrowRight, ArrowUpRight, Check, CircleCheck as CheckCircle2, ChevronLeft, KeyRound, Search, Server, Sparkles, Terminal } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { translateCodevalancheSettings as t, translateCodevalancheSettingsMessage as message, type CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_GROUP_TITLE_CLASS, SETTINGS_PAGE_CLASS } from "@/lib/ui/settings-layout-styles"
import type { AiConnectionId, AiConnectionsConnectValues, AiConnectionsSectionProps, AiConnectionsOffer } from "./aiConnectionsUiContracts"
import { AiConnectionConnectFields } from "./AiConnectionFields"
import { AiConnectionActions, AiConnectionOperations } from "./AiConnectionDetails"
import { SearchField } from "@/components/ui/search-field"
import { findCodevalanchePastedKeyOffer, recognizeCodevalancheProviderKey, type CodevalancheKeyRecognition } from "./aiProviderKeyRecognition"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS, AI_CONNECTION_FIELD_CLASS, AiConnectionState, aiConnectionConfirmed, aiConnectionTitle } from "./aiConnectionsPresentation"
import { ProviderIcon, ProviderOptionLabel } from "@/app/studio/_components/ProviderIcon"
import { resolveCodevalancheProviderDriverAlias } from "@/lib/ai/providerIdentity"
import { CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "@/lib/desktop/codevalancheAcpAuthPolicy"
import { InlineError } from "@/components/ui/screen-states"

/** A dedicated agent offer (`agent:antigravity`) draws that agent's own mark. */
const offerAgentId = (offer: AiConnectionsOffer) => offer.id.startsWith("agent:") ? offer.id.slice("agent:".length) : null

/**
 * Owner, 30 Oct 2026 (approved mockup, screen 7): every way to add an AI, in
 * four groups -- your own subscription or account, an API key, this PC, and
 * the public ACP catalog of agents -- with one search over all of them. One
 * click on an offer opens its connection step.
 */
type OfferGroup = "accounts" | "api_key" | "local" | "acp"
function offerGroup(offer: AiConnectionsOffer): OfferGroup {
  if (offer.method === "api_key") return "api_key"
  if (offer.method === "local") return "local"
  if (offer.method === "official_login" || offer.methodLabel?.key === "settings.aiConnections.method.official_login") return "accounts"
  return "acp"
}
const OFFER_GROUPS = [
  ["accounts", "settings.aiConnections.group.accounts"],
  ["api_key", "settings.aiConnections.group.apiKeys"],
  ["local", "settings.aiConnections.group.local"],
  ["acp", "settings.aiConnections.group.acp"],
] as const

export function AiConnectionWizard({ inventory, offers, operations, describeConnection, actionsForConnection, catalogContent, modelsContent, onFinish, onExisting, canConnect = true, inDialog = false }: AiConnectionsSectionProps & {
  canConnect?: boolean
  inDialog?: boolean
  onFinish: (id: AiConnectionId | null) => void
  onExisting: (id: AiConnectionId) => void
}) {
  const [step, setStep] = useState<"choose" | "connect" | "verify">("choose")
  const [offerId, setOfferId] = useState<string | null>(null)
  const [catalogOffer, setCatalogOffer] = useState<AiConnectionsOffer | null>(null)
  const [search, setSearch] = useState("")
  const [activeGroupTab, setActiveGroupTab] = useState<"all" | OfferGroup>("all")
  // "Add key…" from an agent's form comes back to the API key group only.
  const [onlyGroup, setOnlyGroup] = useState<OfferGroup | null>(null)
  const [addingAnother, setAddingAnother] = useState(false)
  const [connectionId, setConnectionId] = useState<AiConnectionId | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<CodevalancheSettingsMessage | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const scrollBody = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  const acpAttempt = useRef<{ offerId: string; requestId: string; dedicatedSelection?: string } | null>(null)
  const backChoice = useRef(false)
  const previousStep = useRef<string | null>(null)
  const offerButtons = useRef(new Map<string, HTMLButtonElement>())
  // Only public format recognition enters React state; the credential stays in the uncontrolled password input.
  const pastedKeyField = useRef<HTMLInputElement>(null)
  const [pastedKeyRecognition, setPastedKeyRecognition] = useState<CodevalancheKeyRecognition>({ kind: "empty" })
  const pastedKeyOffer = pastedKeyRecognition.kind === "recognized" ? findCodevalanchePastedKeyOffer(offers, pastedKeyRecognition.secretProviderId) : null
  const ambiguousOffers = pastedKeyRecognition.kind === "ambiguous"
    ? pastedKeyRecognition.secretProviderIds
      .map(id => findCodevalanchePastedKeyOffer(offers, id))
      .filter((item): item is AiConnectionsOffer => item !== null)
    : []
  const offer = offers.find(item => item.id === offerId) ?? (catalogOffer?.id === offerId ? catalogOffer : null)
  const entry = inventory?.entries.find(item => item.connectionId === connectionId) ?? null
  const existing = inventory?.entries.filter(item => offer?.existingConnectionIds.includes(item.connectionId)) ?? []
  useEffect(() => () => { generation.current++ }, [])
  useEffect(() => {
    if (previousStep.current === step) return
    previousStep.current = step
    if (step === "choose" && backChoice.current) {
      backChoice.current = false
      ;(offerButtons.current.get(offerId ?? "") ?? heading.current)?.focus({ preventScroll: true })
    } else {
      if (inDialog && scrollBody.current) scrollBody.current.scrollTop = 0
      heading.current?.focus({ preventScroll: true })
    }
  }, [step, offerId, inDialog])

  async function connect(values: AiConnectionsConnectValues, target: AiConnectionsOffer | null = offer, pasted = false) {
    const targetOffer = target
    if (!canConnect || !targetOffer || busy || values.method !== targetOffer.method || !pasted && existing.length > 0 && !addingAnother) return
    const attempt = ++generation.current
    setBusy(true); setNotice(null)
    try {
      if (values.method === "acp") {
        const dedicatedSelection = targetOffer.id.startsWith("agent:") ? JSON.stringify([values.label, values.dedicated?.credential?.connectionId,
          values.dedicated?.credential?.providerId, values.dedicated?.nativeProviderId]) : undefined
        if (acpAttempt.current?.offerId !== targetOffer.id || acpAttempt.current?.dedicatedSelection !== dedicatedSelection)
          acpAttempt.current = { offerId: targetOffer.id, requestId: crypto.randomUUID(), dedicatedSelection }
      }
      const result = await targetOffer.connect(values.method === "acp" ? { ...values, requestId: acpAttempt.current!.requestId } : values)
      if (generation.current !== attempt) return
      if (result.state === "failed") setNotice(result.message ?? { key: "settings.aiConnections.operationFailed" })
      else if (result.connectionId) {
        setConnectionId(result.connectionId)
        // Owner, 2 Nov 2026 (cloud test 1.1.10): the "saved, not verified" note stayed above
        // "Connected" after Verify. The verify step shows the connection's own live state, so
        // the save's own copy of that state is not repeated beside it.
        if (result.message && result.message.key !== "settings.aiConnections.savedUntested") setNotice(result.message)
        setStep("verify")
      } else if (result.state === "pending") setNotice(result.message ?? { key: "settings.aiConnections.operationPending" })
      else if (result.state !== "cancelled") setNotice({ key: "settings.aiConnections.operationFailed" })
    } catch {
      if (generation.current === attempt) setNotice({ key: "settings.aiConnections.operationFailed" })
    } finally { if (generation.current === attempt) setBusy(false) }
  }

  function connectPastedKey(target: AiConnectionsOffer, secret: string) {
    setPastedKeyRecognition({ kind: "empty" }); setOfferId(target.id); setNotice(null); setStep("connect")
    // An owner that keeps one account shows the saved one instead of saving a second.
    if (target.existingConnectionIds.length > 0 && !target.supportsAdditional) { setAddingAnother(false); return }
    setAddingAnother(true)
    void connect({ method: "api_key", label: "", secret }, target, true)
  }

  function submitPastedKey(overrideTarget?: AiConnectionsOffer | null) {
    const field = pastedKeyField.current
    const secret = field?.value.trim() ?? ""
    const recognition = recognizeCodevalancheProviderKey(secret)
    const target = overrideTarget ?? (recognition.kind === "recognized" ? findCodevalanchePastedKeyOffer(offers, recognition.secretProviderId) : null)
    if (!canConnect || !target || !secret) { field?.focus(); return }
    if (field) field.value = ""
    connectPastedKey(target, secret)
  }

  function finish(id: AiConnectionId | null = connectionId) {
    generation.current++
    onFinish(id)
  }

  // Agents the ACP catalog lists as "advanced" are shown by the catalog itself, in group 4.
  const filteredOffers = offers.filter(item => (!item.advancedOnly || item.method === "api_key")
    && (item.title + " " + message(item.description)).toLocaleLowerCase().includes(search.toLocaleLowerCase()))
  const choose = (item: AiConnectionsOffer) => { setPastedKeyRecognition({ kind: "empty" }); setOfferId(item.id); setOnlyGroup(null); setAddingAnother(false); setNotice(null); setStep("connect") }
  const operationViews = operations.filter(operation => connectionId ? operation.connectionId === connectionId : operation.offerId === offerId)
  const acpCredentials = inventory?.entries.flatMap(connection => {
    const providerId = CODEVALANCHE_ACP_API_KEY_PROVIDERS.find(id => id === connection.driverId)
    const vector = connection.stateVector
    if (connection.kind !== "api_key" || !providerId || connection.configurationRevision === null
      || vector.freshness !== "current" || vector.configuration.freshness !== "current" || vector.configuration.state !== "saved"
      || vector.mutationState !== "idle" || vector.activationId === null || vector.credentialRef === null
      || vector.credential.saved.state !== "saved" || vector.credential.loaded.state !== "loaded" || vector.credential.loaded.freshness !== "current"
      || vector.policy.state !== "allowed" || vector.policy.freshness !== "current") return []
    return [{ connectionId: connection.connectionId, providerId, label: connection.label.trim() || describeConnection(connection).providerName }]
  }) ?? []

  const availableGroups = OFFER_GROUPS.filter(([group]) => {
    if (onlyGroup) return group === onlyGroup
    const hasOffer = offers.some(item => (!item.advancedOnly || item.method === "api_key") && offerGroup(item) === group)
    return hasOffer || (group === "acp" && Boolean(catalogContent))
  })
  const visibleGroups = availableGroups.filter(([group]) => onlyGroup ? group === onlyGroup : activeGroupTab === "all" || activeGroupTab === group)
  const stepIndex = step === "choose" ? 1 : step === "connect" ? 2 : 3
  const confirmed = Boolean(entry && aiConnectionConfirmed(entry))

  return <div className={inDialog ? "@container flex min-h-0 flex-col" : SETTINGS_PAGE_CLASS + " @container"} data-testid="ai-connection-wizard" data-step={step}>
    {/* Top Header with Back button (steps 2 & 3) + 3-step visual progress pill */}
    <div className={"flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-[var(--cv-border-subtle)]/75"
      + (inDialog ? " pb-3 ps-4 pe-12 pt-4 sm:ps-5" : " pb-3.5")}>
      <div className="flex min-w-0 items-start gap-2.5">
        {step !== "choose" && !busy ? (
          <Button variant="ghost" className={AI_CONNECTION_CONTROL_CLASS + " -ms-2 shrink-0 px-2"} onClick={() => {
            setNotice(null)
            if (step === "verify" && connectionId) onExisting(connectionId)
            else if (step === "verify") setStep("connect")
            else { backChoice.current = true; setStep("choose") }
          }}><ChevronLeft className="size-[var(--cv-icon)] rtl:rotate-180" aria-hidden />{t("settings.aiConnections.back")}</Button>
        ) : (
          <span aria-hidden className="mt-0.5 hidden size-8 shrink-0 place-items-center rounded-cv-panel border border-[color-mix(in_srgb,var(--cv-fg)_16%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-fg)_8%,var(--cv-surface-raised))] text-[var(--cv-fg)] sm:grid">
            <Sparkles className="size-3.5" />
          </span>
        )}
        <div className="min-w-0 space-y-0.5">
          <h2 ref={heading} tabIndex={-1} className={SETTINGS_GROUP_TITLE_CLASS + " break-words tracking-[-0.015em]" + (inDialog ? " outline-none" : "")}>
            {t(step === "choose" ? "settings.aiConnections.add" : step === "connect" ? "settings.aiConnections.connect" : "settings.aiConnections.verify")}
          </h2>
          <p className={AI_CONNECTION_COPY_CLASS}>
            {t(step === "choose" ? "settings.aiConnections.chooseDescription" : step === "connect" ? "settings.aiConnections.connectDescription" : "settings.aiConnections.verifyDescription")}
          </p>
        </div>
      </div>
      <div aria-hidden className="hidden items-center gap-1.5 rounded-cv-pill border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_80%,transparent)] px-2.5 py-1 text-[11px] text-[var(--cv-fg-muted)] @[500px]:inline-flex">
        <span className={stepIndex === 1 ? "font-semibold text-[var(--cv-fg)]" : "inline-flex items-center gap-0.5 font-medium text-[var(--cv-success)]"}>
          {stepIndex > 1 ? <Check className="size-3" /> : "1."} {t("settings.aiConnections.choose")}
        </span>
        <ChevronRight size="sm" className="opacity-40 rtl:-scale-x-100" />
        <span className={stepIndex === 2 ? "font-semibold text-[var(--cv-fg)]" : stepIndex > 2 ? "inline-flex items-center gap-0.5 font-medium text-[var(--cv-success)]" : undefined}>
          {stepIndex > 2 ? <Check className="size-3" /> : "2."} {t("settings.aiConnections.connect")}
        </span>
        <ChevronRight size="sm" className="opacity-40 rtl:-scale-x-100" />
        <span className={stepIndex === 3 ? "font-semibold text-[var(--cv-fg)]" : undefined}>
          3. {t("settings.aiConnections.verify")}
        </span>
      </div>
    </div>

    <div ref={scrollBody} data-testid={inDialog ? "ai-connection-scroll" : undefined}
      className={"space-y-5" + (inDialog ? " min-h-0 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5 [scrollbar-gutter:stable]" : "")}>
    {notice ? <InlineError>{message(notice)}</InlineError> : null}
    <AiConnectionOperations operations={operationViews} />

    {step === "choose" ? <>
      {/* Smart Paste-Key Card (uncontrolled secret input — never written to React state or HTML) */}
      {offers.some(item => item.method === "api_key" && !item.advancedOnly) ? (
        <form
          className={[
            "overflow-hidden rounded-cv-panel border bg-[color-mix(in_srgb,var(--cv-surface-raised)_65%,var(--cv-surface))] transition-colors",
            pastedKeyOffer
              ? "border-[color-mix(in_srgb,var(--cv-success)_50%,var(--cv-border-subtle))]"
              : pastedKeyRecognition.kind === "ambiguous"
                ? "border-[color-mix(in_srgb,var(--cv-warning)_50%,var(--cv-border-subtle))]"
                : "border-[var(--cv-border-subtle)]",
          ].join(" ")}
          data-testid="ai-connection-paste-key"
          onSubmit={event => { event.preventDefault(); submitPastedKey() }}
        >
          <div className="space-y-2 p-3">
            <label htmlFor="ai-connection-paste-key" className="flex items-center gap-2 text-platform-caption font-medium text-[var(--cv-fg-secondary)]">
              <KeyRound aria-hidden className={pastedKeyOffer ? "size-3.5 shrink-0 text-[var(--cv-success)]" : "size-3.5 shrink-0 text-[var(--cv-fg-muted)]"} />
              <span>{t("settings.providers.pasteAnyKey")}</span>
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                ref={pastedKeyField}
                id="ai-connection-paste-key"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                dir="ltr"
                placeholder="sk-ant-…, sk-proj-…, AIza…"
                aria-describedby="ai-connection-key-recognition"
                onChange={event => setPastedKeyRecognition(recognizeCodevalancheProviderKey(event.currentTarget.value))}
                className={AI_CONNECTION_FIELD_CLASS + " min-w-0 flex-1 font-mono"}
              />
              {pastedKeyOffer && canConnect ? (
                <Button type="submit" className={AI_CONNECTION_CONTROL_CLASS + " shrink-0"}>
                  {t("settings.aiConnections.save")}
                </Button>
              ) : null}
            </div>
          </div>
          <div
            id="ai-connection-key-recognition"
            role="status"
            aria-live="polite"
            className={pastedKeyRecognition.kind === "empty" ? "sr-only"
              : pastedKeyOffer
                ? "flex flex-wrap items-center justify-between gap-2 border-t border-[color-mix(in_srgb,var(--cv-success)_22%,var(--cv-border-subtle))] bg-[var(--cv-success-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-fg)]"
                : pastedKeyRecognition.kind === "ambiguous"
                  ? "flex flex-wrap items-center justify-between gap-2 border-t border-[color-mix(in_srgb,var(--cv-warning)_25%,var(--cv-border-subtle))] bg-[var(--cv-warning-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-fg)]"
                  : "border-t border-[var(--cv-border-subtle)]/75 px-3 py-2 " + AI_CONNECTION_COPY_CLASS}
          >
            {pastedKeyRecognition.kind === "empty" ? ""
              : pastedKeyOffer ? (
                <span className="inline-flex items-center gap-2 font-medium">
                  <span aria-hidden className="size-1.5 rounded-cv-pill bg-[var(--cv-success)]" />
                  <ProviderIcon provider={resolveCodevalancheProviderDriverAlias(pastedKeyOffer.driverId)} className="size-4 shrink-0" />
                  <span>{t("settings.providers.pasteKeyDetected", { provider: pastedKeyOffer.title })}</span>
                </span>
              ) : pastedKeyRecognition.kind === "ambiguous" ? (
                <>
                  <span>{t("settings.providers.pasteKeyAmbiguous")}</span>
                  {canConnect && ambiguousOffers.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {ambiguousOffers.map(candidate => (
                        <Button
                          key={candidate.id}
                          type="button"
                          variant="outline"
                          className={AI_CONNECTION_CONTROL_CLASS + " px-2.5"}
                          onClick={() => submitPastedKey(candidate)}
                        >
                          <ProviderIcon provider={resolveCodevalancheProviderDriverAlias(candidate.driverId)} className="size-3.5 shrink-0" />
                          <span>{candidate.title}</span>
                        </Button>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : t("settings.providers.pasteKeyUnknown")}
          </div>
        </form>
      ) : null}

      {/* Search + Category Filter Pills */}
      <div className="space-y-2.5">
        <SearchField aria-label={t("settings.aiConnections.search")} placeholder={t("settings.aiConnections.searchProviders")} value={search} onValueChange={setSearch} inputClassName={AI_CONNECTION_FIELD_CLASS} />
        {!onlyGroup && availableGroups.length > 1 ? (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("settings.aiConnections.filters")}>
            <Button
              type="button"
              variant={activeGroupTab === "all" ? "secondary" : "ghost"}
              className={AI_CONNECTION_CONTROL_CLASS + " px-2.5 sm:min-h-[30px]"}
              aria-pressed={activeGroupTab === "all"}
              onClick={() => setActiveGroupTab("all")}
            >
              {t("settings.aiConnections.filter.all")}
            </Button>
            {availableGroups.map(([group, label]) => (
              <Button
                key={group}
                type="button"
                variant={activeGroupTab === group ? "secondary" : "ghost"}
                className={AI_CONNECTION_CONTROL_CLASS + " px-2.5 sm:min-h-[30px]"}
                aria-pressed={activeGroupTab === group}
                onClick={() => setActiveGroupTab(group)}
              >
                {t(label)}
              </Button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Grouped 2-Column Modern Provider Card Grid */}
      {visibleGroups.map(([group, label]) => {
        const items = filteredOffers.filter(item => offerGroup(item) === group && !item.advancedOnly)
        // A hosted service you point at yourself stays a step further down, as "Advanced", under the API keys.
        const advancedItems = filteredOffers.filter(item => offerGroup(item) === group && item.advancedOnly)
        const catalog = group === "acp" && catalogContent ? catalogContent({ search, choose: selected => { setCatalogOffer(selected); choose(selected) } }) : null
        if (!items.length && !advancedItems.length && !catalog) return null
        return <section key={group} className="space-y-2.5" data-testid={"ai-connection-offer-group-" + group}>
          <div className="space-y-0.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--cv-fg-muted)]">{t(label)}</h3>
            {group === "acp" ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.acpCatalogExplainer")}</p> : null}
          </div>
          {items.length ? (
            <div className="grid grid-cols-1 gap-2.5 @[460px]:grid-cols-2">
              {items.map(item => {
                const isConnected = item.existingConnectionIds.length > 0
                const methodText = item.methodLabel ? message(item.methodLabel)
                  : t(item.method === "acp" ? "settings.aiConnections.acpMethod" : item.method === "api_key" ? "settings.aiConnections.method.api_key" : item.method === "local" ? "settings.aiConnections.method.local" : "settings.aiConnections.method.official_login")
                return (
                  <Button
                    key={item.id}
                    ref={node => { if (node) offerButtons.current.set(item.id, node); else offerButtons.current.delete(item.id) }}
                    variant="native"
                    size="unstyled"
                    aria-label={item.title}
                    className={[
                      AI_CONNECTION_CONTROL_CLASS,
                      "ui-hover-card group/card flex w-full flex-col items-stretch gap-1.5 rounded-cv-panel border p-3 text-start font-medium",
                      isConnected
                        ? "border-[color-mix(in_srgb,var(--cv-success)_30%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-surface-raised)_55%,var(--cv-surface))]"
                        : "border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_50%,var(--cv-surface))]",
                    ].join(" ")}
                    onClick={() => choose(item)}
                  >
                    <span className="flex w-full items-center justify-between gap-2">
                      <ProviderOptionLabel
                        provider={resolveCodevalancheProviderDriverAlias(item.driverId)}
                        agentId={offerAgentId(item)}
                        label={<span className="block whitespace-normal break-words">{item.title}</span>}
                        className="font-semibold text-[var(--cv-fg)]"
                      />
                      <span className="flex shrink-0 items-center gap-1">
                        {isConnected ? (
                          <span className="inline-flex max-w-[130px] items-center gap-1 rounded-cv-pill bg-[var(--cv-success-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--cv-success)]">
                            <span aria-hidden className="size-1.5 shrink-0 rounded-cv-pill bg-current" />
                            <span className="truncate">{t("settings.aiConnections.simpleState.connected")}</span>
                          </span>
                        ) : (
                          <span className="rounded-cv-pill bg-[color-mix(in_srgb,var(--cv-fg-muted)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--cv-fg-muted)]">
                            {methodText}
                          </span>
                        )}
                        <ArrowUpRight aria-hidden className="size-3.5 shrink-0 text-[var(--cv-fg-muted)] opacity-0 transition-opacity group-hover/card:opacity-100 group-focus-visible/card:opacity-100" />
                      </span>
                    </span>
                    {item.description.key !== "settings.aiConnections.connectDescription" ? (
                      <span className={"block " + AI_CONNECTION_COPY_CLASS}>{message(item.description)}</span>
                    ) : null}
                  </Button>
                )
              })}
            </div>
          ) : null}
          {advancedItems.length ? (
            <div className="grid grid-cols-1 gap-2 @[460px]:grid-cols-2">
              {advancedItems.map(item => (
                <Button
                  key={item.id}
                  variant="outline"
                  className={AI_CONNECTION_CONTROL_CLASS + " flex h-auto w-full flex-col items-start gap-1 rounded-cv-panel border-dashed p-3 text-start whitespace-normal break-words"}
                  aria-label={t("settings.aiConnections.advanced") + ": " + item.title}
                  onClick={() => choose(item)}
                >
                  <span className="flex w-full items-center justify-between gap-2 font-semibold text-[var(--cv-fg)]">
                    <span className="inline-flex items-center gap-2">
                      {item.manualAcp ? <Terminal aria-hidden className="size-4 text-[var(--cv-fg-muted)]" /> : <Server aria-hidden className="size-4 text-[var(--cv-fg-muted)]" />}
                      <span>{item.title}</span>
                    </span>
                    <span className="rounded-cv-pill bg-[color-mix(in_srgb,var(--cv-fg-muted)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--cv-fg-muted)]">
                      {t("settings.aiConnections.advanced")}
                    </span>
                  </span>
                  <span className={"block font-normal " + AI_CONNECTION_COPY_CLASS}>{message(item.description)}</span>
                </Button>
              ))}
            </div>
          ) : null}
          {catalog}
        </section>
      })}

      {!filteredOffers.length && !catalogContent ? (
        <div className="flex flex-col items-center gap-2 rounded-cv-panel border border-dashed border-[var(--cv-border-subtle)] px-4 py-8 text-center">
          <Search aria-hidden className="size-5 text-[var(--cv-fg-muted)]" />
          <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.noResults")}</p>
          {search.trim() ? (
            <Button type="button" variant="outline" className={AI_CONNECTION_CONTROL_CLASS} onClick={() => setSearch("")}>
              {t("settings.aiConnections.clearSearch")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </> : step === "connect" && offer ? <>
      {/* Provider Identity Hero Card */}
      <div className="flex items-center justify-between gap-3 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_65%,var(--cv-surface))] px-3.5 py-3">
        <ProviderOptionLabel
          provider={resolveCodevalancheProviderDriverAlias(offer.driverId)}
          agentId={offerAgentId(offer)}
          label={<span className="block whitespace-normal break-words">{offer.title}</span>}
          className="text-platform-body-lg cv-ai-type-caption font-semibold text-[var(--cv-fg)]"
        />
        {existing.length > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-cv-pill bg-[var(--cv-success-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--cv-success)]">
            <span aria-hidden className="size-1.5 rounded-cv-pill bg-current" />
            {t("settings.aiConnections.simpleState.connected")}
          </span>
        ) : null}
      </div>

      {busy ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.working")}</p>
        : existing.length && !addingAnother ? (
          <div className="space-y-3 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_45%,transparent)] p-4">
            <div className="flex flex-wrap gap-2">
              {existing.map(item => (
                <Button key={item.connectionId} variant="outline" className={AI_CONNECTION_CONTROL_CLASS} onClick={() => onExisting(item.connectionId)}>
                  {t("settings.aiConnections.useExisting") + ": " + aiConnectionTitle(item, describeConnection(item))}
                </Button>
              ))}
              {offer.supportsAdditional ? (
                <Button className={AI_CONNECTION_CONTROL_CLASS} onClick={() => setAddingAnother(true)}>
                  {t("settings.aiConnections.addAnother")}
                </Button>
              ) : null}
            </div>
            {!offer.supportsAdditional ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.accountsLimit")}</p> : null}
          </div>
        ) : !canConnect ? (
          <div className="rounded-cv-panel border border-dashed border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_45%,transparent)] p-4">
            <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.loading")}</p>
          </div>
        ) : (
          <AiConnectionConnectFields
            key={offer.id}
            offer={offer}
            onSubmit={values => void connect(values)}
            acpCredentials={acpCredentials}
            onAddApiKey={offers.some(item => item.method === "api_key") ? () => {
              generation.current++; setOfferId(null); setCatalogOffer(null); setSearch(""); setOnlyGroup("api_key"); setActiveGroupTab("all"); setAddingAnother(false); setNotice(null); setStep("choose")
            } : undefined}
          />
        )}
    </> : step === "verify" ? <>
      <div className={[
        "space-y-4 rounded-cv-panel border p-4 transition-colors",
        confirmed
          ? "border-[color-mix(in_srgb,var(--cv-success)_32%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-success)_5%,var(--cv-surface))]"
          : "border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_50%,var(--cv-surface))]",
      ].join(" ")}>
        {entry ? <>
          <div className="flex items-center justify-between gap-2">
            <ProviderOptionLabel
              provider={resolveCodevalancheProviderDriverAlias(entry.driverId)}
              agentId={entry.externalAgent?.agentId}
              label={<span className="block whitespace-normal break-words">{aiConnectionTitle(entry, describeConnection(entry))}</span>}
              className="text-platform-body-lg cv-ai-type-caption font-semibold text-[var(--cv-fg)]"
            />
            {confirmed ? <CheckCircle2 aria-hidden className="size-5 shrink-0 text-[var(--cv-success)]" /> : null}
          </div>
          <AiConnectionState entry={entry} />
          <AiConnectionActions key={entry.connectionId} entry={entry} actions={actionsForConnection(entry).filter(action => action.purpose === "verify")} onFocusFallback={() => heading.current} />
          {entry.driverId === "openai-compatible-cloud" ? modelsContent?.(entry) : null}
        </> : <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.loading")}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={confirmed ? "default" : "outline"} className={AI_CONNECTION_CONTROL_CLASS} onClick={() => finish()}>
          {t(confirmed ? "settings.aiConnections.continue" : "settings.aiConnections.verifyLater")}
          {confirmed ? <ArrowRight aria-hidden className="size-3.5 rtl:rotate-180" /> : null}
        </Button>
      </div>
    </> : null}
    </div>
  </div>
}
