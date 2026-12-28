"use client"

/**
 * Voice mode's face of the composer's send slot (owner-approved redesign,
 * 9 Nov 2026, mockup https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn):
 * the round start button on an empty composer, "Stop" while voice mode runs,
 * and the Stop/Send capsule while the person types during voice mode. Drawn
 * from the snapshot voice mode publishes (`codevalancheVoiceModeSlot.ts`).
 */

import { VoiceLiveControl, VoiceStartButton } from "@/components/ui/voice-live"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { resolveCodevalancheComposerSendSlotFace, type CodevalancheVoiceModeSlotSnapshot } from "./codevalancheVoiceModeSlot.ts"

/** Whether the composer holds anything to send: a character, a file, pasted text. */
export function hasCodevalancheComposerContent(input: {
  readonly agentPrompt: string
  readonly pendingAttachmentCount: number
  readonly canSubmitPrompt: boolean
}): boolean {
  return input.agentPrompt.length > 0 || input.pendingAttachmentCount > 0 || input.canSubmitPrompt
}

/** Voice mode's face of the send slot, or null for the plain Send. */
export function CodevalancheComposerVoiceSendSlot(props: {
  readonly slot: CodevalancheVoiceModeSlotSnapshot | null
  readonly hasContent: boolean
  readonly alongsideStop?: boolean
}) {
  const { slot, hasContent } = props
  const face = resolveCodevalancheComposerSendSlotFace(slot, hasContent)
  if (!slot || face === "send") return null
  if (face === "voice-start") {
    return (
      <VoiceStartButton
        testId="composer-voice-mode-start"
        label={studioT("studio.remaining.voiceMode.start")}
        unavailable={slot.startHeld ? studioT("studio.voice.recordingUnavailable") : undefined}
        shortcut={slot.startHeld ? null : slot.shortcutLabel}
        describedBy={slot.noticeId ?? undefined}
        onIntent={slot.prepare}
        onClick={() => slot.start?.()}
      />
    )
  }
  return (
    <VoiceLiveControl
      face={face === "voice-split" ? "split" : "stop"}
      className={props.alongsideStop ? "cv-voice-live-dual" : undefined}
      mood={slot.mood}
      readLevel={slot.readLevel}
      onStop={slot.stop}
      sendTestId={PLAYLIST_TEST_IDS.send}
      labels={{
        stop: studioT(props.alongsideStop ? "studio.remaining.voiceMode.stop" : "studio.remaining.voiceMode.ui.stopShort"),
        stopTitle: slot.stopTitle,
        stopVoice: studioT("studio.remaining.voiceMode.ui.stopVoice"),
        stopVoiceHint: studioT("studio.remaining.voiceMode.ui.stopVoiceHint"),
        send: studioT("studio.core.sendMessage"),
      }}
    />
  )
}

