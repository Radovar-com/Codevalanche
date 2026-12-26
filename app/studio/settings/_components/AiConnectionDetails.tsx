"use client"
import { ProviderOptionLabel } from "@/app/studio/_components/ProviderIcon"
import { resolveCodevalancheProviderDriverAlias } from "@/lib/ai/providerIdentity"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { LogOut, Pencil, Trash2 } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { translateCodevalancheSettings as t, translateCodevalancheSettingsMessage as message, formatCodevalancheSettingsDate, type CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_PAGE_CLASS } from "@/lib/ui/settings-layout-styles"
import type { AiConnectionsAction, AiConnectionsDisplay, AiConnectionsOperation, AiConnectionsResult } from "./aiConnectionsUiContracts"
import { AiConnectionActionFields } from "./AiConnectionFields"
import { AiConnectionActionConfirmation } from "./AiConnectionActionConfirmation"
import { AiConnectionProof } from "./AiConnectionProof"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS, AiConnectionStatusDot, aiConnectionStatus, aiConnectionTitle } from "./aiConnectionsPresentation"
import { describeAiConnectionPage } from "./aiConnectionPageModel"

const REMOVE_ACTIONS: ReadonlySet<string> = new Set(["delete", "detach"])
/** Red and quiet: removing the account (with its bin) or only its key. */
const DANGER_ACTIONS: ReadonlySet<string> = new Set([...REMOVE_ACTIONS, "clear-key"])
import { InlineError } from "@/components/ui/screen-states"

export function AiConnectionOperations({ operations }: { operations: readonly AiConnectionsOperation[] }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ scope: string; epoch: number; owner: string; operationId: string; message: CodevalancheSettingsMessage } | null>(null)
  const ownerOf = (operation: AiConnectionsOperation) => operation.connectionId ?? operation.offerId ?? operation.operationId
  const scope = JSON.stringify([...new Set(operations.map(ownerOf))].sort())
  const binding = useRef({ scope, epoch: 0 })
  const attemptRef = useRef<symbol | null>(null)
  if (binding.current.scope !== scope) { binding.current = { scope, epoch: binding.current.epoch + 1 }; attemptRef.current = null }
  useEffect(() => () => { binding.current.epoch++; attemptRef.current = null }, [])
  const semanticKey = (owner: string, key: string) => JSON.stringify([owner, key])
  const currentFailure = failure && failure.scope === scope && failure.epoch === binding.current.epoch
    && operations.some(operation => operation.operationId === failure.operationId) ? failure : null
  const reasonFor = (operation: AiConnectionsOperation) => currentFailure?.operationId === operation.operationId ? currentFailure.message : operation.message
  const unique = new Map(operations.map(operation => [semanticKey(ownerOf(operation), reasonFor(operation).key), operation]))
  async function act(operation: AiConnectionsOperation, callback: () => Promise<AiConnectionsResult>) {
    if (attemptRef.current) return
    const attempt = Symbol(), captured = { ...binding.current }
    attemptRef.current = attempt
    setBusy(operation.operationId); setFailure(null)
    const isCurrent = () => binding.current.scope === captured.scope && binding.current.epoch === captured.epoch && attemptRef.current === attempt
    const fail = (reason: CodevalancheSettingsMessage = { key: "settings.aiConnections.operationFailed" }) => {
      if (isCurrent()) setFailure({ ...captured, owner: ownerOf(operation), operationId: operation.operationId, message: reason })
    }
    try {
      const result = await callback()
      if (operation.connectionId !== null && result.connectionId !== operation.connectionId) fail()
      else if (result.state === "failed") fail(result.message)
    } catch { fail() }
    finally { if (isCurrent()) { attemptRef.current = null; setBusy(null) } }
  }
  return <div className="space-y-3">
    {[...unique.values()].map(operation => <div key={operation.operationId} className="space-y-2">
      <p role="status" className={AI_CONNECTION_COPY_CLASS}>{busy === operation.operationId ? t("settings.aiConnections.working") : message(reasonFor(operation))}</p>
      {busy === operation.operationId ? null : <div className="flex flex-wrap gap-2">
        {operation.cancel ? <Button variant="ghost" className={AI_CONNECTION_CONTROL_CLASS} onClick={() => void act(operation, operation.cancel!)}>{t(operation.message.key === "settings.aiConnections.preparedKeyPending" ? "settings.aiConnections.discard" : "settings.aiConnections.cancel")}</Button> : null}
        {operation.retry ? <Button variant="outline" className={AI_CONNECTION_CONTROL_CLASS} onClick={() => void act(operation, operation.retry!)}>{t("settings.aiConnections.retry")}</Button> : null}
      </div>}
    </div>)}
    {currentFailure && !unique.has(semanticKey(currentFailure.owner, currentFailure.message.key))
      ? <InlineError>{message(currentFailure.message)}</InlineError> : null}
  </div>
}

export function AiConnectionActions({ entry, actions, onFocusFallback, compact = false, inline = false, iconOnly = false, primary = false, objectName, editImmediately = false, onClose }: {
  entry: CodevalancheConfiguredConnection
  /** The page's own name for the account (Codex, not "OpenAI Codex"), used by confirmations. */
  objectName?: string
  /** The page's one main action (the empty state's Add key or Sign in). */
  primary?: boolean
  actions: readonly AiConnectionsAction[]
  onFocusFallback: () => HTMLElement | null
  /** AI-urile tale's page (owner, 30 Oct 2026): the button and what it does, without the "applies" note. */
  compact?: boolean
  inline?: boolean
  iconOnly?: boolean
  /** Opens the single action's fields at once (the ✎ beside a name is already the click that asked for them). */
  editImmediately?: boolean
  /** Called when the fields are cancelled or an action succeeds; a failure stays here, with its notice. */
  onClose?: () => void
}) {
  const [editing, setEditing] = useState<AiConnectionsAction | null>(editImmediately && actions.length === 1 && actions[0]!.input !== "none" ? actions[0]! : null)
  const [confirming, setConfirming] = useState<AiConnectionsAction | null>(null)
  const actionScope = JSON.stringify([entry.connectionId, entry.driverId, entry.kind, entry.configurationRevision,
    entry.managedConfiguration?.revision, entry.profileId, entry.legacyConnectionId, entry.stateVector.activationId,
    entry.stateVector.credentialRef?.credentialId, entry.stateVector.credentialRef?.version])
  const [busyScope, setBusy] = useState<string | null>(null)
  const [noticeState, setNotice] = useState<{ scope: string; message: CodevalancheSettingsMessage } | null>(null)
  const busy = busyScope === actionScope
  const notice = noticeState?.scope === actionScope ? noticeState.message : null
  const generation = useRef(0)
  const scopeRef = useRef(actionScope)
  const busyRef = useRef<string | null>(null)
  if (scopeRef.current !== actionScope) { scopeRef.current = actionScope; generation.current++ }
  const runs = useRef(0)
  const connectionRef = useRef(entry.connectionId)
  connectionRef.current = entry.connectionId
  useEffect(() => () => { generation.current++; runs.current++ }, [])
  const available = actions.filter(action => action.connectionId === entry.connectionId)
  async function run(action: AiConnectionsAction, value = "", secret?: string) {
    if (scopeRef.current !== actionScope || busyRef.current === actionScope || action.connectionId !== entry.connectionId || !available.some(candidate => candidate === action || candidate.id === action.id && candidate.connectionId === entry.connectionId)) return
    const attempt = ++generation.current
    const ownRun = ++runs.current
    let succeeded = false
    busyRef.current = actionScope
    setBusy(actionScope); setEditing(null); setNotice(null)
    const publish = (reason: CodevalancheSettingsMessage) => setNotice({ scope: actionScope, message: reason })
    try {
      const result = await (action.input === "none" ? action.run() : action.input === "endpoint" ? action.run(value, secret) : action.run(value))
      if (generation.current !== attempt) {
        // A saved name changes the connection's revision, often before the answer arrives: the fields still close.
        // They stayed as a bare "Rename" button where the name and Delete had been.
        if (runs.current === ownRun && connectionRef.current === entry.connectionId
          && result.connectionId === entry.connectionId && result.state !== "failed") onClose?.()
        return
      }
      if (result.connectionId !== entry.connectionId || result.state === "failed") publish(result.connectionId === entry.connectionId && result.message ? result.message : { key: "settings.aiConnections.operationFailed" })
      else { succeeded = true; if (result.message) publish(result.message) }
    } catch {
      if (generation.current === attempt) publish({ key: "settings.aiConnections.operationFailed" })
    } finally {
      if (generation.current === attempt) { busyRef.current = null; setBusy(null); if (succeeded) onClose?.(); onFocusFallback()?.focus({ preventScroll: true }) }
    }
  }
  function begin(action: AiConnectionsAction) {
    if (action.connectionId !== entry.connectionId) return
    if (action.input === "none") void run(action)
    else setEditing(action)
  }
  return <div className={inline ? "flex flex-wrap items-center gap-1" : "space-y-4"}>
    {notice ? <InlineError>{message(notice)}</InlineError> : null}
    {busy ? <p role="status" className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.working")}</p>
      : editing && editing.input !== "none" ? <AiConnectionActionFields key={editing.id} action={editing} inlineName={editImmediately && editing.input === "label"} onSubmit={(value, secret) => void run(editing, value, secret)} onCancel={() => { setEditing(null); onClose?.(); onFocusFallback()?.focus() }} />
        : available.length ? available.map(action => <div key={action.id} className={inline ? "" : "space-y-2"}>
          {/* Delete is red and quiet; Sign out and the rest are secondary; the empty state's one way in is the main button. */}
          <Button variant={primary ? "default" : DANGER_ACTIONS.has(action.id) ? "danger-ghost" : iconOnly && action.id === "sign-out" ? "ghost" : "outline"}
            size={iconOnly && (REMOVE_ACTIONS.has(action.id) || action.id === "sign-out") ? "icon" : undefined}
            className={iconOnly && (REMOVE_ACTIONS.has(action.id) || action.id === "sign-out") ? "h-[max(var(--cv-control-lg),44px)] w-11 shrink-0 text-platform-body-lg cv-ai-type-caption sm:h-8 sm:w-8" : AI_CONNECTION_CONTROL_CLASS}
            aria-label={iconOnly && (REMOVE_ACTIONS.has(action.id) || action.id === "sign-out") ? message(action.label) : undefined}
            title={iconOnly && (REMOVE_ACTIONS.has(action.id) || action.id === "sign-out") ? message(action.label) : undefined}
            data-action-id={action.id} onClick={() => action.confirmation ? setConfirming(action) : begin(action)}>
            {REMOVE_ACTIONS.has(action.id) ? <Trash2 aria-hidden className="size-[var(--cv-icon)]" /> : iconOnly && action.id === "sign-out" ? <LogOut aria-hidden className="size-[var(--cv-icon)]" /> : null}
            {iconOnly && (REMOVE_ACTIONS.has(action.id) || action.id === "sign-out") ? null : message(action.label)}</Button>
          {!compact ? <p className={AI_CONNECTION_COPY_CLASS}>{t(action.applies === "now" ? "settings.aiConnections.applies.now" : "settings.aiConnections.applies.next_run")}</p> : null}
          {!inline && action.description ? <p className={AI_CONNECTION_COPY_CLASS}>{message(action.description)}</p>
            : action.purpose === "verify" ? action.verificationEffects?.includes("inference")
            ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.verifyEffects")}</p>
            : action.verificationEffects?.includes("network") ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.verifyCatalogEffects")}</p> : null
            : null}
        </div>) : null}
    <AiConnectionActionConfirmation action={confirming} objectName={objectName ?? entry.label} fallback={onFocusFallback}
      onClose={() => setConfirming(null)} onConfirm={() => { const action = confirming; setConfirming(null); if (action) begin(action) }} />
  </div>
}

/**
 * Owner, 30 Oct 2026 (approved mockup "AI-urile tale, varianta simplă"), redone
 * 8 Nov 2026 (mockup "Your AIs, refăcut"): one page per account. Its name
 * (renamed in place), how it connects and whether it works; Sign out and
 * Delete; its limits; its models; and "More" for the rest. An account that is
 * not connected shows no models, only the one way in. Checks the app makes on
 * its own and internal facts are not shown.
 */
export function AiConnectionDetails({ entry, display, actions, operations, modelsContent, limitsContent, cliContent, advancedContent, repairContent, connectionProofFetch, connectionProofRevision, onBack, focusHeading = true }: {
  entry: CodevalancheConfiguredConnection
  display: AiConnectionsDisplay
  actions: readonly AiConnectionsAction[]
  operations: readonly AiConnectionsOperation[]
  modelsContent?: ReactNode
  /** The account's own limits, shown above its models. */
  limitsContent?: ReactNode
  /** The AI's program on this PC: one quiet line under the name. */
  cliContent?: ReactNode
  /** Shown inside "More". */
  advancedContent?: ReactNode
  repairContent?: ReactNode
  connectionProofFetch?: typeof fetch
  connectionProofRevision?: string
  /** Only where the list is not beside the details (AI-urile tale shows them side by side). */
  onBack?: () => void
  /** False when the page is shown without being asked for (the first AI beside the list). */
  focusHeading?: boolean
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [renaming, setRenaming] = useState(false)
  const wasRenaming = useRef(false)
  // Saving or cancelling a rename returns focus to the name it changed, which only exists again once the fields close.
  useEffect(() => { if (wasRenaming.current && !renaming) heading.current?.focus({ preventScroll: true }); wasRenaming.current = renaming }, [renaming])
  const available = actions.filter(action => action.connectionId === entry.connectionId)
  const rename = available.find(action => action.id === "rename")
  const page = describeAiConnectionPage(entry, available)
  const header = [...page.primaries, ...(page.signOut ? [page.signOut] : []), ...(page.remove ? [page.remove] : [])]
  useEffect(() => { if (focusHeading) heading.current?.focus({ preventScroll: true }) }, [entry.connectionId, focusHeading])
  const title = aiConnectionTitle(entry, display)
  const subtitle = entry.kind === "api_key" ? t("settings.aiConnections.method.api_key") : display.methodLabel
  const more = page.more.map(action => action.id === "device-login" ? { ...action, description: { key: "settings.aiConnections.deviceLoginHint" } as const } : action)
  return <div className={SETTINGS_PAGE_CLASS} data-testid="ai-connection-details" data-connection-id={entry.connectionId}>
    {onBack ? <Button variant="ghost" className={AI_CONNECTION_CONTROL_CLASS} onClick={onBack}>{t("settings.aiConnections.back")}</Button> : null}
    <div className="space-y-4" data-testid="ai-connection-primary-status">
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1 space-y-1">
        {rename && renaming ? <AiConnectionActions entry={entry} actions={[rename]} compact editImmediately
          onClose={() => setRenaming(false)} onFocusFallback={() => heading.current} />
          : <div className="flex min-w-0 items-center gap-1">
            <h2 ref={heading} tabIndex={-1} className={SETTINGS_GROUP_TITLE_CLASS + " min-w-0 break-words"}>
              <ProviderOptionLabel provider={resolveCodevalancheProviderDriverAlias(entry.driverId)} agentId={entry.externalAgent?.agentId} label={<span className="block whitespace-normal break-words">{title}</span>} iconClassName="size-[var(--cv-icon)]" />
            </h2>
            {rename ? <Button variant="ghost" size="icon" className="h-[max(var(--cv-control-lg),44px)] w-11 shrink-0 text-platform-body-lg cv-ai-type-caption sm:h-8 sm:w-8" aria-label={message(rename.label)} title={message(rename.label)}
              onClick={() => setRenaming(true)}><Pencil aria-hidden className="size-[var(--cv-icon)]" /></Button> : null}
          </div>}
        <p className={AI_CONNECTION_COPY_CLASS + " flex flex-wrap items-center gap-x-2"}>
          {subtitle ? <span>{subtitle}</span> : null}
          <span className="inline-flex items-center gap-2" data-testid="ai-connection-state"><AiConnectionStatusDot entry={entry} />{aiConnectionStatus(entry, display.checking)}</span>
        </p>
        {cliContent}
      </div>
      {!renaming && header.length ? <div className="flex flex-wrap items-center justify-end gap-1" data-testid="ai-connection-header-actions">
        <AiConnectionActions entry={entry} actions={header} objectName={title} onFocusFallback={() => heading.current} compact inline iconOnly />
      </div> : null}
    </div>
    {repairContent}
    <AiConnectionProof key={connectionProofRevision} entry={entry} programInstalled={display.programInstalled} fetchImpl={connectionProofFetch} />
    {page.key && (page.key.replace || page.key.remove) ? <section className={SETTINGS_CARD_CLASS + " flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3"} data-testid="ai-connection-api-key">
      {/* Round 2 (#10): the saved key on one row: "…4f2a · added Nov 2", from the four characters kept when it was
          typed (never read back). A key saved before 9 Nov 2026 has none and says only Saved until it is replaced. */}
      <span className="min-w-0 flex-1">
        <span className="block text-platform-body-lg cv-ai-type-caption font-semibold text-[var(--cv-fg)]">{t("settings.aiConnections.apiKey")}</span>
        <span className={"block " + AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-api-key-hint">{entry.keyHint
          ? t("settings.aiConnections.keyHint", { lastFour: entry.keyHint.lastFour, date: formatCodevalancheSettingsDate(entry.keyHint.savedAt,
            { year: new Date(entry.keyHint.savedAt).getFullYear() !== new Date().getFullYear() }) })
          : t("settings.aiConnections.state.saved")}</span>
      </span>
      <AiConnectionActions entry={entry} objectName={title} onFocusFallback={() => heading.current} compact inline
        actions={[...(page.key.replace ? [{ ...page.key.replace, label: { key: "settings.providers.replace" } as const }] : []),
          ...(page.key.remove ? [{ ...page.key.remove, label: { key: "common.remove" } as const }] : [])]} />
    </section> : null}
    <AiConnectionOperations operations={operations.filter(operation => operation.connectionId === entry.connectionId)} />
    </div>
    {page.empty ? <section className={SETTINGS_CARD_CLASS + " p-4"} data-testid="ai-connection-empty" data-empty-reason={page.empty.reason}>
      {/* The page's own 16 px copy (phone law), not BlankSlate's smaller board type. */}
      <div className="space-y-3">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{t(page.empty.title, { name: title })}</h3>
        <p className={AI_CONNECTION_COPY_CLASS}>{t(page.empty.body, { name: title })}</p>
        {page.empty.action ? <AiConnectionActions entry={entry} actions={[page.empty.action]} objectName={title} onFocusFallback={() => heading.current} compact primary /> : null}
      </div>
    </section> : <>
      {limitsContent}
      <section className={SETTINGS_GROUP_CLASS}>
        {modelsContent ?? <><h3 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.modelsOptions")}</h3>
          <p className={AI_CONNECTION_COPY_CLASS}>{t(entry.kind === "api_key" || entry.kind === "local" ? "settings.aiConnections.modelExactRequired" : "settings.aiConnections.modelNativeDefaultUnavailable")}</p></>}
      </section>
    </>}
    {more.length || advancedContent ? <section className={SETTINGS_GROUP_CLASS} data-testid="ai-connection-advanced">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.aiConnections.more")}</h3>
      <div className="space-y-4">
        {more.length ? <AiConnectionActions entry={entry} actions={more} objectName={title} onFocusFallback={() => heading.current} compact /> : null}
        {advancedContent}
      </div>
    </section> : null}
  </div>
}
