import {
  buildCodevalanchePreviewAnnotationChipImageName,
  buildCodevalanchePreviewAnnotationTurnMessage,
  buildCodevalanchePreviewAnnotationTurnPrompt,
} from "../../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import { decideCodevalanchePreviewAnnotationScreenshot } from "../../../../lib/codevalanche/workspace/workspacePreviewAnnotationScreenshotPolicy.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { AgentChatPreviewEvidenceSubmission } from "./agentChatPreviewEvidenceSubmission.ts"
import type { StudioAnnotationChip } from "./useStudioAnnotationChips.ts"

/**
 * ONE TURN FROM THE COMPOSER: the person's message plus every annotation chip.
 *
 * The agent receives the message as written and, for each chip, the element's
 * data (url, route, selector, rect, viewport, style, a source file only when
 * one is known to exist) with the chip's picture attached as
 * `annotation-<n>.png`; no sentence of Codevalanche's (#160). The turn is that
 * prompt and nothing else, the same for every harness: a native
 * harness is given the turn's display text as the turn itself, so a shorter
 * display text is what the agent would get. The transcript reads the prompt
 * back as the message and one chip per element
 * (`readCodevalanchePreviewAnnotationTurnPromptDisplay`).
 *
 * RETIRED HERE: the Browser panel's own send (its mini composer and the
 * "Send N" of the pins panel), which sent each annotation as its own turn with
 * no room for the person's words around it; and (lane FX, 2026-09-25) the
 * turn's separate short display body, which the desktop run sent to the
 * harness as the turn: the agent got the words and the chip labels, and no
 * page, route, selector, box, styles or source file.
 */
export type AgentChatAnnotatedTurn = {
  prompt: string
  files: File[]
}

export type AgentChatAnnotatedTurnOutcome =
  | { kind: "sent"; submission: AgentChatPreviewEvidenceSubmission; chipIds: string[] }
  | { kind: "refused"; submission: AgentChatPreviewEvidenceSubmission | false | null }

export async function submitAgentChatAnnotatedTurn(input: {
  message: string
  chips: readonly StudioAnnotationChip[]
  /**
   * The person's answer beside the chips ("Include pictures") for pictures
   * taken under Settings > Browser > Annotation screenshots: "ask". Asked in
   * the app, never with a native dialog: a WebView2-owned modal can open as a
   * stray window and block the whole desktop app.
   */
  includeAskedPictures: boolean
  /**
   * How many pictures the turn still has room for next to the composer's own
   * files (one turn carries at most the chat attachment cap). The prompt names
   * only the pictures that travel.
   */
  maxPictures?: number
  setError: (message: string | null) => void
  submit: (turn: AgentChatAnnotatedTurn) => Promise<AgentChatPreviewEvidenceSubmission | false>
}): Promise<AgentChatAnnotatedTurnOutcome> {
  // The composer's words and the notes written on the page (annotation wave 1).
  // Only tweaks tried on the page, no words: the turn says to make them so.
  const message = buildCodevalanchePreviewAnnotationTurnMessage(input.message, input.chips) ||
    (input.chips.some((chip) => chip.tweaks?.length) ? studioT("studio.previewAnnotation.tweak.message") : "")
  // The words are the request. A turn of chips alone would make the agent
  // guess what to do with them.
  if (!message) {
    input.setError(studioT("studio.previewAnnotation.turn.needsMessage"))
    return { kind: "refused", submission: null }
  }
  const chips = [...input.chips]
  // A picture is taken only when the setting allows one ("never" takes none);
  // one taken under "ask" travels only when "Include pictures" is on.
  const withPictures = chips.some((chip) => chip.image)
  const screenshots = withPictures
    ? await decideCodevalanchePreviewAnnotationScreenshot({
      mode: chips.some((chip) => chip.image?.askBeforeSending) ? "ask" : "always",
      confirm: () => input.includeAskedPictures,
    })
    : { include: false as const }
  const files: File[] = []
  const attachedImageNumbers: number[] = []
  if (withPictures) {
    const budget = Math.max(0, input.maxPictures ?? Number.POSITIVE_INFINITY)
    chips.forEach((chip, index) => {
      if (!chip.image || (chip.image.askBeforeSending && !screenshots.include) || files.length >= budget) return
      const number = index + 1
      const file = chip.image.file
      files.push(new File([file], buildCodevalanchePreviewAnnotationChipImageName(number, file.type), {
        type: file.type,
        lastModified: file.lastModified,
      }))
      attachedImageNumbers.push(number)
    })
  }
  if (chips.some((chip, i) => chip.previewKey?.startsWith("video-frame:") && !attachedImageNumbers.includes(i + 1))) {
    input.setError(studioT("studio.composer.annotationFrameLimit"))
    return { kind: "refused", submission: null }
  }
  const turn: AgentChatAnnotatedTurn = {
    prompt: buildCodevalanchePreviewAnnotationTurnPrompt({ message, chips, attachedImageNumbers }),
    files,
  }
  const submission = await input.submit(turn)
  // Only an admitted turn counts: a refusal, a bare `false`, or a callback
  // that answered nothing keeps the chips and the words (MANDATE 18.8).
  if (!submission || submission.accepted !== true) return { kind: "refused", submission: submission || null }
  return { kind: "sent", submission, chipIds: chips.map((chip) => chip.id) }
}
