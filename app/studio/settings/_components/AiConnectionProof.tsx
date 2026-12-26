"use client"

import { CodevalancheStudioModelSelect } from "@/app/studio/_components/CodevalancheStudioModelSelect"
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react"
import { CodevalancheSettingsError, isCodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { studioRequest } from "@/lib/client-runtime/studioRequest"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "@/lib/client-runtime/codevalancheRouteRequest"
import { isRecord } from "@/lib/isRecord"
import { connectionProofCopy } from "@/lib/localization/codevalancheConnectionProofCopy"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { InlineError } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { getCodevalancheDesktopAiProviderDefinition } from "@/lib/desktop/codevalancheDesktopProviderCatalog"
import { validateCodevalancheDesktopProviderBaseUrlOverride } from "@/lib/desktop/codevalancheDesktopProviderEndpointPolicy"
import { formatCodevalancheSettingsDate, formatCodevalancheSettingsTime, translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { describeAiConnectionState } from "./aiConnectionStatePresentation"
import { useCodevalancheSettingsProviderCatalogSnapshot } from "./SettingsProviderCatalogState"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

type Proof = { model: string; observedAtMs: number }
type Observation = { endpoint: string; proof: Proof | null; unavailable?: false }
  | { endpoint: string | null; proof: null; unavailable: true }

function isLocalProofEndpoint(driverId: string, endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || !endpoint.trim()
    || validateCodevalancheDesktopProviderBaseUrlOverride(driverId, endpoint) !== null) return false
  const url = new URL(endpoint)
  return endpoint === url.origin + url.pathname && url.pathname.endsWith("/v1")
}

type Generation = { model: string; expectedEndpoint: string }
type Failure = "timeout" | "changed" | "unconfirmed" | "unknown"

function proofFailure(error: unknown): Failure {
  if (isCodevalancheSettingsError(error, "native_request_timeout")) return "timeout"
  if (isCodevalancheSettingsError(error, "local_generation_connection_changed")) return "changed"
  if (isCodevalancheSettingsError(error, "local_generation_unconfirmed")) return "unconfirmed"
  return "unknown"
}

function ProofError({ failure }: { failure: Failure }) {
  const { translator } = useCodevalancheLocalization()
  const text = failure === "timeout" ? t("settings.aiConnections.operationTimedOut")
    : failure === "unknown" ? t("settings.aiConnections.operationFailed")
    : connectionProofCopy(translator.locale)[failure]
  return <InlineError>{text}</InlineError>
}

function isProof(value: unknown): value is Proof {
  return isRecord(value) && typeof value.model === "string" && !!value.model.trim()
    && typeof value.observedAtMs === "number" && Number.isSafeInteger(value.observedAtMs)
    && value.observedAtMs > 0 && value.observedAtMs <= 8.64e15
}

async function requestProof(fetchImpl: typeof fetch, entry: Pick<CodevalancheConfiguredConnection, "driverId" | "connectionId">,
  signal: AbortSignal, generation?: Generation): Promise<Observation> {
  const response = await studioRequest(codevalancheRoutePath("/api/codevalanche-desktop/connections/local-generation"), {
    method: "POST", cache: "no-store", signal, fetchImpl,
    // The local provider can spend 5 s listing models and 25 s generating.
    timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    json: { driverId: entry.driverId, connectionId: entry.connectionId,
      ...(generation ? { intent: "generate", ...generation } : { intent: "read" }) },
  })
  if (!response.ok && response.failure === "timeout") throw new CodevalancheSettingsError("native_request_timeout")
  const value = response.body
  if (!isRecord(value)) throw new CodevalancheSettingsError("connection_proof_invalid")
  // Recognize these endpoint-less refusals before validating successful evidence.
  if (!response.ok && value.ok === false) {
    if (response.status === 409 && value.error === "local_generation_connection_changed") throw new CodevalancheSettingsError(value.error)
    if (generation && response.status === 502 && value.error === "local_generation_unconfirmed") throw new CodevalancheSettingsError(value.error)
  }
  const { endpoint, proof } = value
  if (!isLocalProofEndpoint(entry.driverId, endpoint)) throw new CodevalancheSettingsError("connection_proof_unavailable")
  if (!generation && response.status === 503 && value.ok === false && value.error === "local_generation_receipt_unavailable") {
    return { endpoint, proof: null, unavailable: true }
  }
  if (!response.ok || value.ok !== true) throw new CodevalancheSettingsError("connection_proof_unavailable")
  if (proof !== null && !isProof(proof)) throw new CodevalancheSettingsError("connection_proof_invalid")
  if (generation && (endpoint !== generation.expectedEndpoint || !proof)) throw new CodevalancheSettingsError("connection_proof_missing")
  return { endpoint, proof }
}

function EvidenceRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-3">
    <dt className={SETTINGS_ROW_LABEL_CLASS}>{label}</dt><dd className={AI_CONNECTION_COPY_CLASS}>{children}</dd>
  </div>
}

export function AiConnectionProof({ entry, programInstalled, fetchImpl }: {
  entry: CodevalancheConfiguredConnection; programInstalled?: boolean; fetchImpl?: typeof fetch
}) {
  const headingId = useId()
  const { driverId, connectionId, kind } = entry
  const local = kind === "local" && getCodevalancheDesktopAiProviderDefinition(driverId)?.localGeneration === true
  const snapshot = useCodevalancheSettingsProviderCatalogSnapshot({ readWhenCold: false })
  const [observation, setObservation] = useState<Observation | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [selectedModel, setSelectedModel] = useState("")
  const active = useRef<AbortController | null>(null)
  const check = useCallback(async (generation?: Generation) => {
    if (!local || !fetchImpl || active.current) return
    const run = new AbortController()
    active.current = run
    setFailure(null)
    setPending(true)
    try {
      const value = await requestProof(fetchImpl, { driverId, connectionId }, run.signal, generation)
      if (!run.signal.aborted) setObservation(value)
    } catch (error) {
      if (run.signal.aborted) return
      const reason = proofFailure(error)
      if (!generation || reason === "changed") setObservation({ endpoint: null, proof: null, unavailable: true })
      if (generation || reason !== "unknown") setFailure(reason)
    } finally {
      if (active.current === run) {
        active.current = null
        setPending(false)
      }
    }
  }, [local, fetchImpl, driverId, connectionId])

  useEffect(() => {
    setObservation(null)
    setSelectedModel("")
    void check()
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [check])

  const vector = entry.stateVector
  const prefix = driverId + ":"
  const freshCatalog = snapshot?.answerError === null
    && snapshot.providers.some(provider => provider.providerId === driverId && provider.catalogState === "fresh")
  const currentEntry = local && freshCatalog ? snapshot?.presentation?.configuredConnectionInventory?.entries.find(
    candidate => candidate.connectionId === connectionId && candidate.driverId === driverId && candidate.kind === kind,
  ) : undefined
  const models = vector.freshness === "current" && currentEntry?.stateVector.freshness === "current" ? currentEntry.modelReferences
    .filter(reference => reference.source === "live-discovery" && reference.modelId.startsWith(prefix) && reference.modelId.length > prefix.length)
    .map(reference => {
      const id = reference.modelId.slice(prefix.length)
      return { id, label: reference.label ?? id }
    }) : []
  const model = models.length === 1 ? models[0]?.id : models.find(candidate => candidate.id === selectedModel)?.id
  const axes = describeAiConnectionState(entry).axes
  const observedState = (label: (typeof axes)[number]["labelKey"]) => axes.find(axis => axis.labelKey === label)?.stateKey ?? "settings.aiConnections.state.unknown"
  const hasSession = kind === "native_account" || kind === "managed_account"
  const address = local ? observation?.endpoint : entry.runConfig?.baseUrl
  const proof = observation?.proof
  const generationLabel = t("settings.aiConnections.proof.lastGeneration")
  const canTest = local && fetchImpl && address && entry.managedConfiguration?.enabledForNewRuns !== false
    && vector.policy.state === "allowed"
  const generationStatus = observation?.unavailable ? "settings.aiConnections.state.temporarily_unavailable"
    : observation ? "settings.aiConnections.proof.noGeneration"
    : fetchImpl ? "settings.aiConnections.state.checking" : "settings.aiConnections.state.unknown"

  // A changed target must be read back before another explicit generation.
  const retryRead = local && fetchImpl && !address && observation?.unavailable
  const generation = canTest && model && address ? { model, expectedEndpoint: address } : undefined

  return <section data-testid="ai-connection-proof" aria-labelledby={headingId}>
    <h3 id={headingId} className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.proof.heading")}</h3>
    <dl>
      {hasSession || kind === "external_agent" ? <EvidenceRow label={t("settings.aiConnections.installation")}>
        {t(programInstalled && vector.install.state === "unknown" ? "settings.aiConnections.state.installed" : observedState("settings.aiConnections.installation"))}
      </EvidenceRow> : null}
      {hasSession ? <EvidenceRow label={t("settings.aiConnections.authentication")}>{t(vector.auth.state === "missing" || vector.auth.state === "expired"
        ? "settings.aiConnections.simpleState.notSignedIn" : observedState("settings.aiConnections.authentication"))}</EvidenceRow> : null}
      {local || address ? <EvidenceRow label={t(local ? "settings.aiConnections.endpoint" : "settings.aiConnections.compatibleCloudEndpoint")}>
        {address ?? t("settings.aiConnections.state.unknown")}
      </EvidenceRow> : null}
      <EvidenceRow label={t("settings.aiConnections.catalogState")}>{t(models.length ? "settings.aiConnections.state.discovered" : observedState("settings.aiConnections.catalogState"))}</EvidenceRow>
      {local ? <EvidenceRow label={generationLabel}>
        <span role="group" aria-label={generationLabel}>
          <span role="status" className="flex flex-wrap gap-x-2">
            {proof ? <><span>{proof.model}</span><time dateTime={new Date(proof.observedAtMs).toISOString()}>
              {formatCodevalancheSettingsDate(proof.observedAtMs, { year: true })} · {formatCodevalancheSettingsTime(proof.observedAtMs)}
            </time></> : t(generationStatus)}
          </span>
        </span>
      </EvidenceRow> : null}
    </dl>
    {canTest && models.length > 1 ? <CodevalancheStudioModelSelect value={model ?? ""} onValueChange={setSelectedModel}
      aria-label={t("settings.aiConnections.catalogState")} className={AI_CONNECTION_CONTROL_CLASS}
      models={models.map(candidate => ({ value: candidate.id, label: candidate.label, texts: [candidate.label, candidate.id] }))}>
      {models.find(candidate => candidate.id === model)?.label ?? t("settings.aiConnections.choose")}
    </CodevalancheStudioModelSelect> : null}
    {retryRead || generation ? <Button variant="secondary" className={AI_CONNECTION_CONTROL_CLASS}
      aria-busy={pending || undefined} onClick={() => void check(generation)}>
      {t(pending ? "settings.aiConnections.working" : retryRead || failure
        ? "settings.aiConnections.retry" : "settings.aiConnections.proof.testGeneration")}
    </Button> : null}
    {local && fetchImpl && failure ? <ProofError failure={failure} /> : null}
  </section>
}
