"use client"

/**
 * Lot E — E5 (Q87): the close question, mounted once for every Studio page
 * (`app/studio/layout.tsx`).
 *
 * In the desktop app the shell holds a close of the Studio window while this
 * component says it listens, and asks it through
 * `codevalanche-desktop-close-requested`. The answer comes from the shared
 * restart gate (reason `"quit"`): with nothing running the window closes at
 * once; with tasks running (or when the Running answer does not come within
 * 3 s) the person is asked, in the app's own confirmation dialog, whether to
 * Quit or Cancel. The rule and the words are the gate's; the controller is
 * `codevalancheStudioQuitGateModel.ts`.
 *
 * In a browser tab, or a shell without the gate, it does nothing.
 *
 * Owner, 10 Oct 2026: once the close is answered (nothing running, or Quit),
 * a verified update that is ready is armed to install when the app has quit —
 * silently, with no relaunch and no elevation; the shell decides at exit.
 */
import { useEffect } from "react"
import { prepareVideoQuit } from "./video/quit.ts"

import { publishCodevalancheDesktopPowerActivitySnapshotNow } from "@/app/studio/_components/useCodevalancheDesktopPowerActivity"
import { useCodevalancheRestartGate } from "@/app/studio/_components/useCodevalancheRestartGate"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import {
  armCodevalancheDesktopUpdateInstallOnQuit,
  reportCodevalancheDesktopUpdateQuitArmSkipped,
} from "@/lib/desktop/codevalancheDesktopStagedInstallClient"
import {
  commitCodevalancheDesktopUpdateInstallOnQuit,
  prepareCodevalancheDesktopUpdateInstallOnQuit,
  type CodevalancheDesktopUpdateInstallOnQuitPrepared,
} from "@/lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit"
import { readCodevalancheDesktopUpdateState } from "@/lib/desktop/codevalancheDesktopUpdateUiContract"
import { showToast } from "@/components/ui/toast"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import {
  CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT,
  confirmStudioComposerDraftsBeforeQuit,
  flushStudioDurableWritesBeforeQuit,
  type CodevalancheComposerDraftNotSavedReason,
} from "./containers/studioDurableUiStateClient.ts"
import { codevalancheStudioDecisionSends as decisions } from "./codevalancheStudioDecisionSends.ts"
import {
  CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT,
  onDesktopCloseRequest,
  createCodevalancheStudioQuitGate,
  readCodevalancheDesktopCloseGate,
  type CodevalancheQuitGateSignal,
} from "./codevalancheStudioQuitGateModel.ts"

// Live bug #38: the reads start when the close is requested; the arm after the answer.
let preparedUpdateInstallOnQuit: Promise<CodevalancheDesktopUpdateInstallOnQuitPrepared> | null = null

function prepareUpdateInstallOnQuitFromTheQuitGate(): void {
  preparedUpdateInstallOnQuit = prepareCodevalancheDesktopUpdateInstallOnQuit({
    readState: () => readCodevalancheDesktopUpdateState(),
    readSettings: () => fetchCodevalancheDesktopSettings(),
  })
}

async function armUpdateInstallOnQuitFromTheQuitGate(request: { readonly quitConfirmed: boolean }): Promise<void> {
  if (!preparedUpdateInstallOnQuit) prepareUpdateInstallOnQuitFromTheQuitGate()
  const prepared = preparedUpdateInstallOnQuit!
  preparedUpdateInstallOnQuit = null
  await commitCodevalancheDesktopUpdateInstallOnQuit(prepared, {
    quitConfirmed: request.quitConfirmed,
    publishActivity: publishCodevalancheDesktopPowerActivitySnapshotNow,
    arm: (version, quitConfirmed) => armCodevalancheDesktopUpdateInstallOnQuit(version, quitConfirmed),
    reportSkipped: (reason) => reportCodevalancheDesktopUpdateQuitArmSkipped(reason),
  })
}

function reportUpdateInstallOnQuitTimedOut(): void {
  void reportCodevalancheDesktopUpdateQuitArmSkipped("arm_timed_out")
}

export function CodevalancheStudioQuitGate() {
  const restartGate = useCodevalancheRestartGate()
  const { confirm } = restartGate

  useEffect(() => {
    // A renderer reload cannot wait for an acknowledgement. Ask to stay
    // while an answer is pending and leave persisted pages alone.
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (decisions.read().some(item => item.phase === "waiting" || item.phase === "sending" || item.phase === "failed")) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    const hide = (event: PageTransitionEvent) => {
      if (!event.persisted) void decisions.flush()
    }
    window.addEventListener("beforeunload", beforeUnload)
    window.addEventListener("pagehide", hide)
    return () => {
      window.removeEventListener("beforeunload", beforeUnload)
      window.removeEventListener("pagehide", hide)
    }
  }, [])

  useEffect(() => {
    const door = readCodevalancheDesktopCloseGate()
    if (!door) return
    const send = async (signal: CodevalancheQuitGateSignal) => {
      try {
        // Accepted must reach the native handler and confirm actual hide before
        // the model starts preferences/update arm; do not discard its ACK.
        return await door(signal)
      } catch {
        return { ok: false }
      }
    }
    const gate = createCodevalancheStudioQuitGate({
      send,
      // The window is still on screen. Save the active edit before asking
      // about running tasks. A failed write is never permission to discard.
      confirm: async (reason, options) => await prepareVideoQuit() ? confirm(reason, options) : "declined",
      // Recheck after the native window is hidden, closing the race with a
      // final edit or a page switch during the running-task check.
      confirmDraftsBeforeQuit: async () => await prepareVideoQuit() && await confirmStudioComposerDraftsBeforeQuit(),
      confirmDecisionsBeforeQuit: () => decisions.flush(),
      draftsNotSaved: () => showToast({ kind: "error", message: t("studio.composer.draftNotSavedOnQuit") }),
      beforeQuit: flushStudioDurableWritesBeforeQuit,
      armUpdateInstallOnQuit: armUpdateInstallOnQuitFromTheQuitGate,
      prepareUpdateInstallOnQuit: prepareUpdateInstallOnQuitFromTheQuitGate,
      updateInstallOnQuitTimedOut: reportUpdateInstallOnQuitTimedOut,
    })
    const onCloseRequested = onDesktopCloseRequest(() => gate.onCloseRequested())
    // Plan fundație A1/A2: the one place that tells the person a draft is not saved.
    const onDraftNotSaved = (event: Event) => {
      const reason = (event as CustomEvent<{ reason?: CodevalancheComposerDraftNotSavedReason }>).detail?.reason
      showToast({
        kind: "error",
        message: t(reason === "full" ? "studio.composer.draftStorageFull" : reason === "tooLong" ? "studio.composer.draftTooLongOnQuit" : "studio.composer.draftNotSavedOnQuit"),
      })
    }
    window.addEventListener(CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT, onDraftNotSaved)
    // Listening first, then saying so: a close the shell holds always finds the listener.
    window.addEventListener(CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT, onCloseRequested)
    send("listening")
    // Main's activity snapshot also decides whether Node may sleep. Until the
    // first claim changes there is none, so the truth goes on record at mount.
    void publishCodevalancheDesktopPowerActivitySnapshotNow()
    return () => {
      window.removeEventListener(CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT, onCloseRequested)
      window.removeEventListener(CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT, onDraftNotSaved)
      send("not-listening")
    }
  }, [confirm])

  return restartGate.dialog
}
