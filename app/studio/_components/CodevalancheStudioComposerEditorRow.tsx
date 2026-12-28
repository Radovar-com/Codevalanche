"use client"

import { useCallback, useEffect, useRef, useState, type ComponentProps, type Dispatch, type RefObject, type SetStateAction } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { buildComposerPredictionContext } from "./composerPredictionContext"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { CodevalancheStudioComposerEditorRow as CodevalancheStudioComposerEditorRowView } from "./CodevalancheStudioComposerEditorRowView"
import { CodevalancheComposerVoiceMode, type CodevalancheComposerVoiceModeIdleControls } from "./CodevalancheComposerVoiceMode"
import { classifyCodevalancheVoiceProgress } from "./codevalancheVoiceModeCues"
import { isCodevalancheVoiceHandsFreeSupported } from "@/lib/codevalanche/voice/codevalancheVoiceHandsFreeCapability.ts"
import { CodevalancheComposerVoiceRecorder } from "./CodevalancheComposerVoiceRecorder"
import type { CodevalancheVoiceFinishOutcome } from "./codevalancheComposerVoiceModel"
import { useCodevalancheComposerVoiceDictation } from "./useCodevalancheComposerVoiceDictation"
import {
  resolveCodevalancheComposerSendSlotFace,
  resolveCodevalancheVoiceModePlaceholderKey,
  useCodevalancheVoiceModeSlot,
} from "./codevalancheVoiceModeSlot.ts"
import { CodevalancheComposerVoiceSendSlot, hasCodevalancheComposerContent } from "./CodevalancheComposerVoiceSendSlot"
import { noteCodevalancheDictationRecording } from "./codevalancheVoiceModeOneAtATime.ts"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheStudioVoiceReplyRef } from './useCodevalancheStudioVoiceReply.ts'
import type { CodevalancheVoiceModeSendContext, CodevalancheVoiceModeSurface } from "./useCodevalancheVoiceMode"

type VoiceControlsProps = {
  input: CodevalancheStudioChatPanelProps
  isVoiceRecording: boolean
  capturePreview?: ComponentProps<typeof CodevalancheComposerVoiceRecorder>["capturePreview"]
  voicePreview?: CodevalancheVoiceModeSurface
  sendVoiceModeUtterance: (text: string, context?: CodevalancheVoiceModeSendContext) => Promise<"accepted" | "busy" | "refused">
  setIsVoiceRecording: Dispatch<SetStateAction<boolean>>
  voiceDictation: ReturnType<typeof useCodevalancheComposerVoiceDictation>
  voiceFinishRef: RefObject<(() => Promise<CodevalancheVoiceFinishOutcome>) | null>
  voiceModeOwnerId: string
  /**
   * False in a project's task (worker) agent panel: the hands-free voice conversation lives only in the
   * Coordinator and in plain chats (Maintainer, 13 Nov 2026). Dictation is unchanged.
   */
  voiceConversationOffered?: boolean
  voiceModeReplyRef: RefObject<{ replyId: string; text: string; complete: boolean } | null>
    & Partial<Pick<CodevalancheStudioVoiceReplyRef, "readReply" | "revision">>
}

const ISOLATED_VOICE_SEAMS = {
  scope: Object.freeze({}),
  startCapture: async () => { throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.isolatedComposerVoiceSample, "Isolated composer voice uses sample state") },
}

/**
 * The microphone, its menu and voice mode, in the run bar UNDER the composer,
 * between "+" and the permission picker (owner, 9 Oct 2026). They used to sit
 * beside Send on the editor's own line, where every control the composer drew
 * was width the draft could not use. The box now holds the text and Send only.
 *
 * Same tree as before, only the parent moved: one microphone whose menu offers
 * "Talk hands-free" (owner-approved, 2026-09-23), and voice mode's strip while
 * it runs. Dictating changes only the microphone itself -- filled, pressed,
 * pressed again to stop (owner, 12 Oct 2026, "like Claude"). It stays in this
 * module, the voice components' one importer, so the module graph is unchanged.
 *
 * WIDTH lives in `.cv-composer-voice-slot` (app/studio-presentation.css),
 * because it follows what the voice UI is showing, which only the voice
 * components know: the microphone and its menu never shrink and a short line
 * beside them (a refusal, a notice) truncates; only hands-free voice mode's
 * strip takes the bar, while it runs.
 */
export function CodevalancheStudioComposerVoiceControls(input_: VoiceControlsProps) {
  const {
    input, isVoiceRecording, capturePreview, voicePreview, sendVoiceModeUtterance, setIsVoiceRecording, voiceDictation,
    voiceFinishRef, voiceModeOwnerId, voiceModeReplyRef, voiceConversationOffered = true,
  } = input_
  const registerVoiceFinish = useCallback((finish: (() => Promise<CodevalancheVoiceFinishOutcome>) | null) => {
    voiceFinishRef.current = finish
  }, [voiceFinishRef])
  // Said to the whole window: a voice conversation in another composer stops
  // hearing the microphone while this one records a dictation.
  const [dictationId] = useState(() => ({}))
  useEffect(() => {
    if (!capturePreview) return noteCodevalancheDictationRecording(dictationId, isVoiceRecording)
  }, [capturePreview, dictationId, isVoiceRecording])
  function renderRecorder(handsFree: CodevalancheComposerVoiceModeIdleControls) {
    return (
      <CodevalancheComposerVoiceRecorder
        words={voiceDictation.words}
        capturePreview={capturePreview}
        capability={capturePreview ? { hasGetUserMedia: true, hasAudioContext: true, hasAudioWorklet: true, isSecureContext: true } : undefined}
        ownerId={input.dictationOwnerId ?? voiceModeOwnerId}
        onAppendTranscript={input.onAppendVoiceTranscript}
        readCurrentDraft={() => input.chatInputRef.current?.value ?? input.agentPrompt}
        syncCurrentDraft={body => { if (input.chatInputRef.current) input.chatInputRef.current.value = body }}
        hasSelectedWorkspace={Boolean(input.selectedWorkspace)}
        readOnlyReason={input.readOnlyReason}
        draft={input.agentPrompt}
        onDraftChange={input.onChangeAgentPrompt}
        engine={voiceDictation.engine}
        engineLabel={voiceDictation.engineLabel}
        cloudOffer={voiceDictation.cloudOffer ?? null}
        transcribe={voiceDictation.transcribe}
        // Live dictation (owner, 11 Oct 2026): the words land in this
        // composer's draft, at its caret, while the user speaks.
        liveDictation={voiceDictation.live}
        composerTextareaRef={input.chatInputRef}
        onApplyTranscript={input.onApplyVoiceDictation}
        onRegisterFinish={registerVoiceFinish}
        onRecordingChange={setIsVoiceRecording}
        handsFreeNoticeId={handsFree.noticeId}
        voiceMode={handsFree.voiceMode ?? null}
      />
    )
  }
  return (
    <div
      data-testid="codevalanche-composer-voice-controls"
      className="cv-composer-voice-slot"
    >
      {/*
        ONE microphone (owner-approved, 2026-09-23): voice mode draws
        the dictation microphone while it is idle and hands it
        "Talk hands-free" for its menu, and takes the slot for its own
        strip while it runs. Both name where the voice goes.
        Dictation is allowed during a run, like typing (audit V-3).
      */}
      {capturePreview && !voicePreview ? renderRecorder({ start: null, shortcutLabel: null, noticeId: null }) : <CodevalancheComposerVoiceMode
        ownerId={voiceModeOwnerId}
        transcriptRef={input.chatScrollRef}
        hasSelectedWorkspace={Boolean(input.selectedWorkspace)}
        readOnlyReason={input.readOnlyReason}
        engine={voiceDictation.handsFree?.engine ?? voiceDictation.engine}
        engineChecking={voiceDictation.handsFree?.checking ?? (voiceDictation.engineChecking === true)}
        requestEngine={voiceDictation.handsFree?.requestEngine}
        destinationLabel={voiceDictation.handsFree?.label ?? voiceDictation.engineLabel}
        preferences={voiceDictation.voiceModePreferences}
        systemVoiceChosen={voiceDictation.systemVoiceChosen}
        handsFreeSupported={voiceConversationOffered && isCodevalancheVoiceHandsFreeSupported(input.selectedChatModel)}
        dictating={isVoiceRecording}
        isRunningAgent={input.isRunningAgent}
        activityKind={input.isRunningAgent ? classifyCodevalancheVoiceProgress(input.desktopAgentProjection?.agentPlan?.activity) : null}
        newestReply={voiceModeReplyRef.current}
        readReply={voiceModeReplyRef.readReply}
        replyRevision={voiceModeReplyRef.revision}
        transcribe={voiceDictation.transcribeLocalOnly ?? voiceDictation.transcribe}
        warm={voiceDictation.handsFree?.warm ?? voiceDictation.warm}
        probeDecode={voiceDictation.handsFree?.probeDecode ?? voiceDictation.probeDecode}
        onSend={sendVoiceModeUtterance}
        renderIdle={renderRecorder}
        surface={voicePreview}
        seams={voicePreview ? ISOLATED_VOICE_SEAMS : undefined}
        naturalVoice={voicePreview ? null : undefined}
      />}
    </div>
  )
}

/**
 * The Studio composer's editor row: the shared view (also drawn by the web
 * remote) plus the Studio-only local next-message suggestion (Astra 93), which
 * needs the full chat props the narrowed view does not take, and voice mode's
 * face of the send slot (owner-approved redesign, 9 Nov 2026).
 */
export function CodevalancheStudioComposerEditorRow({ voiceModeOwnerId, projectCoordinator = false, ...props }: ComponentProps<typeof CodevalancheStudioComposerEditorRowView> & {
  input: CodevalancheStudioChatPanelProps
  /** Voice mode's owner id; without it the slot is always the plain Send. */
  voiceModeOwnerId?: string | null
  projectCoordinator?: boolean
}) {
  const slot = useCodevalancheVoiceModeSlot(voiceModeOwnerId ?? null)
  const hasContent = hasCodevalancheComposerContent({
    agentPrompt: props.input.agentPrompt,
    pendingAttachmentCount: props.input.pendingAttachments?.length ?? 0,
    canSubmitPrompt: props.canSubmitPrompt,
  })
  // Typing while voice mode runs pauses the microphone; sending or clearing resumes it.
  //
  // WHAT VOICE MODE PUT IN THE BOX IS NOT TYPING. Spoken words go out through
  // this same composer, so they sit in it until the send is taken (a moment for
  // a new run, longer when they are steered into a running one), and a run that
  // fails puts them back. Read as typing, they paused the microphone and turned
  // "Stop" into the Stop/Send capsule each time: the next words were not heard,
  // and after a failed run nothing was heard at all until the box was cleared.
  const running = slot?.running === true
  const setTyping = slot?.setTyping
  const spoken = (!projectCoordinator || !props.input.isRunningAgent) && running && (props.input.pendingAttachments?.length ?? 0) === 0 && slot?.isSpoken?.(props.input.agentPrompt) === true
  const typed = hasContent && !spoken
  // A pre-existing draft is parked while the Coordinator listens. A fresh
  // edit still pauses the microphone, as in the other conversations.
  const parked = useRef<{ owner: string; text: string; files: string } | null>(null)
  const text = props.input.agentPrompt
  const files = (props.input.pendingAttachments ?? []).map(file => file.localId).join("\0")
  useEffect(() => {
    if (!running) { parked.current = null; return }
    if (projectCoordinator && voiceModeOwnerId && !parked.current) parked.current = { owner: voiceModeOwnerId, text, files }
    const before = parked.current
    setTyping?.(typed && !(projectCoordinator && before && before.owner === voiceModeOwnerId && before.text === text && before.files === files))
  }, [running, typed, setTyping, text, files, projectCoordinator, voiceModeOwnerId])
  // While voice mode runs the slot's face follows what the person typed; off, anything in the box means Send.
  const slotContent = running ? typed : hasContent
  const placeholderKey = resolveCodevalancheVoiceModePlaceholderKey(slot)
  return <CodevalancheStudioComposerEditorRowView {...props}
    voicePreparing={slot?.preparing === true && running}
    voiceBesideDraft={projectCoordinator && props.input.isRunningAgent && !props.input.readOnlyReason && !running && hasContent
      ? <CodevalancheComposerVoiceSendSlot slot={slot} hasContent={false} /> : null}
    placeholderOverride={placeholderKey ? studioT(placeholderKey) : props.placeholderOverride}
    // The element only when voice mode has a face here: null keeps the view's own Send.
    voiceSendSlot={props.input.readOnlyReason || resolveCodevalancheComposerSendSlotFace(slot, slotContent, props.input.isRunningAgent === true, projectCoordinator) === "send"
      ? null : <CodevalancheComposerVoiceSendSlot slot={slot} hasContent={slotContent} alongsideStop={props.input.isRunningAgent === true} />}
    predictionContext={buildComposerPredictionContext(props.input,
      props.composerTextareaDisabled || props.composerReadOnlyReason !== null || props.slashCommandMenuOpen)} />
}
