"use client"

import {
  fetchCodevalancheDesktopSettings,
  saveCodevalancheDesktopSettings,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import type { CodevalancheDesktopSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import {
  createDefaultCodevalancheOnboardingSettings,
  readCodevalancheOnboardingSettings,
  type CodevalancheOnboardingSettings,
} from "@/lib/desktop/onboarding/codevalancheOnboardingSettings"
import { CODEVALANCHE_ONBOARDING_WRITE_QUEUE } from "@/lib/desktop/onboarding/codevalancheOnboardingWriteQueue"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { getCodevalancheSessionSnapshot } from "@/lib/codevalanche/session/codevalancheSessionStore.ts"

/**
 * Reading and writing the onboarding record through the canonical settings API.
 *
 * WHY EVERY WRITE RE-READS FIRST. `saveCodevalancheDesktopSettings` sends the WHOLE
 * settings document. A walk that held a snapshot from when it opened and saved
 * that would silently revert anything the user changed in Settings while the
 * overlay was up — an API key, a provider order, a notification rule. So each
 * mutation is read-modify-write against a fresh snapshot, and the mutator
 * receives only the settings it is about to change. Same discipline the
 * settings dialog itself follows, for the same reason.
 *
 * WHY A FAILED WRITE IS RETURNED RATHER THAN THROWN. The walk must survive a
 * read-only settings authority: someone whose settings file is locked should
 * still be able to read the privacy disclosure and connect a harness. So a
 * failed persist comes back as `{ ok: false, error }` and the surface says the
 * record could not be saved — it does not tear down the walk.
 */

export type CodevalancheOnboardingPersistResult = {
  readonly ok: boolean
  readonly onboarding: CodevalancheOnboardingSettings
  readonly error: string | null
}

export type CodevalancheOnboardingRecordFreshness = "observed" | "stale" | "unavailable"

type LastConfirmedRecord = {
  readonly sessionKey: string
  readonly onboarding: CodevalancheOnboardingSettings
  readonly observedAt: string
}

// A transient gateway failure must not turn a known acknowledgement into an
// apparent reset. This is display-only memory, never a settings write or an
// authority grant, and it cannot cross an A→B→A session-generation change.
let lastConfirmedRecord: LastConfirmedRecord | null = null

function activeSessionKey(): string {
  const snapshot = getCodevalancheSessionSnapshot()
  const session = snapshot.session
  return JSON.stringify([snapshot.sessionGeneration, session?.tenantId ?? null, session?.userId ?? null])
}

function lastConfirmedForCurrentSession(): LastConfirmedRecord | null {
  const sessionKey = activeSessionKey()
  if (!getCodevalancheSessionSnapshot().session || lastConfirmedRecord?.sessionKey !== sessionKey) {
    lastConfirmedRecord = null
    return null
  }
  return lastConfirmedRecord
}

/** A previously confirmed display snapshot, never a substitute for write authority. */
export function readLastConfirmedCodevalancheOnboardingRecord(): {
  readonly onboarding: CodevalancheOnboardingSettings
  readonly observedAt: string
} | null {
  const confirmed = lastConfirmedForCurrentSession()
  return confirmed ? { onboarding: confirmed.onboarding, observedAt: confirmed.observedAt } : null
}

function rememberConfirmedRecord(
  sessionKey: string,
  onboarding: CodevalancheOnboardingSettings,
  observedAt: string,
): void {
  if (activeSessionKey() !== sessionKey) return
  lastConfirmedRecord = getCodevalancheSessionSnapshot().session
    ? { sessionKey, onboarding, observedAt }
    : null
}

export async function loadCodevalancheOnboardingRecord(): Promise<{
  readonly ok: boolean
  readonly onboarding: CodevalancheOnboardingSettings
  readonly freshness: CodevalancheOnboardingRecordFreshness
  readonly observedAt: string | null
  readonly settingsSource: "file" | "default"
  readonly error: string | null
}> {
  const sessionKey = activeSessionKey()
  const result = await fetchCodevalancheDesktopSettings()
  if (activeSessionKey() !== sessionKey) {
    return {
      ok: false,
      onboarding: createDefaultCodevalancheOnboardingSettings(),
      freshness: "unavailable",
      observedAt: null,
      settingsSource: "default",
      error: "settings_request_cancelled",
    }
  }
  const observedAt = result.ok ? new Date().toISOString() : null
  const confirmed = result.ok ? null : lastConfirmedForCurrentSession()
  const onboarding = result.ok
    ? readCodevalancheOnboardingSettings(result.settings)
    : confirmed?.onboarding ?? createDefaultCodevalancheOnboardingSettings()
  if (result.ok) rememberConfirmedRecord(sessionKey, onboarding, observedAt!)
  return {
    ok: result.ok,
    onboarding,
    freshness: result.ok ? "observed" : confirmed ? "stale" : "unavailable",
    observedAt: observedAt ?? confirmed?.observedAt ?? null,
    settingsSource: result.source,
    error: result.error,
  }
}

/**
 * Serialised through the shared write queue.
 *
 * The GET and the PUT are one indivisible operation: the PUT sends the whole
 * settings document, so a second mutation that reads its snapshot between them
 * writes back a document that predates the first - silently, with both requests
 * answering `ok: true`. The end-to-end journey caught exactly that, as a
 * permission level the UI showed and the server did not have.
 */
export async function mutateCodevalancheOnboardingRecord(
  mutate: (settings: CodevalancheDesktopSettings) => CodevalancheDesktopSettings,
): Promise<CodevalancheOnboardingPersistResult> {
  const sessionKey = activeSessionKey()
  return CODEVALANCHE_ONBOARDING_WRITE_QUEUE.run(() => mutateCodevalancheOnboardingRecordUnqueued(mutate, sessionKey))
}

async function mutateCodevalancheOnboardingRecordUnqueued(
  mutate: (settings: CodevalancheDesktopSettings) => CodevalancheDesktopSettings,
  sessionKey: string,
): Promise<CodevalancheOnboardingPersistResult> {
  if (activeSessionKey() !== sessionKey) return cancelledPersistResult()
  const current = await fetchCodevalancheDesktopSettings()
  if (activeSessionKey() !== sessionKey) return cancelledPersistResult()
  if (!current.ok) {
    const confirmed = lastConfirmedForCurrentSession()
    return {
      ok: false,
      onboarding: confirmed?.onboarding ?? createDefaultCodevalancheOnboardingSettings(),
      error: current.error ?? studioT("studio.remaining.onboarding.settingsReadFailed"),
    }
  }
  const currentOnboarding = readCodevalancheOnboardingSettings(current.settings)
  rememberConfirmedRecord(sessionKey, currentOnboarding, new Date().toISOString())
  if (!current.writable) {
    // Explicit rather than optimistic: a settings file Codevalanche cannot write is
    // a state the user is entitled to know about BEFORE they spend nine steps
    // on a walk whose answers will not survive a restart.
    return {
      ok: false,
      onboarding: currentOnboarding,
      error: studioT("studio.remaining.onboarding.settingsNotWritable"),
    }
  }
  const nextSettings = mutate(current.settings)
  if (activeSessionKey() !== sessionKey) return cancelledPersistResult()
  const saved = await saveCodevalancheDesktopSettings(nextSettings, undefined, { expectedRevision: current.revision })
  if (activeSessionKey() !== sessionKey) return cancelledPersistResult()
  const onboarding = saved.ok ? readCodevalancheOnboardingSettings(saved.settings) : currentOnboarding
  if (saved.ok) rememberConfirmedRecord(sessionKey, onboarding, new Date().toISOString())
  return {
    ok: saved.ok,
    onboarding,
    error: saved.ok ? null : saved.error ?? studioT("studio.remaining.onboarding.recordSaveFailed"),
  }
}

function cancelledPersistResult(): CodevalancheOnboardingPersistResult {
  return { ok: false, onboarding: createDefaultCodevalancheOnboardingSettings(), error: "settings_request_cancelled" }
}
