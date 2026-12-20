"use client"

import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import type { AgentChatLiveSettingOutcome } from "./containers/agentChatLiveNativePermission"

const NOTE_KEYS = {
  permission: { live: "studio.composer.liveSetting.permission.appliedNow", next_turn: "studio.composer.liveSetting.permission.nextMessage" },
  effort: { live: "studio.composer.liveSetting.effort.appliedNow", next_turn: "studio.composer.liveSetting.effort.nextMessage" },
  // A model is never applied to a running turn (see agentChatLiveNativePermission.ts).
  model: { live: "studio.composer.liveSetting.model.nextMessage", next_turn: "studio.composer.liveSetting.model.nextMessage" },
} as const satisfies Record<AgentChatLiveSettingOutcome["setting"], Record<AgentChatLiveSettingOutcome["applied"], CodevalancheStudioLocaleKey>>

export function readCodevalancheStudioComposerLiveSettingNoteKey(note: AgentChatLiveSettingOutcome): CodevalancheStudioLocaleKey {
  return NOTE_KEYS[note.setting][note.applied]
}

/**
 * Owner, 14 Oct 2026: under the run bar, what happened to a permission, effort
 * or model picked while the agent works: applied to the running turn now, or
 * from the next message. The region stays mounted (empty and hidden between
 * notes) so a screen reader announces each new note.
 */
export function CodevalancheStudioComposerLiveSettingNote(props: { note: AgentChatLiveSettingOutcome | null | undefined }) {
  const { t } = useCodevalancheStudioLocalization()
  const note = props.note ?? null
  return (
    <p
      role="status"
      aria-live="polite"
      data-testid="codevalanche-composer-live-setting-note"
      data-setting={note?.setting}
      data-applied={note?.applied}
      className="mt-1 px-[var(--codevalanche-density-composer-editor-padding-x)] text-platform-caption text-[var(--cv-fg-muted)] empty:hidden"
    >
      {note ? t(readCodevalancheStudioComposerLiveSettingNoteKey(note)) : null}
    </p>
  )
}
