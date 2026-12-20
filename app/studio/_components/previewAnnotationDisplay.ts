import { formatPreviewAnnotationPromptForTimeline } from "../../../lib/codevalanche/workspace/workspaceConversationPreviewAnnotation.ts"
import { splitCodevalancheFigmaContextPrompt, type CodevalancheFigmaContext } from "../../../lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { stripCodevalancheVoiceTurnInstruction } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import {
  parseCodevalanchePreviewAnnotationTurnDisplay,
  type CodevalanchePreviewAnnotationTurnDisplay,
} from "../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"

/**
 * What the person sees for a turn they sent. An annotation turn sent before
 * annotations became composer chips reads back in the chip form (the words,
 * then one line per element); every other prompt is shown as written. One
 * formatter serves the live turn and the persisted transcript, so the two can
 * never disagree about an annotation.
 */
export function formatStudioChatPromptForDisplay(prompt: string, _attachments?: unknown[]) {
  // The Figma context block is shown as its own line (readStudioFigmaContextForDisplay), never as text;
  // the hidden voice instruction of a hands-free turn (a queued one carries it in its body) not at all.
  const withoutFigma = splitCodevalancheFigmaContextPrompt(stripCodevalancheVoiceTurnInstruction(prompt)).message
  return formatPreviewAnnotationPromptForTimeline(withoutFigma) || withoutFigma
}

/** The Figma file a user turn carried, or null; the transcript shows it as "Figma · <name>". */
export function readStudioFigmaContextForDisplay(body: string): CodevalancheFigmaContext | null {
  return splitCodevalancheFigmaContextPrompt(body).context
}

/**
 * The chips of a user turn, for the transcript: the person's message and one
 * short label per element. Null for a turn without chips.
 */
export function readStudioAnnotatedTurnForDisplay(body: string): CodevalanchePreviewAnnotationTurnDisplay | null {
  return parseCodevalanchePreviewAnnotationTurnDisplay(formatStudioChatPromptForDisplay(body))
}
