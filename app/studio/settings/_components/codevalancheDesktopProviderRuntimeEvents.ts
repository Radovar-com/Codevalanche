export const CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT = "codevalanche-desktop-provider-runtime-changed"

/**
 * The detail on a `codevalanche-desktop-settings-changed` event.
 *
 * `providerRuntimeChanged` marks the companion event below: the second half of
 * ONE provider-runtime publish, not a second thing that happened. A subscriber
 * that also listens to `provider-runtime-changed` has already done its work by
 * the time this arrives and must skip it - that is the whole purpose of the
 * flag. Every other subscriber ignores the detail and is unaffected.
 */
type CodevalancheDesktopSettingsChangedDetail = {
  readonly modelAuthorityChanged?: boolean
  readonly providerRuntimeChanged?: boolean
}

/**
 * The detail on a `provider-runtime-changed` event. `cliAutoUpdated` marks a
 * publish caused only by an automatic CLI update: no account, key or connection
 * changed, so the composer refreshes its model list behind the one it shows
 * instead of retiring its model authority (T02, probe 1.1.85.2).
 */
export type CodevalancheDesktopProviderRuntimeChangedDetail = {
  readonly cliAutoUpdated?: boolean
}

export function publishCodevalancheDesktopProviderRuntimeChanged(
  target: EventTarget = window,
  detail?: CodevalancheDesktopProviderRuntimeChangedDetail,
): void {
  target.dispatchEvent(detail
    ? new CustomEvent<CodevalancheDesktopProviderRuntimeChangedDetail>(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, { detail })
    : new Event(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT))
  // A provider signing in or out changes the settings-derived surfaces too
  // (the AI Providers panel, the account menu, the preference readers), and
  // those listen to the settings-changed event. Publishing both is what makes a
  // browser login show up without a manual refresh or an app restart (owner,
  // 2026-09-02).
  //
  // But the composer's model-list reloader listens to BOTH, so one sign-in cost
  // it two invalidations and two fresh model loads - the first discarded as
  // stale (the owner's two 401s 13 ms apart, 2026-09-10T20:18:42). The detail
  // below names this event as that publish's companion so a both-listener can
  // skip it, while every other subscriber still receives it unchanged.
  target.dispatchEvent(new CustomEvent<CodevalancheDesktopSettingsChangedDetail>(
    "codevalanche-desktop-settings-changed",
    { detail: { providerRuntimeChanged: true } },
  ))
}

/**
 * Automatic CLI updates (owner, 10 Oct 2026) are invisible while they happen;
 * Settings says afterwards, quietly, on the CLI's own row. Page-lifetime on
 * purpose: each desktop launch starts a fresh renderer origin, and after a
 * restart the row's version already says it. (The version a person reverted
 * away from is a preference, not this note: it lives in the settings file.)
 */
type CodevalancheDesktopCliAutoUpdateRecords = Record<string, { readonly version: string; readonly atMs: number }>
const cliAutoUpdateRecordsKey = Symbol.for("codevalanche.desktop.cli-auto-update-records.v1")
function cliAutoUpdateRecords(): CodevalancheDesktopCliAutoUpdateRecords {
  const holder = globalThis as typeof globalThis & { [cliAutoUpdateRecordsKey]?: CodevalancheDesktopCliAutoUpdateRecords }
  return holder[cliAutoUpdateRecordsKey] ??= {}
}

export function readCodevalancheDesktopCliAutoUpdates(): Readonly<CodevalancheDesktopCliAutoUpdateRecords> {
  return { ...cliAutoUpdateRecords() }
}

/**
 * An automatic update landed: remember it for the row, then publish the runtime
 * change. Every subscriber refreshes as after a Settings click; the composer's
 * model list refreshes behind the one it shows (it lands at any moment, also in
 * the middle of a turn).
 */
export function publishCodevalancheDesktopCliAutoUpdated(
  update: { readonly cliId: string; readonly version: string; readonly atMs?: number },
  target: EventTarget = window,
): void {
  cliAutoUpdateRecords()[update.cliId] = { version: update.version, atMs: update.atMs ?? Date.now() }
  forgetCodevalancheDesktopCliAutoUpdateFailure(update.cliId, target)
  publishCodevalancheDesktopProviderRuntimeChanged(target, { cliAutoUpdated: true })
}

/** The person changed this CLI's version themselves: the note no longer describes it. */
export function forgetCodevalancheDesktopCliAutoUpdate(cliId: string): void {
  delete cliAutoUpdateRecords()[cliId]
}

/**
 * #151 (12 Oct 2026): the automatic update of a CLI that keeps failing, for
 * that CLI's Settings row. Page-lifetime like the note above, and published
 * on its own event: a failure changes no runtime, so it must not cost the
 * inventory and model reloads a provider-runtime publish triggers.
 */
const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILED_EVENT = "codevalanche-desktop-cli-auto-update-failed"
/** From the second failure of the same version in a row, the row says so. */
export const CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILURE_NOTICE_AFTER = 2
export type CodevalancheDesktopCliAutoUpdateFailureRecord = {
  readonly target: string
  readonly code: string
  readonly count: number
  readonly retryAtMs: number
}
type CodevalancheDesktopCliAutoUpdateFailureRecords = Record<string, CodevalancheDesktopCliAutoUpdateFailureRecord>
const cliAutoUpdateFailureRecordsKey = Symbol.for("codevalanche.desktop.cli-auto-update-failures.v1")
function cliAutoUpdateFailureRecords(): CodevalancheDesktopCliAutoUpdateFailureRecords {
  const holder = globalThis as typeof globalThis & { [cliAutoUpdateFailureRecordsKey]?: CodevalancheDesktopCliAutoUpdateFailureRecords }
  return holder[cliAutoUpdateFailureRecordsKey] ??= {}
}

export function readCodevalancheDesktopCliAutoUpdateFailures(): Readonly<CodevalancheDesktopCliAutoUpdateFailureRecords> {
  return { ...cliAutoUpdateFailureRecords() }
}

export function publishCodevalancheDesktopCliAutoUpdateFailed(
  failure: { readonly cliId: string } & CodevalancheDesktopCliAutoUpdateFailureRecord,
  target: EventTarget = window,
): void {
  const { cliId, ...record } = failure
  cliAutoUpdateFailureRecords()[cliId] = record
  target.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILED_EVENT))
}

/** The CLI reached a version since (automatically or by a click): the failure no longer applies. */
export function forgetCodevalancheDesktopCliAutoUpdateFailure(cliId: string, target: EventTarget = window): void {
  const records = cliAutoUpdateFailureRecords()
  if (!Object.hasOwn(records, cliId)) return
  delete records[cliId]
  target.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILED_EVENT))
}

export function subscribeCodevalancheDesktopCliAutoUpdateFailures(
  listener: () => void,
  target: EventTarget = window,
): () => void {
  target.addEventListener(CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILED_EVENT, listener)
  return () => target.removeEventListener(CODEVALANCHE_DESKTOP_CLI_AUTO_UPDATE_FAILED_EVENT, listener)
}

export function subscribeCodevalancheDesktopProviderRuntimeChanged(
  listener: () => void,
  target: EventTarget = window,
): () => void {
  target.addEventListener(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, listener)
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    target.removeEventListener(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, listener)
  }
}

/**
 * The ONE place a BYOK API-key save/remove (OpenAI, Gemini, Z.ai, Moonshot,
 * Grok, DeepSeek, Anthropic's key mode...) turns into (1) a settings PUT and
 * (2) the runtime-changed publish the model picker listens for.
 *
 * Extracted out of `AiProviderFamiliesSection.tsx`'s closure so the "must
 * publish on success, must not publish on failure" contract is unit-testable
 * without a DOM: this repo's component tests only render statically
 * (`renderToStaticMarkup`), which never runs an event handler.
 *
 * Before this function existed, the connection row saved the key and the
 * provider row (enabling it, attaching its secretRef) and stopped there. The
 * Anthropic subscription and Codex account flows already published on their
 * own sign-in/out actions; this was the one connection kind that never did,
 * so the Composer model list (subscribed to this same event in
 * AgentChatContainer) kept serving its pre-connection snapshot until
 * something UNRELATED happened to refetch it.
 */
export async function applyCodevalancheDesktopApiKeyChange(input: {
  readonly configured: boolean
  readonly secretProviderId: string | null
  readonly hasRow: boolean
  readonly saveProviderRow: (configured: boolean) => Promise<void>
  readonly refreshApiKeyRefs: () => Promise<void> | void
  readonly publish?: () => void
}): Promise<void> {
  if (!input.hasRow || !input.secretProviderId) {
    await input.refreshApiKeyRefs()
    return
  }
  try {
    await input.saveProviderRow(input.configured)
  } finally {
    await input.refreshApiKeyRefs()
  }
  // Reached only on a successful save: `finally` re-throws a `saveProviderRow`
  // rejection before this line, and the publish must never claim a
  // connection changed when the write that was supposed to change it failed.
  ;(input.publish ?? publishCodevalancheDesktopProviderRuntimeChanged)()
}
