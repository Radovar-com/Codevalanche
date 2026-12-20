"use client"

import {
  isCodevalancheStudioFailureDisplay,
  translateCodevalancheStudioDisplayMessage,
  translateCodevalancheStudio,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheVisibleFailureSentence } from "@/lib/agent/codevalancheUserFacingFailure"
import type { CodevalancheStudioFailureText as CodevalancheStudioFailure } from "./codevalancheStudioFailureMessage"

/**
 * A failure as the person reads it: the sentence only. The code and the tool's
 * own words are technical detail; they go to the logs, never to the screen.
 */
export function CodevalancheStudioFailureText({ failure }: { failure: CodevalancheStudioFailure }) {
  return <span className="block min-w-0">{formatCodevalancheVisibleFailureSentence(failure.sentence, () => translateCodevalancheStudio("studio.failure.actionFailed"))}</span>
}

/**
 * #191: any Studio display message as text -- a worded failure keeps its
 * Details fold, a key or a plain string is just the sentence. The one place a
 * surface that holds a `CodevalancheStudioDisplayMessage` (the shell's error
 * bar, the folder picker) turns it into markup.
 */
export function CodevalancheStudioDisplayMessageText({ message }: { message: CodevalancheStudioDisplayMessage }) {
  return isCodevalancheStudioFailureDisplay(message)
    ? <CodevalancheStudioFailureText failure={message} />
    : <>{translateCodevalancheStudioDisplayMessage(message)}</>
}
