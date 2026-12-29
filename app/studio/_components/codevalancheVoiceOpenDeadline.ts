import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheVoiceCaptureFailure, type CodevalancheVoiceCaptureSession } from "./codevalancheComposerVoiceCapture.ts"

/** How long the microphone may take to open before it gives up (D69). */
const CODEVALANCHE_VOICE_OPEN_DEADLINE_MS = 15_000

/**
 * A DEADLINE ON OPENING (D69, measured on the installed 0.2.7006): the
 * "Opening the microphone" chip sat with its spinner for over a minute,
 * because a `getUserMedia` whose permission prompt never surfaces never
 * settles. Fifteen seconds is longer than any prompt takes to appear; after
 * it the microphone says what happened and pressing it tries again, and a
 * session that arrives later is closed by the recorder's generation check.
 */
export function withCodevalancheVoiceOpenDeadline(
  opening: Promise<CodevalancheVoiceCaptureSession>,
): Promise<CodevalancheVoiceCaptureSession> {
  return new Promise((resolve, reject) => {
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      reject(new CodevalancheVoiceCaptureFailure(
        "capture-failed",
        studioT("studio.voice.refusal.openTimedOut"),
      ))
    }, CODEVALANCHE_VOICE_OPEN_DEADLINE_MS)
    // Retain the acquisition even when the deadline rejects. Component refs
    // never receive that late session, so generation checks cannot dispose it.
    opening.then(session => {
      clearTimeout(timer)
      if (expired) session.cancel()
      else resolve(session)
    }, error => {
      clearTimeout(timer)
      if (!expired) reject(error)
    })
  })
}
