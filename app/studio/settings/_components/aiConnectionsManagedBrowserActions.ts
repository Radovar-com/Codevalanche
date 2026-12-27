import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheConnectionLoginActionSchema, CodevalancheConnectionLoginResultSchema,
  type CodevalancheConnectionLoginAction, type CodevalancheConnectionLoginFlow } from "../../../../lib/ai/codevalancheConnectionLoginContracts.ts"
import { CodevalancheNativeSetupActionSchema, CodevalancheNativeSetupResultSchema,
  type CodevalancheNativeSetupAction, type CodevalancheNativeSetupFlow } from "../../../../lib/ai/codevalancheNativeSetupContracts.ts"
import { CodevalancheManagedConnectionConfigurationActionSchema, CodevalancheManagedConnectionConfigurationResultSchema,
  type CodevalancheManagedConnectionConfigurationAction } from "../../../../lib/ai/codevalancheManagedConnectionConfigurationContracts.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { AiConnectionId } from "./aiConnectionsUiContracts.ts"
import type { AiConnectionsOperationOwner, AiConnectionsOwnedCompletion } from "./aiConnectionsOperationOwner.ts"
import type { AiConnectionsPendingIntent, AiConnectionsPendingIntentJournal } from "./aiConnectionsPendingIntentJournal.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export type AiConnectionsManagedLoginStart = Omit<Extract<CodevalancheConnectionLoginAction, { action: "start" }>, "action" | "requestId">
export type AiConnectionsNativeSetupStart = Omit<Extract<CodevalancheNativeSetupAction, { action: "start" }>, "action" | "requestId">
type AiConnectionsManagedRepair = NonNullable<CodevalancheNativeSetupFlow["repair"]>
type ConfigurationEntry = Pick<CodevalancheConfiguredConnection, "connectionId" | "kind" | "managedConfiguration">
type ConfigurationPatch = Extract<CodevalancheManagedConnectionConfigurationAction, { action: "patch" }>["patch"]
type Completion = AiConnectionsOwnedCompletion
type Flow = CodevalancheConnectionLoginFlow | CodevalancheNativeSetupFlow
type FlowAnswer = { ok: boolean; flow: Flow | null; error: string | null }
type Action = CodevalancheConnectionLoginAction | CodevalancheNativeSetupAction
type Dependencies = {
  owner: AiConnectionsOperationOwner; fetchImpl?: typeof fetch; refresh: () => Promise<unknown>
  onRepair?: (repair: AiConnectionsManagedRepair) => void | Promise<void>
  onCodexReconnect?: () => Promise<void>
  onAuthenticationObserved?: () => void
  journal?: AiConnectionsPendingIntentJournal | null
}
const failure = (connectionId: AiConnectionId | null = null): Completion => ({ state: "failed", connectionId, message: message("settings.aiConnections.operationFailed") })
const pending = (connectionId: AiConnectionId | null = null): Completion => ({ state: "pending", connectionId, message: message("settings.aiConnections.operationPending") })
const target = (flow: Flow) => ({ flowId: flow.flowId, configuredConnectionId: flow.configuredConnectionId })
const uncertain = (error: string | null) => error?.endsWith("_store_unavailable") || error?.endsWith("_busy")

/** Browser transport for existing server owners. No process, credential or execution authority is created here. */
export function createAiConnectionsManagedBrowserActions(deps: Dependencies) {
  const { owner } = deps
  const request = async (url: string, body?: object): Promise<{ raw: unknown; httpOk: boolean } | null> => {
    const controller = new AbortController()
    let timer!: ReturnType<typeof setTimeout>
    try {
      const transport = (async () => {
        const response = await (deps.fetchImpl ?? codevalancheRouteFetch)(url, { method: body ? "POST" : "GET", cache: "no-store", signal: controller.signal,
          ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) })
        return { raw: await response.json(), httpOk: response.ok }
      })()
      const timeout = new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null) }, 20_000) })
      return await Promise.race([transport, timeout])
    } catch { return null } finally { clearTimeout(timer) }
  }
  const refresh = async () => { if (!owner.isAvailable()) return; try { await deps.refresh() } catch { /* Metadata failure never changes a flow's proof. */ } }

  function flowActor(start: Extract<Action, { action: "start" }>, kind: "login" | "native-setup", restoring: boolean) {
    const endpoint = kind === "login" ? codevalancheRoutePath("/api/codevalanche-desktop/connections/login") : codevalancheRoutePath("/api/codevalanche-desktop/connections/native-setup")
    let flow: Flow | null = null, reported = false, reattachConfirmed = false, recoveringReservation = false
    let retryRequest: Extract<Action, { action: "retry" }> | null = null
    const notified = new Set<string>()
    let failedReconnect: string | null = null
    let durableIntent = { kind, start } as AiConnectionsPendingIntent
    const connectionId = () => (flow?.configuredConnectionId ?? start.configuredConnectionId ?? null) as AiConnectionId | null
    const matches = (candidate: Flow, advance: boolean) => {
      if ("harnessId" in start) {
        if (!("harnessId" in candidate) || candidate.harnessId !== start.harnessId) return false
        if (flow && (!("profileId" in flow) || candidate.profileId !== flow.profileId)) return false
      } else if (!("source" in candidate) || candidate.source !== start.source) return false
      return (!start.configuredConnectionId || candidate.configuredConnectionId === start.configuredConnectionId)
        && (!flow || candidate.configuredConnectionId === flow.configuredConnectionId && (advance || candidate.flowId === flow.flowId))
    }
    const lineage = (): Pick<Completion, "connectionEffect"> => reattachConfirmed && kind === "native-setup" && !start.configuredConnectionId && flow
      ? { connectionEffect: "reattach_managed" } : {}
    const ownedPending = (): Completion => ({ ...pending(connectionId()), ...lineage(), phase: !retryRequest && flow?.state === "waiting" ? "waiting" : "pending",
      // Explicit undefined withdraws a capability the server no longer offers.
      cancel: flow?.canCancel && !retryRequest ? cancel : undefined,
      reconcile: flow ? read : recoveringReservation ? recoverRequest : undefined, retryOwned: retry })
    const parse = (raw: unknown): FlowAnswer | null => {
      if (kind === "login") {
        const result = CodevalancheConnectionLoginResultSchema.safeParse(raw)
        return result.success ? result.data : null
      }
      const result = CodevalancheNativeSetupResultSchema.safeParse(raw)
      return result.success ? { ok: result.data.ok, flow: result.data.setup, error: result.data.error } : null
    }
    const settled = (completion: Completion): Completion => {
      if (!owner.isAvailable()) return ownedPending()
      try { deps.journal?.remove(durableIntent.start.requestId); return { ...completion, ...lineage() } } catch { return ownedPending() }
    }
    const accept = async (answer: FlowAnswer | null, httpOk: boolean, explicit: boolean, advance: boolean, explicitAdd = false): Promise<Completion> => {
      if (!answer?.flow || !matches(answer.flow, advance)) {
        // A native not-found receipt proves this old public marker owns no writer.
        // Unknown transport, malformed and foreign receipts carry no such proof.
        if (answer && !answer.flow && !flow && !answer.ok && !uncertain(answer.error)
          && (answer.error === "connection_login_not_found" || answer.error === "native_setup_not_found")) return settled(failure(connectionId()))
        return !deps.journal && answer && !answer.flow && !flow && !answer.ok && !uncertain(answer.error) ? failure(connectionId()) : ownedPending()
      }
      const previousFlowId = flow?.flowId
      flow = answer.flow
      if (httpOk && answer.ok && explicitAdd) reattachConfirmed = true
      if (retryRequest && flow.flowId !== retryRequest.flowId) retryRequest = null
      if (!reported && owner.isAvailable()) { reported = true; await refresh() }
      if (owner.isAvailable() && explicit && "repair" in flow && flow.repair) {
        try { await deps.onRepair?.(flow.repair) } catch { /* Repair navigation does not own the server flow. */ }
      }
      // A retry can already own a new writer whose ACK is unknown. The old flow's close is not that writer's close.
      if (retryRequest && flow.flowId === retryRequest.flowId) return ownedPending()
      if (flow.canCancel) return ownedPending()
      // Older native owners exposed their crash marker as pending. It is not a live child receipt.
      if (flow.error === "connection_login_owner_lost" || flow.error === "native_setup_owner_lost") return settled(failure(connectionId()))
      if (flow.state === "failed") return settled(failure(connectionId()))
      if (!answer.ok || !httpOk) return ownedPending()
      if (flow.state === "cancelled") return settled({ state: "cancelled", connectionId: connectionId(), message: message("settings.aiConnections.cancelled") })
      if (flow.state === "completed" || flow.state === "observed") {
        const authenticated = "harnessId" in flow ? flow.state === "completed"
          : ["authenticated", "api_key_configured", "enterprise_configured"].includes(flow.observation)
        if (owner.isAvailable() && authenticated && !notified.has(flow.flowId)) {
          notified.add(flow.flowId)
          // Polling a live login carries its original intent. Journal replay and observation are read-only.
          const codexLogin = "harnessId" in flow ? flow.harnessId === "codex"
            : flow.source === "codex-primary" && flow.observation === "authenticated" && flow.execution === "existing_route"
              && "intent" in start && start.intent === "login"
          if (!restoring && start.configuredConnectionId && codexLogin && !flow.error) {
            try { await deps.onCodexReconnect?.() }
            catch { failedReconnect = flow.flowId }
          }
          try { deps.onAuthenticationObserved?.() } catch { /* The consumer owns its cache invalidation. */ }
        }
        if (failedReconnect === flow.flowId) return settled(failure(connectionId()))
        return settled({ state: "completed", connectionId: connectionId(), message: message("settings.aiConnections.savedUntested") })
      }
      // A returned new retry flow is now the sole exact read/cancel target.
      if (previousFlowId && previousFlowId !== flow.flowId) retryRequest = null
      return ownedPending()
    }
    const send = async (action: Action, explicit: boolean, advance = false): Promise<Completion> => {
      const response = await request(endpoint, action)
      return accept(response ? parse(response.raw) : null, response?.httpOk ?? false, explicit, advance,
        action.action === "start" && !action.configuredConnectionId && explicit)
    }
    async function read(): Promise<Completion> {
      if (!flow) return ownedPending()
      const response = await request(`${endpoint}?${new URLSearchParams(target(flow))}`)
      return accept(response ? parse(response.raw) : null, response?.httpOk ?? false, false, false)
    }
    async function recoverRequest(): Promise<Completion> {
      const lookup = { requestId: start.requestId, ...("harnessId" in start ? { harnessId: start.harnessId } : { source: start.source }),
        ...(start.configuredConnectionId ? { configuredConnectionId: start.configuredConnectionId } : {}) }
      const response = await request(`${endpoint}?${new URLSearchParams(lookup)}`)
      const answer = response ? parse(response.raw) : null
      // A strict reservation receipt permits only another exact GET; absence or malformed data does not.
      recoveringReservation = !!answer && !answer.ok && !answer.flow && !!uncertain(answer.error)
      return accept(answer, response?.httpOk ?? false, false, false)
    }
    async function cancel(): Promise<Completion> {
      if (!flow?.canCancel || retryRequest) return ownedPending()
      return send({ action: "cancel", ...target(flow) }, false)
    }
    async function retry(): Promise<Completion> {
      if (!flow) return send(start, true)
      if (!retryRequest) {
        const requestId = globalThis.crypto.randomUUID()
        const canonical = { ...("harnessId" in start ? { action: "start" as const, requestId, harnessId: start.harnessId }
          : { action: "start" as const, requestId, source: start.source, intent: start.intent }), configuredConnectionId: flow.configuredConnectionId }
        const next = { kind, start: canonical } as AiConnectionsPendingIntent
        try { deps.journal?.put(next, durableIntent.start.requestId) } catch { return ownedPending() }
        durableIntent = next
        retryRequest = { action: "retry", requestId, ...target(flow) }
      }
      return send(retryRequest, true, true)
    }
    return {
      async begin(): Promise<Completion> {
        if (deps.journal === null) return failure(connectionId())
        try { deps.journal?.put(durableIntent) } catch { return failure(connectionId()) }
        return send(start, true)
      },
      restore: recoverRequest,
    }
  }

  const runIntent = (intent: AiConnectionsPendingIntent, restoring: boolean) => {
    const actor = flowActor(intent.start, intent.kind, restoring)
    const offerId = intent.kind === "login" ? `account:${intent.start.harnessId}` : `native:${intent.start.source}`
    return owner.run({ connectionId: intent.start.configuredConnectionId as AiConnectionId | undefined, offerId,
      allowReattach: intent.kind === "native-setup" && !intent.start.configuredConnectionId }, restoring ? actor.restore : actor.begin)
  }
  const matchingIntent = (intent: AiConnectionsPendingIntent, candidate: AiConnectionsPendingIntent) => intent.kind === candidate.kind
    && (intent.start.configuredConnectionId ? intent.start.configuredConnectionId === candidate.start.configuredConnectionId
      : intent.kind === "login" && candidate.kind === "login" ? intent.start.harnessId === candidate.start.harnessId
        : intent.kind === "native-setup" && candidate.kind === "native-setup" && intent.start.source === candidate.start.source)
  function startIntent(intent: AiConnectionsPendingIntent) {
    try {
      const previous = deps.journal?.read().find(candidate => matchingIntent(intent, candidate))
      return runIntent(previous ?? intent, !!previous)
    } catch { return Promise.resolve({ ...failure(), operationId: globalThis.crypto.randomUUID() }) }
  }
  let restoring: Promise<void> | null = null

  async function configure(entry: ConfigurationEntry, action: "patch" | "delete", patch?: ConfigurationPatch): Promise<Completion> {
    if (entry.kind === "api_key" || !entry.managedConfiguration) return failure(entry.connectionId)
    const parsed = CodevalancheManagedConnectionConfigurationActionSchema.safeParse({ action, connectionId: entry.connectionId,
      expectedRevision: entry.managedConfiguration.revision, ...(action === "patch" ? { patch } : {}) })
    if (!parsed.success) return failure(entry.connectionId)
    const response = await request(codevalancheRoutePath("/api/codevalanche-desktop/connections/configuration"), parsed.data)
    const result = CodevalancheManagedConnectionConfigurationResultSchema.safeParse(response?.raw)
    if (!result.success) return pending(entry.connectionId)
    if (!result.data.ok) return /_(?:unavailable|pending)$/u.test(result.data.error) ? pending(entry.connectionId) : failure(entry.connectionId)
    const receipt = result.data
    if (!response?.httpOk || receipt.configuredConnectionId !== entry.connectionId
      || receipt.managedConfiguration.revision !== entry.managedConfiguration.revision + 1
      || receipt.detached !== (action === "delete") || action === "delete" && receipt.managedConfiguration.enabledForNewRuns
      || patch?.enabledForNewRuns !== undefined && receipt.managedConfiguration.enabledForNewRuns !== patch.enabledForNewRuns) return pending(entry.connectionId)
    return { state: "completed", connectionId: entry.connectionId, ...(action === "delete" ? { connectionEffect: "retire_managed" as const } : {}),
      ...(action === "delete" || patch?.enabledForNewRuns !== undefined ? { catalogContextChanged: true as const } : {}),
      message: message(action === "delete" ? "settings.aiConnections.removed" : "settings.aiConnections.savedUntested") }
  }
  return {
    restorePendingIntents(): Promise<void> {
      return restoring ??= (async () => {
        // Restored bytes can install read-only tracking, never a new writer or repair navigation.
        for (const intent of deps.journal?.read() ?? []) await runIntent(intent, true)
      })()
    },
    startManagedLogin(input: AiConnectionsManagedLoginStart) {
      const parsed = CodevalancheConnectionLoginActionSchema.safeParse({ ...input, action: "start", requestId: globalThis.crypto.randomUUID() })
      return parsed.success && parsed.data.action === "start" ? startIntent({ kind: "login", start: parsed.data })
        : owner.run({ offerId: `account:${input.harnessId}` }, async () => failure())
    },
    startNativeSetup(input: AiConnectionsNativeSetupStart) {
      const parsed = CodevalancheNativeSetupActionSchema.safeParse({ ...input, action: "start", requestId: globalThis.crypto.randomUUID() })
      return parsed.success && parsed.data.action === "start" ? startIntent({ kind: "native-setup", start: parsed.data })
        : owner.run({ offerId: `native:${input.source}` }, async () => failure())
    },
    patch(entry: ConfigurationEntry, patch: ConfigurationPatch) { return owner.run({ connectionId: entry.connectionId }, () => configure(entry, "patch", patch)) },
    remove(entry: ConfigurationEntry) { return owner.run({ connectionId: entry.connectionId, allowPendingRecovery: true }, () => configure(entry, "delete")) },
  }
}
