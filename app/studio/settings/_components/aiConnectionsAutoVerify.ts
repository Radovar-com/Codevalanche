import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"

/** One check per saved key, configuration and activation: a new key or a new endpoint is checked again. */
export function aiConnectionsAutoVerifyKey(entry: CodevalancheConfiguredConnection): string {
  return JSON.stringify([entry.connectionId, entry.configurationRevision, entry.managedConfiguration?.revision ?? null, entry.stateVector.activationId,
    entry.stateVector.credentialRef?.credentialId ?? null, entry.stateVector.credentialRef?.version ?? null])
}

/**
 * Owner, 2 Nov 2026 (cloud test 1.1.10): Your AIs hides Verify because "the app
 * makes these checks on its own" -- but nothing made them. A key saved before a
 * restart, or left with "Verify later", stayed "Saved" for ever, a refused key
 * looked the same as a good one, and its models were the static list instead of
 * the account's. The page now checks each saved key it has not checked yet, with
 * the same model-list read Verify makes (no inference, not billable).
 */
export function listAiConnectionsAutoVerifyTargets(entries: readonly CodevalancheConfiguredConnection[], attempted: ReadonlySet<string>): CodevalancheConfiguredConnection[] {
  return entries.filter(entry => {
    const vector = entry.stateVector
    return entry.kind === "api_key" && entry.configurationRevision !== null
      && vector.freshness === "current" && vector.mutationState === "idle"
      && vector.configuration.freshness === "current" && vector.configuration.state === "saved"
      && vector.activationId !== null && vector.credentialRef !== null
      && vector.credential.saved.state === "saved" && vector.credential.loaded.state === "loaded"
      && vector.policy.state === "allowed" && (vector.probe.state === "untested" || vector.probe.state === "checking")
      && !attempted.has(aiConnectionsAutoVerifyKey(entry))
  })
}

/**
 * Owner, 4 Nov 2026: a Codex or Claude connection is signed in or it is not, as the CLI's own status says. Nothing made that
 * check on its own, so the row read "Not verified" until someone pressed Verify. The page now asks the CLI once per account
 * it has not asked yet, with the same read Verify makes.
 */
export function listAiConnectionsAutoObserveTargets(entries: readonly CodevalancheConfiguredConnection[], attempted: ReadonlySet<string>,
  canObserve: (entry: CodevalancheConfiguredConnection) => boolean): CodevalancheConfiguredConnection[] {
  return entries.filter(entry => {
    const vector = entry.stateVector
    const official = entry.kind === "managed_account" ? entry.harnessId === "codex" || entry.harnessId === "claude-code"
      : entry.kind === "native_account" && (entry.driverId === "codex" || entry.driverId === "anthropic-cli")
    return official && entry.managedConfiguration !== undefined && vector.mutationState === "idle"
      && (vector.auth.state === "unknown" || vector.auth.state === "pending")
      && vector.policy.state !== "disabled" && canObserve(entry) && !attempted.has(aiConnectionsAutoVerifyKey(entry))
  })
}

/**
 * 1.1.70 Astra #14: how long the page waits before asking for the connection
 * list again while it has none. After the first 12 quick tries it keeps asking,
 * more slowly, instead of stopping on "loading" for ever.
 */
const AI_CONNECTIONS_INVENTORY_QUICK_TRIES = 12
export function aiConnectionsInventoryRetryDelayMs(tries: number): number {
  return tries < AI_CONNECTIONS_INVENTORY_QUICK_TRIES ? 5_000 : 30_000
}
/** The list could not be read: the page says so instead of only "loading". */
export function aiConnectionsInventoryUnreadable(input: { hasInventory: boolean; reportedError: boolean; tries: number }): boolean {
  return !input.hasInventory && (input.reportedError || input.tries >= AI_CONNECTIONS_INVENTORY_QUICK_TRIES)
}
