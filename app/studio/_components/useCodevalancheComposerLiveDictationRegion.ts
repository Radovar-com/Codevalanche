/**
 * The live-dictation region of the recorder (owner, 11 Oct 2026, "like
 * Claude"): the words land in the draft at the caret while the user speaks,
 * muted while provisional, settled at each pause; Stop leaves them there.
 *
 * The recorder owns the microphone, the phase and the refusals; this hook owns
 * the live session, the region of the draft it writes and the muted overlay,
 * so the recorder only says when a recording begins, opens, stops or is
 * thrown away.
 */

import { useCallback, useMemo, useRef, type RefObject } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheVoiceFrame } from "@/lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import {
  createCodevalancheLiveDictationSession,
  type CodevalancheLiveDictationOutcome,
  type CodevalancheLiveDictationSession,
  type CodevalancheLiveDictationView,
} from "@/lib/codevalanche/voice/codevalancheVoiceLiveDictation.ts"
import {
  beginCodevalancheLiveDictationDraft,
  discardCodevalancheLiveDictationDraft,
  renderCodevalancheLiveDictationDraft,
  type CodevalancheLiveDictationDraftState,
} from "./codevalancheComposerLiveDictationDraft.ts"
import {
  attachCodevalancheLiveDictationOverlay,
  type CodevalancheLiveDictationOverlay,
} from "./codevalancheComposerLiveDictationOverlay.ts"
import type { CodevalancheComposerLiveDictationBinding } from "./useCodevalancheComposerVoiceDictation"

/** The recorder props the region reads: the draft seams and the textarea. */
export type CodevalancheComposerLiveDictationHost = {
  readOnlyReason?: string | null
  draft: string
  onDraftChange: (draft: string) => void
  readCurrentDraft?: () => string
  syncCurrentDraft?: (draft: string) => void
  liveDictation?: CodevalancheComposerLiveDictationBinding | null
  composerTextareaRef?: RefObject<HTMLTextAreaElement | null>
  onApplyTranscript?: (compose: (draft: string) => string) => string | void
}

type Rendered = ReturnType<typeof renderCodevalancheLiveDictationDraft>
type Selection = { start: number; end: number } | null

export function useCodevalancheComposerLiveDictationRegion(refs: {
  propsRef: RefObject<CodevalancheComposerLiveDictationHost>
  ownerRef: RefObject<object>
  recordingOwnerRef: RefObject<{ owner: object; input: CodevalancheComposerLiveDictationHost } | null>
  generationRef: RefObject<number>
}) {
  const { propsRef, ownerRef, recordingOwnerRef, generationRef } = refs
  const liveRef = useRef<CodevalancheLiveDictationSession | null>(null)
  const liveDraftRef = useRef<CodevalancheLiveDictationDraftState | null>(null)
  const liveOverlayRef = useRef<CodevalancheLiveDictationOverlay | null>(null)

  /**
   * Rewrites the live region of the RECORDING owner's draft — the one on
   * screen, or the stored one when the user switched conversation mid-sentence.
   * Only the region changes; the caret follows the words when it was with them.
   */
  const writeLiveDraft = useCallback((compose: (state: CodevalancheLiveDictationDraftState, current: string, selection: Selection) => Rendered | string) => {
    const state = liveDraftRef.current
    if (!state) return
    const recording = recordingOwnerRef.current
    const ownerCurrent = !recording || recording.owner === ownerRef.current
    const props = ownerCurrent ? propsRef.current : recording.input
    if (props.readOnlyReason) return
    const textarea = ownerCurrent ? props.composerTextareaRef?.current ?? null : null
    let rendered: Rendered | null = null
    const apply = (current: string) => {
      const selection = textarea && textarea.value === current
        ? { start: textarea.selectionStart, end: textarea.selectionEnd }
        : null
      const next = compose(state, current, selection)
      if (typeof next === "string") return next
      rendered = next
      return next.value
    }
    if (props.onApplyTranscript) {
      props.onApplyTranscript(apply)
    } else if (ownerCurrent) {
      const next = apply(props.readCurrentDraft?.() ?? props.draft)
      props.onDraftChange(next)
      props.syncCurrentDraft?.(next)
    } else {
      return
    }
    const result = rendered as Rendered | null
    if (!result) {
      liveDraftRef.current = null
      return
    }
    liveDraftRef.current = result.state
    if (textarea && result.selection && textarea.value === result.value) {
      textarea.setSelectionRange(result.selection.start, result.selection.end)
    }
    if (ownerCurrent) {
      liveOverlayRef.current?.update({
        value: result.value,
        provisionalStart: result.provisionalStart,
        provisionalEnd: result.provisionalEnd,
      })
    }
  }, [ownerRef, propsRef, recordingOwnerRef])

  const writeLiveView = useCallback((view: CodevalancheLiveDictationView) => {
    writeLiveDraft((state, current, selection) => {
      const rendered = renderCodevalancheLiveDictationDraft(state, current, view, selection)
      if (!rendered.settled) return rendered
      // The user edited the dictated words: theirs now. Dictation carries on
      // right after their edit, and never writes those words a second time.
      const emptied = liveRef.current?.settleShown() ?? { committed: [], provisional: [] }
      return renderCodevalancheLiveDictationDraft(rendered.state, current, emptied, selection)
    })
  }, [writeLiveDraft])

  const disposeOverlay = useCallback(() => {
    liveOverlayRef.current?.dispose()
    liveOverlayRef.current = null
  }, [])

  /** Ends the live region: `restore` takes the dictated words out (×), otherwise settled words stay. */
  const close = useCallback((mode: "restore" | "keep-settled") => {
    if (!liveRef.current && !liveDraftRef.current) return
    const live = liveRef.current
    liveRef.current = null
    const view = live?.view() ?? null
    live?.discard()
    if (mode === "restore") {
      writeLiveDraft((state, current) => discardCodevalancheLiveDictationDraft(state, current))
    } else if (view && view.provisional.length > 0) {
      writeLiveView({ committed: view.committed, provisional: [] })
    }
    liveDraftRef.current = null
    disposeOverlay()
  }, [disposeOverlay, writeLiveDraft, writeLiveView])

  /**
   * Opens the region at the caret as the microphone starts opening, before the
   * first frame, so every frame the capture produces reaches the session.
   * Nothing when the host has no live binding.
   */
  const begin = useCallback((generation: number) => {
    if (propsRef.current.readOnlyReason) return
    const live = propsRef.current.liveDictation ?? null
    if (!live) return
    live.warm()
    const props = propsRef.current
    const textarea = props.composerTextareaRef?.current ?? null
    const draft = props.readCurrentDraft?.() ?? props.draft
    liveDraftRef.current = beginCodevalancheLiveDictationDraft(
      draft,
      textarea && textarea.value === draft ? textarea.selectionEnd : null,
    )
    liveRef.current = createCodevalancheLiveDictationSession({
      policy: live.policy,
      writeSettledText: live.writeSettledText,
      // The first dictation after start measures the engine before its first words need it.
      probePace: live.probePace === true,
      // Each phrase follows Settings as they are now: switching to this computer
      // mid-recording keeps the rest off the cloud route it started on (Sol audit P2).
      transcribe: (request) => {
        const current = propsRef.current.liveDictation
        return current ? current.transcribe(request) : Promise.reject(new Error(studioT("studio.voice.transcribeFailed")))
      },
      onChange: (view) => {
        if (generationRef.current === generation) writeLiveView(view)
      },
      // Only a language the session confirmed, never one guess on one phrase.
      onLanguageConfirmed: (tag) => live.rememberLanguage(tag),
    })
  }, [generationRef, propsRef, writeLiveView])

  /** The microphone is open: the composer shows the caret, and an empty one says it is listening. */
  const opened = useCallback(() => {
    if (!liveRef.current) return
    const textarea = propsRef.current.composerTextareaRef?.current ?? null
    if (textarea && !textarea.disabled) {
      const { selectionStart, selectionEnd } = textarea
      textarea.focus({ preventScroll: true })
      textarea.setSelectionRange(selectionStart, selectionEnd)
    }
    // Provisional words draw muted over the textarea's own glyphs.
    disposeOverlay()
    liveOverlayRef.current = textarea
      ? attachCodevalancheLiveDictationOverlay(textarea, { listening: studioT("studio.remaining.voiceMode.listening") })
      : null
  }, [disposeOverlay, propsRef])

  /**
   * Stop: settles the phrase still being spoken. Null when the recording was
   * abandoned while it settled (`stillCurrent` says so); otherwise the region
   * is closed and `written` is the draft as the region last wrote it.
   */
  const finish = useCallback(async (
    captured: readonly CodevalancheVoiceFrame[],
    stillCurrent: () => boolean,
  ): Promise<{ outcome: CodevalancheLiveDictationOutcome; written: string | null } | null> => {
    const live = liveRef.current
    if (!live) return null
    const outcome = await live.finish(captured)
    if (!stillCurrent()) return null
    const written = liveDraftRef.current?.value ?? null
    liveRef.current = null
    liveDraftRef.current = null
    disposeOverlay()
    return { outcome, written }
  }, [disposeOverlay])

  return useMemo(() => ({
    begin,
    opened,
    finish,
    close,
    pushFrame: (frame: CodevalancheVoiceFrame) => liveRef.current?.pushFrame(frame),
    isLive: () => liveRef.current !== null,
  }), [begin, close, finish, opened])
}
