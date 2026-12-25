import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import type { AiConnectionsAction } from "./aiConnectionsUiContracts.ts"

/**
 * What one connection's page offers, decided from facts the page already has
 * (Your AIs redesign, owner 8 Nov 2026, approved mockup). Pure: it reads the
 * connection state, it never decides it.
 *
 * - Not connected (key missing or refused, signed out, sign-in expired): no
 *   limits and no models, one empty state with the one way in.
 * - Connected: Sign out (secondary) and Delete (red, ghost). Reconnect only
 *   when the connection is broken, never beside a normal sign-in.
 * - Everything else the account can do lives under More.
 * - A key (round 2, 9 Nov 2026, #10): one "API key" row with Replace and
 *   Remove beside it, never under More.
 */
type AiConnectionEmptyReason = "missing_key" | "refused_key" | "signed_out" | "expired"
type AiConnectionEmptyState = Readonly<{
  reason: AiConnectionEmptyReason
  title: CodevalancheSettingsTranslationKey
  body: CodevalancheSettingsTranslationKey
  /** The existing add-key or sign-in action, relabelled for this state; null when the page cannot start it. */
  action: AiConnectionsAction | null
}>
export type AiConnectionPage = Readonly<{
  empty: AiConnectionEmptyState | null
  /** Shown in the header before Sign out: a half-saved key's two ways out, Enable, or Reconnect when broken. */
  primaries: readonly AiConnectionsAction[]
  signOut: AiConnectionsAction | null
  remove: AiConnectionsAction | null
  /** The saved key's row: Replace (unless the empty state already offers it) and Remove. Null without a saved key. */
  key: Readonly<{ replace: AiConnectionsAction | null; remove: AiConnectionsAction | null }> | null
  /** Under More. */
  more: readonly AiConnectionsAction[]
}>

/** Checks the app makes on its own and settings that left the page. */
const HIDDEN: ReadonlySet<string> = new Set(["verify", "refresh-account", "refresh-models", "disable", "rename", "probe"])
const REMOVE: ReadonlySet<string> = new Set(["delete", "detach"])

const EMPTY: Readonly<Record<AiConnectionEmptyReason, { title: CodevalancheSettingsTranslationKey; body: CodevalancheSettingsTranslationKey; label: CodevalancheSettingsTranslationKey }>> = {
  missing_key: { title: "settings.aiConnections.emptyKeyTitle", body: "settings.aiConnections.emptyKeyBody", label: "settings.aiConnections.addKey" },
  refused_key: { title: "settings.aiConnections.emptyRefusedKeyTitle", body: "settings.aiConnections.emptyRefusedKeyBody", label: "settings.aiConnections.replaceKey" },
  signed_out: { title: "settings.aiConnections.emptySignInTitle", body: "settings.aiConnections.emptySignInBody", label: "settings.aiConnections.signIn" },
  expired: { title: "settings.aiConnections.emptyExpiredTitle", body: "settings.aiConnections.emptyExpiredBody", label: "settings.aiConnections.reconnect" },
}

/**
 * Bug 13 (5 Dec 2026, 1.1.78.2): Sign out turns a subscription's new runs off,
 * the page does not observe a connection whose runs are off, so its sign-in
 * stayed "Not observed" and the page offered only "Enable", never Sign in.
 * A subscription that is off and not signed in IS signed out.
 */
export function aiSubscriptionSignedOut(entry: CodevalancheConfiguredConnection): boolean {
  const vector = entry.stateVector
  return (entry.kind === "native_account" || entry.kind === "managed_account")
    && (vector.auth.state === "missing" || vector.policy.state === "disabled" && vector.auth.state !== "authenticated" && vector.auth.state !== "expired")
}

/**
 * Bug 13 addendum: while a connection is not established its model switches
 * are shown, keep their saved state and cannot be changed (they could be
 * turned off but never back on). A subscription is established once signed
 * in; a key once it is saved and not refused. Local models and agents always.
 */
export function aiConnectionModelsLocked(entry: CodevalancheConfiguredConnection): boolean {
  const vector = entry.stateVector
  if (entry.kind === "native_account" || entry.kind === "managed_account") return vector.auth.state !== "authenticated"
  if (entry.kind === "api_key") return vector.credentialRef === null || vector.credential.saved.state !== "saved" || vector.probe.state === "failed"
  return false
}

function aiConnectionEmptyReason(entry: CodevalancheConfiguredConnection): AiConnectionEmptyReason | null {
  const vector = entry.stateVector
  if (vector.mutationState !== "idle" || entry.kind === "local") return null
  if (entry.kind === "api_key") {
    if (vector.credentialRef === null || vector.credential.saved.state === "missing") return "missing_key"
    return vector.probe.state === "failed" ? "refused_key" : null
  }
  return aiSubscriptionSignedOut(entry) ? "signed_out" : vector.auth.state === "expired" ? "expired" : null
}

export function describeAiConnectionPage(entry: CodevalancheConfiguredConnection, actions: readonly AiConnectionsAction[]): AiConnectionPage {
  const available = actions.filter(action => action.connectionId === entry.connectionId)
  const find = (...ids: string[]) => ids.map(id => available.find(action => action.id === id)).find(Boolean) ?? null
  const vector = entry.stateVector
  const reason = aiConnectionEmptyReason(entry)
  const way = reason === null ? null : reason === "missing_key" || reason === "refused_key" ? find("replace-key") : find("reconnect", "authenticate")
  const copy = reason === null ? null : EMPTY[reason]
  const empty = reason && copy ? { reason, title: copy.title, body: copy.body, action: way ? { ...way, label: { key: copy.label } } : null } : null
  const broken = vector.probe.state === "failed" || vector.install.state === "failed"
    || find("reconnect")?.providerDisabled === true
  // Signing in re-enables a subscription. Adding or replacing a key leaves
  // the run policy alone, so keep its existing Enable action in the header.
  const primaries = (vector.mutationState !== "idle" ? [find("retry"), find("discard")]
    : vector.policy.state === "disabled" && (!empty || entry.kind === "api_key") ? [find("enable")]
      : !empty && entry.kind !== "api_key" && entry.kind !== "local" && broken ? [find("reconnect", "authenticate")] : [])
    .filter((action): action is AiConnectionsAction => action !== null)
  const signOut = empty ? null : find("sign-out")
  const remove = available.find(action => REMOVE.has(action.id)) ?? null
  const hasKey = entry.kind === "api_key" && vector.credentialRef !== null && vector.credential.saved.state === "saved"
  const key = hasKey ? { replace: way ? null : find("replace-key"), remove: find("clear-key") } : null
  const shown = new Set<AiConnectionsAction | null>([...primaries, way, signOut, remove, key?.replace ?? null, key?.remove ?? null])
  // Signing in with a code is for a PC whose browser does not open: offered only while the account needs signing in.
  // Signing in turns new runs back on, so a signed-out page offers no separate Enable.
  const more = available.filter(action => !shown.has(action) && !HIDDEN.has(action.id) && action.id !== "reconnect"
    && !(reason === "signed_out" && action.id === "enable") && action.id !== "authenticate" && action.id !== "sign-out"
    && (action.id !== "device-login" || reason === "signed_out" || reason === "expired"))
  return { empty, primaries, signOut, remove, key, more }
}
