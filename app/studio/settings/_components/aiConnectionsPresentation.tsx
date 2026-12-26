"use client"

import type { CodevalancheConfiguredConnection } from "@/lib/ai/codevalancheConfiguredConnections"
import { formatCodevalancheSettingsRelativeTime, translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { describeAiConnectionState } from "./aiConnectionStatePresentation"
import { aiSubscriptionSignedOut } from "./aiConnectionPageModel"
export { aiConnectionTitle } from "./aiConnectionStatePresentation"

export const AI_CONNECTION_CONTROL_CLASS = "min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] min-w-11 h-auto rounded-cv-control whitespace-normal break-words text-platform-body-lg cv-ai-type-caption"
export const AI_CONNECTION_COPY_CLASS = "text-platform-body-lg cv-ai-type-meta text-[var(--cv-fg-muted)] break-words"
export const AI_CONNECTION_FIELD_CLASS = "min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] text-platform-body-lg cv-ai-type-caption"
/** AI-urile tale's list beside the page: one short row per item, the shown page highlighted. */
export const AI_CONNECTION_NAV_ROW_CLASS = "flex min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] w-full min-w-0 flex-1 items-center gap-3 rounded-cv-control px-2 py-2 text-start text-platform-body-lg cv-ai-type-caption aria-[current=page]:bg-[var(--cv-surface-selected)]"


export function aiConnectionNeedsAttention(entry: CodevalancheConfiguredConnection) {
  const vector = entry.stateVector
  return vector.mutationState !== "idle" || vector.configuration.state === "invalid"
    || vector.install.state === "absent" || vector.auth.state === "missing" || vector.auth.state === "expired"
    || vector.credential.saved.state === "missing" && entry.kind === "api_key"
    || vector.policy.state !== "allowed" && vector.policy.state !== "unknown"
}

/** An API key is connected only on its own current, credential-bound receipt. */
export function aiConnectionConfirmed(entry: CodevalancheConfiguredConnection) {
  const vector = entry.stateVector
  // A local server has no account: it works while it answers with its models.
  if (entry.kind === "local" && vector.catalog.state === "discovered") return true
  if (entry.kind !== "api_key") return vector.probe.state === "verified" || vector.auth.state === "authenticated"
  const context = entry.verification?.descriptiveVerificationContext
  // A label or a healthy peer cannot attest a key. Its own current receipt
  // must still name this exact configuration, activation and credential version.
  return vector.mutationState === "idle" && vector.credential.saved.state === "saved" && vector.credentialRef !== null && vector.activationId !== null
    && (vector.probe.state === "verified" && vector.probe.freshness === "current" || vector.auth.state === "authenticated" && vector.auth.freshness === "current")
    && entry.verification?.receipt.state === "verified" && context?.connectionId === entry.connectionId && context.providerId === entry.driverId
    && context.configRevision === entry.configurationRevision && context.configRevision === vector.configRevision && context.activationId === vector.activationId
    && context.credentialRef?.credentialId === vector.credentialRef.credentialId && context.credentialRef.version === vector.credentialRef.version
}

/**
 * `checking`: the page's first reading of this account's sign-in is still under way (1.1.69.7 live:
 * "Not observed" stood for seconds on open). A check the engine reports itself (`pending`) reads the same.
 * Once the reading is over, an account still unknown is "Not observed" as before.
 */
export function aiConnectionStatus(entry: CodevalancheConfiguredConnection, checking = false) {
  if (entry.kind === "api_key") return t(aiConnectionConfirmed(entry)
    ? "settings.aiConnections.simpleState.connected" : "settings.aiConnections.family.notConnected")
  // "Not signed in" was said of LM Studio and vLLM too, which nobody signs in to.
  if (entry.kind === "local") return t(aiConnectionConfirmed(entry)
    ? "settings.aiConnections.simpleState.connected" : "settings.aiConnections.family.notConnected")
  const vector = entry.stateVector
  if (vector.auth.state === "authenticated") return t("settings.aiConnections.simpleState.signedIn")
  if (vector.auth.state === "expired" || aiSubscriptionSignedOut(entry)) return t("settings.aiConnections.simpleState.notSignedIn")
  // A check in progress, a timeout or a version pin cannot turn installation
  // evidence into a connectivity fault. The operation owns its separate reason.
  const unobservedNativeAuth = (entry.kind === "native_account" || entry.kind === "managed_account")
    && (vector.auth.state === "unknown" || vector.auth.state === "pending")
  return t(["installed", "update_available", "incompatible"].includes(vector.install.state)
    || entry.kind === "external_agent" && aiConnectionConfirmed(entry)
    ? "settings.aiConnections.simpleState.installed" : unobservedNativeAuth
      ? checking || vector.auth.state === "pending" ? "settings.aiConnections.state.checking" : "settings.aiConnections.state.unknown"
      : "settings.aiConnections.simpleState.notSignedIn")
}

/** The one dot beside a connection's name: green when it works, amber when it needs the person, grey while unconfirmed. */
export function AiConnectionStatusDot({ entry }: { entry: CodevalancheConfiguredConnection }) {
  const tone = aiConnectionNeedsAttention(entry) ? "bg-[var(--cv-warning)]" : aiConnectionConfirmed(entry) ? "bg-[var(--cv-success)]" : "bg-[var(--cv-fg-muted)]"
  return <span aria-hidden className={"inline-block h-2 w-2 shrink-0 rounded-cv-pill " + tone} />
}

export function AiConnectionState({ entry, advanced = false }: { entry: CodevalancheConfiguredConnection; advanced?: boolean }) {
  const vector = entry.stateVector
  const view = describeAiConnectionState(entry)
  return <div className="space-y-3" data-testid={advanced ? "ai-connection-advanced-state" : "ai-connection-state"}>
    {!advanced ? <p className={AI_CONNECTION_COPY_CLASS}>{aiConnectionStatus(entry)}</p> : null}
    {advanced && view.savedUntested
      ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.savedUntested")}</p> : null}
    {advanced ? <dl className="space-y-3">
      {view.axes.map(axis => <div key={axis.labelKey} className="flex min-w-0 flex-col gap-1 sm:flex-row sm:justify-between sm:gap-3">
        <dt className={SETTINGS_ROW_LABEL_CLASS}>{t(axis.labelKey)}</dt>
        <dd className={AI_CONNECTION_COPY_CLASS}>
          {t(axis.stateKey)}
        </dd>
      </div>)}
    </dl> : null}
    {advanced && view.facetKey ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.verificationFacet", {
      facet: t(view.facetKey),
    })}</p> : null}
    {advanced ? <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.observed", { time: formatCodevalancheSettingsRelativeTime(vector.observedAt) })}</p> : null}
  </div>
}
