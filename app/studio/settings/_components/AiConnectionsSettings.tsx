"use client"

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { AiConnectionsSection } from "./AiConnectionsSection"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { AiConnectionsAcpCatalog } from "./AiConnectionsAcpCatalog"
import type { CodevalancheAcpSetupRequest } from "@/lib/desktop/codevalancheDesktopAcpSetup"
import type { CodevalancheAcpManagementRequest } from "@/lib/desktop/codevalancheDesktopAcpManagement"
import { CODEVALANCHE_ANTIGRAVITY_SIGN_IN } from "@/lib/desktop/codevalancheAcpAuthPolicy"
import type { AiConnectionsConnectValues } from "./aiConnectionsUiContracts"
import { buildAiConnectionsAcpActions } from "./aiConnectionsAcpActions"
import { startAiConnectionsAcpAuthentication } from "./aiConnectionsAcpAuthentication"
import { completeAiConnectionsAcpManagement, completeAiConnectionsAcpSetup, aiConnectionsAcpSetupInit } from "./aiConnectionsAcpSetupFlow"
import { buildAiConnectionsDedicatedAcpOffers, AiConnectionsDedicatedAcpOffersSchema, aiConnectionsDedicatedOfferId, type AiConnectionsDedicatedAgentId } from "./aiConnectionsAcpOffers"
import { codevalancheDedicatedAcpAgentLabel, codevalancheExternalAgentRoute } from "@/lib/desktop/codevalancheDedicatedAcpAgent"
import { resolveCodevalancheDesktopExternalHost, openCodevalancheDesktopExternalWithBrowserFallback } from "@/lib/desktop/codevalancheDesktopHostContract"
import { useCodevalancheSettingsProviderCatalogSnapshot } from "./SettingsProviderCatalogState"
import { createAiConnectionApiActions } from "./aiConnectionApiActions"
import { createAiConnectionsManagedBrowserActions } from "./aiConnectionsManagedBrowserActions"
import { createAiConnectionsLocalAction } from "./aiConnectionsLocalAction"
import { createAiConnectionsAuthenticationAction } from "./aiConnectionsAuthenticationAction"
import { getAiConnectionsClientOwner, activateAiConnectionsClientProfile, refreshAiConnectionsClientInventory, refreshAiConnectionsClientModels } from "./aiConnectionsClientOwner"
import { createAiConnectionsPendingIntentJournal } from "./aiConnectionsPendingIntentJournal"
import { readCodevalancheDesktopModelsAuthorityProfileScope } from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
import { buildAiConnectionsOffers, canReconnectAiConnection } from "./aiConnectionsOffers"
import { buildAiConnectionsConfiguredActions } from "./aiConnectionsConfiguredActions"
import { apiKeyChatUnavailable, withAiConnectionsApiKeyRoute } from "./aiConnectionsApiKeyRoute"
import { aiConnectionsAutoVerifyKey, aiConnectionsInventoryRetryDelayMs, aiConnectionsInventoryUnreadable, listAiConnectionsAutoObserveTargets, listAiConnectionsAutoVerifyTargets } from "./aiConnectionsAutoVerify"
import { useAiConnectionsFocus } from "./useAiConnectionsFocus"
import { AiConnectionsRuntimeSetup } from "./AiConnectionsRuntimeSetup"
import { aiConnectionCliId } from "./aiConnectionsCliIdentity"
import { ApiKeysStatusNotice } from "./ApiKeysSection"
import { listCodevalancheDesktopConnectionsFromGlobal, isCodevalancheDesktopConnectionsAvailableFromGlobal } from "@/lib/desktop/codevalancheDesktopSecretsClient"
import { requestCodevalancheDesktopClaudeAuthAction, refreshCodevalancheDesktopClaudeAuthStatus } from "./codevalancheDesktopClaudeAuthRefresh"
import { subscribeCodevalancheDesktopProviderRuntimeChanged } from "./codevalancheDesktopProviderRuntimeEvents"
import { UnsupportedSavedProviders } from "./UnsupportedSavedProviders"
import { AiConnectionModelsOptions, AiConnectionCustomModels, type AiConnectionModelsOptionsProps } from "./AiConnectionModelsOptions"
import { AiConnectionLimitsCard } from "./AiConnectionLimitsCard"
import { AiConnectionCliLine } from "./AiConnectionCliLine"
import { CodexWindowsSandboxRow, getCodexWindowsSandboxOwner } from "./CodexWindowsSandboxRow"
import { CodexOwnHistorySignInRow } from "./CodexOwnHistorySignInRow"
import { openCodevalancheProviderOfficialAction } from "./codevalancheProviderOfficialActions"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"
import { listCodevalancheDesktopLocalConnectionRows, listCodevalancheDesktopUnsupportedSavedProviderRows } from "../../_components/codevalancheDesktopSettingsPanelModel"
import { getCodevalancheDesktopAiProviderDefinition } from "@/lib/desktop/codevalancheDesktopProviderCatalog"
import { fetchCodevalancheDesktopCliQualification, type CodevalancheDesktopCliQualificationReport } from "@/lib/desktop/codevalancheDesktopCliQualification"
import { fetchCodevalancheDesktopModels } from "@/lib/desktop/codevalancheDesktopModelPickerClient"
import { fetchCodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import type { CodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventory"
import { mergeAiConnectionsRuntimeClis } from "./aiConnectionsRuntimeEnrichment"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { createCodevalancheSettingsMessage as message, translateCodevalancheSettings as t, type CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_PAGE_CLASS } from "@/lib/ui/settings-layout-styles"
import { AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { aiConnectionModelsLocked } from "./aiConnectionPageModel"
import { signOutClaudeConnection } from "./aiConnectionsClaudeSignOut"
import type { AiConnectionsDisplay } from "./aiConnectionsUiContracts"
import type { AiConnectionsSettingsProps } from "./aiConnectionsSettingsTypes"
import { InlineError } from "@/components/ui/screen-states"
import { Banner } from "@/components/ui/banner"
import { codevalancheRouteFetch, requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/** One configured-inventory subscriber; all writes remain with their original native/Settings owners. */
export function AiConnectionsSettings(input: AiConnectionsSettingsProps) {
  const snapshot = useCodevalancheSettingsProviderCatalogSnapshot()
  const active = useCodevalancheDesktopSettingsSectionActive()
  const [mounted, setMounted] = useState(false)
  const [encryptionUnavailable, setEncryptionUnavailable] = useState(false)
  const profileScope = input.connectionsProfileKey ?? null
  const [restoredScope, setRestoredScope] = useState<string | null>(null)
  const journal = useMemo(() => mounted ? createAiConnectionsPendingIntentJournal(profileScope) : null, [mounted, profileScope])
  const [qualification, setQualification] = useState<CodevalancheDesktopCliQualificationReport | null>(null)
  const [runtimeInventory, setRuntimeInventory] = useState<CodevalancheDesktopRuntimeInventory | null | undefined>(undefined)
  const [dedicatedAgents, setDedicatedAgents] = useState<unknown>([])
  const runtimeRead = useRef(0)
  // Whether the page's first reading of the PC's AI programs finished (1.1.69.7 live: until then, and while the
  // page checks each official sign-in once, an account's status is "Checking", not "Not observed").
  const [runtimeReadDone, setRuntimeReadDone] = useState(false)
  const [observedSignIns, setObservedSignIns] = useState<ReadonlySet<string>>(() => new Set())
  // Settings already read the runtime inventory for this mount: reuse it instead of a second mount request
  // (the prop keeps replacing older diagnostics); only an explicit refresh asks the inventory route again.
  const settingsInventory = useRef(input.runtimeInventory)
  settingsInventory.current = input.runtimeInventory
  const readRuntime = useCallback(async (refresh: boolean) => {
    const ticket = ++runtimeRead.current
    const supplied = !refresh && settingsInventory.current ? settingsInventory.current : null
    // Each independent observation publishes when it arrives. A slow CLI or catalog must not hold back another row.
    await Promise.allSettled([fetchCodevalancheDesktopCliQualification(codevalancheRouteFetch, { refresh }).then(qualified => {
      if (ticket === runtimeRead.current && qualified.ok) setQualification(qualified.report)
    }),
      supplied ? Promise.resolve() : fetchCodevalancheDesktopRuntimeInventory({ refresh }).then(runtime => {
        // A read that failed is not news: what the last one saw stays (another profile starts empty).
        if (ticket === runtimeRead.current && runtime.ok) setRuntimeInventory(runtime.inventory)
      }),
      requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/providers/acp/connections"), { cache: "no-store" }).then(async response => {
        if (!response.ok) return
        const payload = await response.json(), parsed = AiConnectionsDedicatedAcpOffersSchema.safeParse(payload?.agents)
        if (ticket === runtimeRead.current && payload?.ok === true && parsed.success) setDedicatedAgents(parsed.data)
      })])
    if (ticket === runtimeRead.current) setRuntimeReadDone(true)
  }, [])
  const owner = getAiConnectionsClientOwner(profileScope)
  const { scopedFetch, scopedAcpRegistryFetch } = useMemo(() => {
    const withCurrentProfile = (transport: typeof fetch): typeof fetch => (url, init) => {
      if (!profileScope || readCodevalancheDesktopModelsAuthorityProfileScope() !== profileScope) return Promise.reject(new Error("connection_profile_changed"))
      return transport(url, init)
    }
    return {
      scopedFetch: withCurrentProfile(codevalancheRouteFetch),
      scopedAcpRegistryFetch: withCurrentProfile(codevalancheRouteFetch),
    }
  }, [profileScope])
  const operations = useSyncExternalStore(owner.subscribe, owner.read, owner.read)
  const api = useMemo(() => createAiConnectionApiActions({ owner, fetchImpl: scopedFetch }), [owner, mounted, scopedFetch])
  const managed = useMemo(() => createAiConnectionsManagedBrowserActions({ owner, journal, fetchImpl: scopedFetch, refresh: () => refreshAiConnectionsClientInventory(profileScope),
    onCodexReconnect: () => routeInputs.current.enable("codex", profileScope),
    onAuthenticationObserved: () => refreshAiConnectionsClientModels(profileScope),
    onRepair: repair => { openCodevalancheProviderOfficialAction(repair === "zcode_setup" ? "zai" : "google", repair === "zcode_setup" ? "sign_in_help" : "subscribe") },
  }), [owner, journal, scopedFetch, profileScope])
  const auth = useMemo(() => createAiConnectionsAuthenticationAction(owner, scopedFetch), [owner, scopedFetch])
  const local = useMemo(() => createAiConnectionsLocalAction({ owner, save: input.onProviderSave, fetchImpl: scopedFetch }), [owner, input.onProviderSave, scopedFetch])
  useEffect(() => { setMounted(true) }, [])
  useEffect(() => {
    if (!mounted || !isCodevalancheDesktopConnectionsAvailableFromGlobal()) return
    let current = true
    void listCodevalancheDesktopConnectionsFromGlobal().then(result => {
      if (current) setEncryptionUnavailable(!result.ok && result.error === "encryption_unavailable")
    })
    return () => { current = false }
  }, [mounted, profileScope, operations])
  useEffect(() => {
    if (!mounted) return
    activateAiConnectionsClientProfile(profileScope)
    let current = true
    setRestoredScope(null)
    if (profileScope && journal && owner.isAvailable()) void managed.restorePendingIntents().then(() => {
      if (current) setRestoredScope(profileScope)
    }).catch(() => undefined)
    if (profileScope) void refreshAiConnectionsClientInventory(profileScope)
    return () => { current = false }
  }, [mounted, profileScope, journal, managed, owner])
  useEffect(() => {
    if (!active) return
    setQualification(null); setRuntimeInventory(null); setDedicatedAgents([]); setRuntimeReadDone(false)
    void readRuntime(false)
    return () => { runtimeRead.current++ }
  }, [active, readRuntime, profileScope])
  useEffect(() => subscribeCodevalancheDesktopProviderRuntimeChanged(() => {
    if (active) void readRuntime(true)
  }), [active, readRuntime])
  const currentSnapshot = profileScope && readCodevalancheDesktopModelsAuthorityProfileScope() === profileScope ? snapshot : null
  // Owner, 30 Oct 2026: AIs vanished from the list and came back. A read that
  // answers without the connections (a failed publication, a cleared snapshot)
  // is not news that they are gone, so the last list this same profile saw
  // stays on screen until a read that carries the connections replaces it.
  const liveInventory = currentSnapshot?.presentation?.configuredConnectionInventory ?? null
  const lastInventory = useRef<{ scope: string; inventory: NonNullable<typeof liveInventory> } | null>(null)
  if (liveInventory && profileScope) lastInventory.current = { scope: profileScope, inventory: liveInventory }
  const inventory = liveInventory ?? (profileScope && lastInventory.current?.scope === profileScope
    && readCodevalancheDesktopModelsAuthorityProfileScope() === profileScope ? lastInventory.current.inventory : null)
  const entries = inventory?.entries ?? []
  const [inventoryRetry, setInventoryRetry] = useState(0)
  useEffect(() => {
    // Nothing arrived yet, or the last read failed: ask again a few times while the page is open.
    // 1.1.70 Astra #14: never stops for good; after the quick tries it asks more slowly.
    if (!mounted || !active || !profileScope || liveInventory) return
    const timer = setTimeout(() => {
      void refreshAiConnectionsClientInventory(profileScope).finally(() => setInventoryRetry(value => value + 1))
    }, aiConnectionsInventoryRetryDelayMs(inventoryRetry))
    return () => clearTimeout(timer)
  }, [mounted, active, profileScope, liveInventory, inventoryRetry])
  const initialConnectionId = useAiConnectionsFocus(entries)
  const clis = mergeAiConnectionsRuntimeClis(qualification?.clis, runtimeInventory ?? input.runtimeInventory)
  async function enableLegacyRoute(driver: string, reconnectScope?: string | null) {
    const row = input.model?.providerRows.find(row => row.providerId === driver)
    if (!row) throw new CodevalancheSettingsError("connection_settings_unavailable")
    if (reconnectScope !== undefined) {
      if (!reconnectScope || reconnectScope !== profileScope || readCodevalancheDesktopModelsAuthorityProfileScope() !== reconnectScope)
        throw new CodevalancheSettingsError("connection_profile_changed")
      if (row.activation !== "disabled") return
      if (!input.model?.canSave || input.isLoading || row.isReadOnly) throw new CodevalancheSettingsError("connection_settings_unavailable")
    }
    if (!row.enabled) await input.onProviderSave({ providerId: row.providerId, enabled: true, baseUrlOverride: row.endpointValue,
      secretName: row.secretRefName, pinnedModelId: row.pinnedModelId,
      ...(reconnectScope === undefined ? { hiddenModelIds: row.modelVisibilityOptions.filter(model => !model.visible).map(model => model.id) } : {}) })
  }
  const canAct = mounted && owner.isAvailable() && !!profileScope && readCodevalancheDesktopModelsAuthorityProfileScope() === profileScope
  // The page checks, on its own, keys that were already saved when it opened (a restart, an earlier "Verify later"),
  // once each, with the same model-list read Verify makes. A key saved in this visit is left to the wizard's own
  // Verify step: saving never verifies silently.
  const keysAtOpen = useRef<Set<string> | null>(null)
  const autoVerified = useRef(new Set<string>())
  useEffect(() => {
    if (!inventory) return
    if (!keysAtOpen.current) keysAtOpen.current = new Set(inventory.entries.map(aiConnectionsAutoVerifyKey))
    if (!active || !canAct || !api.available || journal && restoredScope !== profileScope) return
    const targets = listAiConnectionsAutoVerifyTargets(inventory.entries, autoVerified.current).filter(entry => keysAtOpen.current!.has(aiConnectionsAutoVerifyKey(entry)))
    for (const entry of targets) autoVerified.current.add(aiConnectionsAutoVerifyKey(entry))
    // 1.1.70 Astra #13: each saved key is checked at the same time, not one after another.
    if (targets.length) void Promise.all(targets.map(entry => api.verify(entry).catch(() => undefined)))
  }, [active, canAct, api, inventory, journal, restoredScope, profileScope])
  // The same for the official CLIs: once per account, the CLI's own sign-in status decides "Connected".
  const autoObserved = useRef(new Set<string>())
  useEffect(() => {
    if (!inventory || !active || !canAct || journal && restoredScope !== profileScope) return
    const targets = listAiConnectionsAutoObserveTargets(inventory.entries, autoObserved.current, connection => canReconnectAiConnection(connection, clis))
    for (const entry of targets) autoObserved.current.add(aiConnectionsAutoVerifyKey(entry))
    if (targets.length) void (async () => {
      await Promise.all(targets.map(entry => auth(entry).catch(() => undefined)))
      await refreshAiConnectionsClientInventory(profileScope).catch(() => undefined)
      // Their reading is over (its answer is on screen now): an account still unknown says "Not observed".
      setObservedSignIns(current => new Set([...current, ...targets.map(aiConnectionsAutoVerifyKey)]))
    })()
  }, [active, canAct, auth, clis, inventory, profileScope, journal, restoredScope])
  // An official sign-in the page has not read yet: "Checking" while the PC's programs are read or its own check runs.
  const signInChecking = (entry: CodevalancheConfiguredConnection) => active && listAiConnectionsAutoObserveTargets([entry], observedSignIns,
    // Never for ever: only while the first read runs, or for a check this page will make (the same gate as above).
    connection => !runtimeReadDone || canAct && !(journal && restoredScope !== profileScope) && canReconnectAiConnection(connection, clis)).length > 0
  const routeInputs = useRef({ rows: () => input.model?.providerRows, entries: () => entries, save: input.onProviderSave, enable: enableLegacyRoute })
  routeInputs.current = { rows: () => input.model?.providerRows, entries: () => entries, save: input.onProviderSave, enable: enableLegacyRoute }
  const apiKeyRoute = useMemo(() => withAiConnectionsApiKeyRoute({ rows: () => routeInputs.current.rows(), entries: () => routeInputs.current.entries(),
    save: change => routeInputs.current.save(change) }), [])
  // A key its provider accepted switches the provider's route on, so its models reach the composer.
  useEffect(() => {
    if (active && canAct && !input.isLoading && input.model?.canSave) void apiKeyRoute.reconcile()
  }, [active, canAct, input.isLoading, input.model, entries, apiKeyRoute])
  const apiActions = { ...api,
    remove: async (entry: CodevalancheConfiguredConnection) => apiKeyRoute.afterRemove(entry, await api.remove(entry)) }
  const connectAcpRequest = (offerId: string, request: CodevalancheAcpSetupRequest | null) => owner.run({ offerId }, async () => {
    if (!request) return { state: "failed", connectionId: null }
    return completeAiConnectionsAcpSetup({
      post: () => scopedFetch(codevalancheRoutePath("/api/codevalanche-desktop/providers/acp/connections"), aiConnectionsAcpSetupInit(request)),
      enableRoute: () => enableLegacyRoute(request.kind === "dedicated" ? codevalancheExternalAgentRoute("dedicated:" + request.agentId).driverId : "acp"),
      refresh: () => refreshAiConnectionsClientInventory(profileScope),
    })
  })
  const connectAcp = (agentId: string, label: string, requestId?: string) => connectAcpRequest("acp:" + agentId,
    requestId ? { kind: "registry", requestId, agentId, label } : null)
  const connectManualAcp = (values: Extract<AiConnectionsConnectValues, { method: "acp" }>) => connectAcpRequest("acp:manual",
    values.manual && values.requestId ? { kind: "manual", requestId: values.requestId, agentId: "manual-" + values.requestId,
      label: values.label || t("settings.aiConnections.acpManual"), ...values.manual } : null)
  const connectDedicatedAcp = (agentId: AiConnectionsDedicatedAgentId, label: string, requestId?: string,
    dedicated?: Extract<AiConnectionsConnectValues, { method: "acp" }>["dedicated"]) => {
    const selected = dedicated?.nativeProviderId
    const nativeProviderId = selected === "openai" || selected === "github-copilot" ? selected : undefined
    return connectAcpRequest(aiConnectionsDedicatedOfferId(agentId), requestId && (selected === undefined || nativeProviderId !== undefined)
      ? { kind: "dedicated", agentId, label, requestId, ...(dedicated?.credential ? { credential: dedicated.credential } : {}),
        ...(nativeProviderId ? { nativeProviderId } : {}) } : null)
  }
  const manageAcp = (request: CodevalancheAcpManagementRequest) => owner.run({ connectionId: request.connectionId }, async () => {
    if (request.action === "authenticate" && (request.methodId.startsWith("opencode:oauth:") || request.methodId === "login" || request.methodId === CODEVALANCHE_ANTIGRAVITY_SIGN_IN)) return startAiConnectionsAcpAuthentication(request, {
      fetchImpl: scopedFetch, isCurrent: () => owner.isAvailable(), openExternal: url => openCodevalancheDesktopExternalWithBrowserFallback(
        resolveCodevalancheDesktopExternalHost(globalThis), url, (target, name, features) => window.open(target, name, features)),
    })
    return completeAiConnectionsAcpManagement({ connectionId: request.connectionId, detach: request.action === "detach",
      patch: () => scopedFetch(codevalancheRoutePath("/api/codevalanche-desktop/providers/acp/connections"), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(request) }),
      refresh: () => refreshAiConnectionsClientInventory(profileScope) })
  })
  // The public API catalog is static; profile/bridge readiness gates writes, never opening Add connection.
  const offers = [...buildAiConnectionsOffers({ entries, clis, apiAvailable: true,
    localRows: input.model ? listCodevalancheDesktopLocalConnectionRows(input.model) : [], createApi: api.create,
    managedLogin: async (harnessId, alias) => {
      await enableLegacyRoute(harnessId === "codex" ? "codex" : "anthropic-cli")
      return managed.startManagedLogin({ harnessId, ...(alias ? { alias } : {}) })
    },
    nativeSetup: async source => {
      if (source === "zcode-primary") await enableLegacyRoute("zai-plan")
      return managed.startNativeSetup({ source, intent: source === "zcode-primary" || source === "gemini-primary" ? "setup" : "login" })
    }, configureLocal: local,
  }).filter(offer => offer.method !== "official_login" || journal !== null && restoredScope === profileScope),
  ...buildAiConnectionsDedicatedAcpOffers({ agents: dedicatedAgents, entries, connect: connectDedicatedAcp })].map(offer => ({ ...offer,
    connect: (values: AiConnectionsConnectValues) => canAct && owner.isAvailable() && readCodevalancheDesktopModelsAuthorityProfileScope() === profileScope
      ? offer.connect(values) : Promise.resolve({ state: "failed" as const, connectionId: null, operationId: "", message: message("settings.aiConnections.operationFailed") }),
  }))
  const describeConnection = (entry: CodevalancheConfiguredConnection): AiConnectionsDisplay => {
    const cliId = aiConnectionCliId(entry)
    const installations = clis.flatMap(cli => cli.cliId === cliId && cli.executablePath
      ? [{ label: message("settings.aiConnections.installation"), value: cli.executablePath }] : [])
    return {
      providerName: (entry.driverId === "openai-compatible-cloud" ? t("settings.aiConnections.compatibleCloudTitle")
        : entry.externalAgent ? codevalancheDedicatedAcpAgentLabel(entry.externalAgent.agentId) : null)
        ?? getCodevalancheDesktopAiProviderDefinition(entry.driverId)?.label ?? (entry.driverId === "kimi" ? "Kimi Code" : entry.driverId),
      category: entry.kind === "api_key" ? "api_key" : entry.kind === "local" ? "local" : entry.driverId === "kimi" ? "sign_in" : "agents",
      accountLabel: entry.label || t("settings.aiConnections.method." + (entry.kind === "api_key" ? "api_key" : entry.method)),
      methodLabel: entry.kind === "api_key" && apiKeyChatUnavailable(entry.driverId)
        ? t("settings.aiConnections.chatUnavailable")
        : t("settings.aiConnections.method." + (entry.kind === "api_key" ? "api_key" : entry.method)),
      environmentLabel: t("settings.aiConnections.environmentThisComputer"),
      scopeLabel: t("settings.aiConnections.scopeAllProjects"),
      catalogFreshness: currentSnapshot ? currentSnapshot.answerError ? "stale" : "current" : "unknown",
      checking: signInChecking(entry),
      programInstalled: installations.length > 0,
      advanced: [{ label: message("settings.aiConnections.connection"), value: entry.connectionId },
        ...(entry.harnessId ? [{ label: message("settings.aiConnections.method"), value: entry.harnessId }] : []), ...installations],
    }
  }
  const providerSettings = (entry: CodevalancheConfiguredConnection) => !input.isLoading && currentSnapshot ? input.settings?.providers.find(row => row.providerId === entry.driverId) : undefined
  const accountAction = async (entry: CodevalancheConfiguredConnection, action: "device-login" | "refresh-account" | "sign-out") => {
    let signOutUnverified = false
    const result = await owner.run({ connectionId: entry.connectionId }, async () => {
      if (entry.kind !== "native_account") return { state: "failed" as const, connectionId: entry.connectionId }
      if (entry.driverId === "codex") {
        // The dialog may ignore the request (a save is in progress) or fail it; only its own outcome is reported.
        const outcome = await input.onProviderConnect("codex", action === "device-login" ? "codex_device_login" : action === "sign-out" ? "codex_logout" : "codex_refresh")
        return { state: outcome === "completed" || outcome === "pending" ? outcome : "failed" as const, connectionId: entry.connectionId }
      }
      if (entry.driverId !== "anthropic-cli") return { state: "failed" as const, connectionId: entry.connectionId }
      let observationMessage: CodevalancheSettingsMessage | undefined
      if (action === "refresh-account") {
        const observation = await refreshCodevalancheDesktopClaudeAuthStatus({ verify: true, fetchImpl: scopedFetch })
        if (observation.installed === false) observationMessage = message("settings.providers.claudeCodeNotInstalled")
        else if (observation.signedIn === false && observation.verificationPending === true)
          observationMessage = message("settings.aiConnections.state.pending")
      }
      else if (action === "sign-out") {
        const outcome = await signOutClaudeConnection({ logout: () => requestCodevalancheDesktopClaudeAuthAction("logout", undefined, scopedFetch),
          refresh: async () => { refreshAiConnectionsClientModels(profileScope); await refreshAiConnectionsClientInventory(profileScope) } })
        if (outcome === "unverified") {
          signOutUnverified = true
          return { state: "failed" as const, connectionId: entry.connectionId, message: message("settings.providers.claudeSignOutStatusCouldNotBeVerified") }
        }
      }
      refreshAiConnectionsClientModels(profileScope)
      return { state: "completed" as const, connectionId: entry.connectionId, ...(observationMessage ? { message: observationMessage } : {}) }
    })
    // A sign-out the CLI could not confirm still refuses new runs (the old disconnect behavior).
    // A confirmed one leaves the connection on, so the page observes it and offers Sign in (bug 13).
    if (signOutUnverified && owner.isAvailable() && entry.managedConfiguration)
      await managed.patch(entry, { enabledForNewRuns: false })
    return result
  }
  async function saveModelPreference(change: Parameters<AiConnectionsSettingsProps["onProviderSave"]>[0]) {
    if (!profileScope || !owner.isAvailable() || readCodevalancheDesktopModelsAuthorityProfileScope() !== profileScope) throw new CodevalancheSettingsError("connection_profile_changed")
    await input.onProviderSave(change)
    if (owner.isAvailable() && readCodevalancheDesktopModelsAuthorityProfileScope() === profileScope) await refreshAiConnectionsClientInventory(profileScope)
  }
  function modelProps(entry: CodevalancheConfiguredConnection): AiConnectionModelsOptionsProps {
    const provider = providerSettings(entry), row = input.model?.providerRows.find(row => row.providerId === entry.driverId)
    return { entry, models: currentSnapshot?.presentation?.catalogModels ?? currentSnapshot?.presentation?.models ?? [],
      preference: provider?.connectionModelSettings?.find(value => value.connectionId === entry.connectionId), legacyHiddenModelIds: provider?.hiddenModelIds,
      writable: Boolean(canAct && provider && row && !row.isReadOnly && input.model?.canSave && !input.isLoading && !aiConnectionModelsLocked(entry)),
      locked: aiConnectionModelsLocked(entry), isSaving: input.isSaving,
      onChange: async change => {
        if (!row || change.connectionId !== entry.connectionId) throw new CodevalancheSettingsError("connection_model_settings_unavailable")
        await saveModelPreference({ providerId: row.providerId, enabled: row.enabled, baseUrlOverride: row.endpointValue,
          secretName: row.secretRefName, pinnedModelId: row.pinnedModelId, modelSettingsChange: change })
      } }
  }
  const codexSandbox = getCodexWindowsSandboxOwner(owner)
  return <div className={SETTINGS_PAGE_CLASS}>
    {input.error ? <InlineError>{input.error}</InlineError> : null}
    {input.notice ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{input.notice}</p> : null}
    {currentSnapshot?.presentation?.providerCatalogs?.some(item =>
      item.providerId === "codex" && item.state === "error" && item.error === "host_config_isolation_failed")
      ? <Banner tone="warning" data-testid="settings-ai-codex-catalog-configuration">{t("settings.aiConnections.codexCatalogConfiguration")}</Banner> : null}
    {encryptionUnavailable ? <ApiKeysStatusNotice status="encryption_unavailable" /> : null}
    {/* n10 native rule (Maintainer, 15 Nov 2026): agents still start; the owner is told. */}
    {entries.some(entry => entry.stateVector.policy.reason === "configuration_unreadable")
      ? <Banner tone="warning" data-testid="settings-ai-connections-policy-unreadable">{t("settings.aiConnections.policyUnreadable")}</Banner> : null}
    <AiConnectionsSection key={profileScope ?? "unresolved"} inventory={inventory} offers={offers} operations={operations} canConnect={canAct && api.available}
      catalogContent={canAct ? ({ search, choose }) => <AiConnectionsAcpCatalog key={profileScope} search={search} choose={choose}
        offers={offers} entries={entries} fetchImpl={scopedAcpRegistryFetch} connect={connectAcp} connectManual={connectManualAcp} /> : undefined}
      ordering={{ providerOrder: input.model?.providerOrder ?? input.settings?.providerOrder ?? [], onChange: input.onProviderOrderChange }}
      initialConnectionId={initialConnectionId}
      connectionProofFetch={canAct ? scopedFetch : undefined}
      connectionProofRevision={entry => JSON.stringify([providerSettings(entry)?.baseUrlOverride, entry.managedConfiguration?.revision, canAct])}
      describeConnection={describeConnection} actionsForConnection={entry => {
        if (!canAct) return []
        const actions = entry.kind === "external_agent" ? [...buildAiConnectionsAcpActions(entry, manageAcp)] : [...buildAiConnectionsConfiguredActions(entry, { api: apiActions, managed, observeAuthentication: auth,
        accountAction,
        canReconnect: connection => canReconnectAiConnection(connection, clis),
        refreshModels: connection => connection.kind === "api_key" ? api.verify(connection)
          : owner.run({ connectionId: connection.connectionId }, async () => {
            const result = await fetchCodevalancheDesktopModels(scopedFetch, { fresh: true, isCancelled: () => !owner.isAvailable() })
            return { state: result.error ? "failed" : "completed", connectionId: connection.connectionId }
          }),
      })]
        const row = entry.kind === "local" && !input.isLoading && input.model?.canSave ? input.model.providerRows.find(row => row.providerId === entry.driverId && !row.isReadOnly) : undefined
        if (row) actions.push({ id: "configure-local", connectionId: entry.connectionId, label: message("settings.aiConnections.endpoint"), applies: "next_run", input: "endpoint",
          initialValue: row.endpointValue || row.endpointPlaceholder, run: endpoint => local(row, endpoint, entry.label) })
        if (entry.kind === "api_key" && entry.driverId === "openai-compatible-cloud" && entry.runConfig && api.available
          && entry.stateVector.configuration.freshness === "current" && entry.stateVector.mutationState === "idle") actions.push({
          id: "configure-cloud", connectionId: entry.connectionId, label: message("settings.aiConnections.compatibleCloudEndpoint"), applies: "next_run", input: "endpoint", publicCloud: true,
          initialValue: entry.runConfig.baseUrl, keyForNewEndpoint: entry.stateVector.credentialRef !== null,
          run: (baseUrl, secret) => api.patch(entry, { runConfig: { baseUrl, protocol: "chat_completions" } }, secret ? { operation: "set", value: secret } : { operation: "preserve" }),
        })
        const needsReconnect = entry.driverId === "codex" && entry.stateVector.auth.state === "authenticated"
          && providerSettings(entry)?.activation === "disabled"
        return actions.filter(action => action.id !== "reconnect" || journal !== null && restoredScope === profileScope)
          .map(action => needsReconnect && action.id === "reconnect" ? { ...action, providerDisabled: true } : action)
      }}
      repairContent={entry => <>{entry.harnessId === "codex" && entry.kind === "native_account" && entry.profileId === null ? <CodexOwnHistorySignInRow /> : null}{entry.kind !== "api_key" && entry.kind !== "local" && entry.kind !== "external_agent"
        && ["absent", "incompatible", "failed", "preparing"].includes(entry.stateVector.install.state) ? <AiConnectionsRuntimeSetup
          allowPrimarySignIn={entry.kind === "native_account" && entry.profileId === null}
          clis={clis.filter(cli => cli.cliId === aiConnectionCliId(entry))}
          onChanged={async () => { await readRuntime(true); await refreshAiConnectionsClientInventory(profileScope) }} /> : null}</>}
      // Round 2 (#10): a key's own models are added from one field right under its list, and listed in it.
      modelsContent={entry => entry.kind === "api_key" && apiKeyChatUnavailable(entry.driverId)
        ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.chatUnavailable")}</p>
        : <><AiConnectionModelsOptions key={entry.connectionId} {...modelProps(entry)} />
        {entry.kind === "api_key" ? <AiConnectionCustomModels key={"custom:" + entry.connectionId} {...modelProps(entry)} /> : null}</>}
      limitsContent={entry => <AiConnectionLimitsCard entry={entry} profileKey={input.connectionsProfileKey ?? null} />}
      cliContent={entry => entry.kind === "api_key" || entry.kind === "local" || entry.kind === "external_agent" ? null
        : <AiConnectionCliLine cli={clis.find(cli => cli.cliId === aiConnectionCliId(entry))} fetchImpl={scopedFetch}
          automaticCliUpdates={input.automaticCliUpdates === true}
          onChanged={async () => { await readRuntime(true); await refreshAiConnectionsClientInventory(profileScope) }} />}
      /* Owner, 30 Oct 2026: a model typed by hand is for API keys (a model launched today, not listed yet); a
         subscription's list comes from the AI itself. Per-family visibility left the page. Codex's one-time Windows
         sandbox setup stays under More: approved edits in workspace subfolders need it (codexCliWindowsElevatedSandbox). */
      advancedContent={entry => {
        if (entry.kind === "api_key" && entry.driverId === "openai") {
          return canAct ? <CodexWindowsSandboxRow connectionId={entry.connectionId} fetchImpl={scopedFetch} owner={codexSandbox}
            revision={JSON.stringify([entry.configurationRevision, entry.stateVector.credentialRef])} /> : null
        }
        return entry.harnessId === "codex" ? <CodexWindowsSandboxRow owner={codexSandbox} /> : null
      }}
      notice={aiConnectionsInventoryUnreadable({ hasInventory: !!inventory, reportedError: !!currentSnapshot?.presentation?.configuredConnectionInventoryError, tries: inventoryRetry })
        ? message("settings.aiConnections.operationFailed") : null}
      favoritesContent={input.favorites}
      localContent={input.localContent} initialView={input.initialView}
      // Round 2 (#12): "Update CLIs automatically" is the last row of the AI apps card, not a block under it.
      listFooter={<><AiConnectionsRuntimeSetup clis={clis} reading={!runtimeReadDone} footer={input.cliAutoUpdateControl} onChanged={async () => {
        await readRuntime(true)
        await refreshAiConnectionsClientInventory(profileScope)
      }} />{currentSnapshot && input.model ? <UnsupportedSavedProviders rows={listCodevalancheDesktopUnsupportedSavedProviderRows(input.model)} /> : null}</>} />
  </div>
}
