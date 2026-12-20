"use client"

import { useEffect, useState } from "react"

import {
  CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR,
  type CodevalancheComposerFollowUpBehavior,
  type CodevalancheComposerFollowUpCapability,
} from "@/lib/ai/codevalancheComposerFollowUpContract"
import {
  resolveCodevalancheComposerFollowUpCapabilityForHarness,
} from "@/lib/ai/codevalancheHarnessRegistry"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { normalizeCodevalancheDesktopComposerSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import {
  createCodevalancheDesktopSettingsReader,
  CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"

/**
 * The stored follow-up preference, met with what the ACTIVE harness can
 * actually do.
 *
 * WHY IT RE-READS ON A WINDOW EVENT. Settings live in a different React tree
 * (the Settings dialog), so a preference saved there has to reach the composer
 * without an app restart. The dialog already dispatches
 * `codevalanche-desktop-settings-changed` for exactly this; subscribing costs
 * one listener and removes a whole class of "I changed it and nothing
 * happened" reports.
 *
 * WHY THE HARNESS IS PART OF THE ANSWER. The preference is global and the
 * capability is per-harness, so "Steer" can be the stored choice on a run that
 * cannot steer. Resolving here means the composer shows the TRUE outcome for
 * the message about to be sent, rather than echoing a setting.
 */
export function useCodevalancheComposerFollowUpBehavior(
  harnessId: string | null | undefined,
): CodevalancheComposerFollowUpCapability {
  // Seeded from the PRODUCT default ("steer" — owner decision 2026-09-02), not
  // from the conservative-looking "queue". Settings load is asynchronous
  // (`fetchCodevalancheDesktopSettings`, itself part of the same cold-boot
  // desktop-settings read the Local AI panel's own slow-load defect shares),
  // and a run can reach `isRunningAgent: true` before it resolves — a fast
  // local run in particular, which fails or finishes in single-digit seconds.
  // Seeding "queue" made every such run show "Queued — your next message is
  // held..." for its entire lifetime on a harness (Claude Code) that steers
  // by declaration, because `resolveCodevalancheComposerFollowUpCapability`
  // forces `effectiveBehavior: "queue"` whenever `preference !== "steer"`,
  // with no way to tell "the user chose queue" apart from "the setting has
  // not loaded yet". Seeding the documented default removes that false
  // negative; the effect below still overwrites it with whatever the user
  // actually saved, the moment that read resolves.
  const [preference, setPreference] =
    useState<CodevalancheComposerFollowUpBehavior>(CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR)

  useEffect(() => {
    const reader = createCodevalancheDesktopSettingsReader({
      read: () => fetchCodevalancheDesktopSettings(),
      select: (result) => normalizeCodevalancheDesktopComposerSettings(result.settings.composer).followUpBehavior,
      publish: setPreference,
    })
    void reader.load()
    const handleChanged = (event: Event) => reader.handleChanged(event)
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, handleChanged)
    return () => {
      reader.cancel()
      window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, handleChanged)
    }
  }, [])

  return resolveCodevalancheComposerFollowUpCapabilityForHarness(harnessId, preference)
}
