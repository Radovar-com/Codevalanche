"use client"

import { useCallback, useEffect, useState } from "react"

import {
  applyCodevalancheDesktopSettingsRestorePlan,
  buildCodevalancheDesktopSettingsRestorePlan,
  readCodevalancheDesktopSettingsDefaultsEvidence,
  type CodevalancheDesktopSettingsRestorePlan,
  type CodevalancheDesktopSettingsRestoreScope,
  type CodevalancheDesktopSettingsRestoreSection,
} from "@/lib/desktop/codevalancheDesktopSettingsRestoreDefaults"
import type { CodevalancheDesktopSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime"
import { resetCodevalancheKeymap, useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime"
import { useCodevalancheStudioActivitySettings } from "@/app/studio/_components/codevalancheStudioActivitySettings"
import { CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS } from "@/lib/ui/activity-inbox-preferences"
import {
  CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT,
  normalizeCodevalancheDesktopImportAutosyncResponse,
  normalizeCodevalancheDesktopImportStatusPayload,
  readImportOverview,
} from "./codevalancheDesktopImportSectionModel.ts"
import { CodevalancheDesktopSettingsRestoreDefaultsCard } from "./CodevalancheDesktopSettingsRestoreDefaultsCard"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { presentCodevalancheFailure } from "@/lib/agent/codevalancheUserFacingFailure" // #191
import type { CodevalancheSettingsFailureNotice } from "./CodevalancheDesktopSettingsAtoms"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"

/**
 * Binds the restore-defaults model to the places a Codevalanche preference
 * actually lives: the settings file behind the desktop settings API (which
 * holds every Voice preference since 2026-09-23), this machine's appearance
 * store, its keymap store, the import service's background-sync toggle, and
 * the Activity overlay's own visibility document.
 *
 * The model does the deciding and the refusing. This file only reads the
 * current values, hands them over as one scope, and writes back whichever
 * stores the applied plan reports as affected — it never writes a store the
 * plan did not name, so a section that owns nothing in `localStorage` cannot
 * touch `localStorage` by being rendered.
 */
export function CodevalancheDesktopSettingsRestoreDefaultsSection(input: {
  readonly section: CodevalancheDesktopSettingsRestoreSection
  /** Null while settings are still loading; the card renders blocked. */
  readonly settings: CodevalancheDesktopSettings | null
  readonly canSaveSettings: boolean
  readonly settingsBlockedReason?: string | null
  readonly onSettingsRestore: (next: CodevalancheDesktopSettings) => Promise<boolean> | void
}) {
  const appearance = useCodevalancheAppearance()
  const keymap = useCodevalancheKeymap()
  // The same hook the overlay and the Activity Inbox section use, so a restore
  // writes the one document instead of a copy of it.
  const activityInbox = useCodevalancheStudioActivitySettings()
  const [importAutosyncEnabled, setImportAutosyncEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState<CodevalancheSettingsFailureNotice | null>(null)

  // Only the Import section needs this, and only while it is open. Asking the
  // import service for its state from every other section would be a poll the
  // user never asked for, on a screen that would not show the answer.
  useEffect(() => {
    if (input.section !== "import") return
    let active = true
    void (async () => {
      try {
        const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT, { cache: "no-store" })
        const normalized = normalizeCodevalancheDesktopImportStatusPayload((await readImportOverview(response, "ImportStatus"))?.data)
        if (!active) return
        // Left null on refusal on purpose: the model turns an unread toggle into
        // a stated "cannot compare yet" rather than a restore to a guessed value.
        setImportAutosyncEnabled(normalized.ok ? normalized.status.autosyncEnabled : null)
      } catch {
        if (active) setImportAutosyncEnabled(null)
      }
    })()
    return () => {
      active = false
    }
  }, [input.section])

  const scope: CodevalancheDesktopSettingsRestoreScope | null = input.settings
    ? {
        desktopSettings: input.settings,
        appearance: appearance.state,
        shortcuts: keymap,
        import: { autosyncEnabled: importAutosyncEnabled },
        activityInbox: activityInbox.preferences,
      }
    : null

  const evidence = readCodevalancheDesktopSettingsDefaultsEvidence()
  const plan: CodevalancheDesktopSettingsRestorePlan = scope
    ? buildCodevalancheDesktopSettingsRestorePlan({ section: input.section, scope, evidence })
    : {
        section: input.section,
        ownership: "keys",
        noKeysReason: null,
        changes: [],
        alreadyDefault: [],
        unresolved: [],
        canRestore: false,
        disabledReason: settingsT("settings.restore.codevalancheIsStillReadingThisDeviceSSettings"),
        affectedStores: [],
      }

  const restore = useCallback(async (confirmed: CodevalancheDesktopSettingsRestorePlan) => {
    if (!scope) return
    setBusy(true)
    setErrorMessage(null)
    try {
      const applied = applyCodevalancheDesktopSettingsRestorePlan({ scope, plan: confirmed, evidence })
      if (!applied.ok) {
        // A refusal is a bug in a key's `write`, not a user error. Say which
        // path escaped rather than a generic failure the user cannot report.
        setErrorMessage(
          settingsT("settings.restore.codevalancheRefusedThisRestoreBecauseItWouldHave", { join: applied.violations.join(", ") }),
        )
        return
      }
      const next = applied.scope
      const stores = new Set(confirmed.affectedStores)

      if (stores.has("shortcuts") && !await resetCodevalancheKeymap()) {
        setErrorMessage(settingsT("settings.restore.codevalancheCouldNotRestoreTheseDefaults"))
        return
      }
      if (stores.has("appearance")) {
        appearance.updateState(() => next.appearance)
      }
      if (stores.has("import") && next.import.autosyncEnabled !== null) {
        const response = await requestCodevalancheRoute(CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: next.import.autosyncEnabled }),
          cache: "no-store",
        })
        const normalized = normalizeCodevalancheDesktopImportAutosyncResponse(await response.json(), next.import.autosyncEnabled)
        if (!normalized.ok) {
          setErrorMessage(presentCodevalancheFailure(normalized.error, settingsT("settings.restore.codevalancheCouldNotRestoreTheseDefaults")))
          return
        }
        setImportAutosyncEnabled(normalized.enabled)
      }
      if (stores.has("activityInbox")) {
        // Written module by module through the same setter the switches use, so
        // the write path a restore takes is the write path a click takes — one
        // document, one published event, one open overlay that re-renders.
        if (next.activityInbox.panelDefaultOpen !== scope.activityInbox.panelDefaultOpen) {
          activityInbox.setPanelDefaultOpen(next.activityInbox.panelDefaultOpen)
        }
        for (const moduleId of CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS) {
          if (next.activityInbox.modules[moduleId] === scope.activityInbox.modules[moduleId]) continue
          activityInbox.setModuleVisible(moduleId, next.activityInbox.modules[moduleId])
        }
      }
      if (stores.has("desktopSettings")) {
        if (await input.onSettingsRestore(next.desktopSettings) === false) {
          setErrorMessage(settingsT("settings.restore.codevalancheCouldNotRestoreTheseDefaults"))
        }
      }
    } catch (error) {
      setErrorMessage(presentCodevalancheFailure(error, settingsT("settings.restore.codevalancheCouldNotRestoreTheseDefaults")))
    } finally {
      setBusy(false)
    }
  }, [scope, evidence, appearance, activityInbox, input.onSettingsRestore])

  const blockedReason = !input.settings
    ? settingsT("settings.restore.codevalancheIsStillReadingThisDeviceSSettings")
    : plan.affectedStores.includes("desktopSettings") && !input.canSaveSettings
      ? input.settingsBlockedReason || settingsT("settings.navigation.secureSettingsStorageUnavailable")
      : null

  // Owner, 12 Oct 2026: a reset control appears only once something on this screen
  // differs from its default. An idle card ("already matches its defaults") is
  // gone rather than greyed out; a restore in flight or a refusal stays visible.
  if (plan.changes.length === 0 && !busy && !errorMessage) return null

  return (
    <CodevalancheDesktopSettingsRestoreDefaultsCard
      plan={plan}
      busy={busy}
      blockedReason={blockedReason}
      errorMessage={errorMessage}
      onRestore={(confirmed) => void restore(confirmed)}
    />
  )
}
