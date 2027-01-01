import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { readAlternateModelFailureCopy } from "./agentChatAlternateModelFailureCopy.ts"
import type { StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import { extractCodevalancheDesktopCodexAssistantMessage } from "./codevalancheDesktopHarnessPresentation.ts"
import {
  type AgentChatLifecycleEntryIds,
  buildAgentChatLifecycleCompletedEntries,
  buildAgentChatLifecycleEntryIds,
  buildAgentChatLifecycleFailureCleanupIds,
  buildAgentChatLifecycleInitialEntries,
} from "./agentChatRunLifecycleEntries.ts"
import { CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE } from "./studioRunContextGuard.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts" // Lot F — F1
import { describeCodevalancheStudioRunFailureDetail } from "../codevalancheStudioRunFailureDetail.ts"
import { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES, readCodevalancheAgentFailureClassKey } from "../../../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { announceCodevalancheContinueLocalFailure, type CodevalancheContinueLocalFailure } from "../codevalancheStudioContinueLocalOfferModel.ts"

export type AgentChatDesktopProtocolEntryIds = AgentChatLifecycleEntryIds

export type AgentChatDesktopProtocolFailureDecision =
  | {
      kind: "abort"
      toast: { kind: "success"; message: string; presentation?: "announcement" }
    }
  | {
      /**
       * Q50: the view let go of the run's stream (it unmounted, or the person
       * opened another project or New task). The run itself was not asked to
       * stop and goes on in the sidecar; the view that shows the conversation
       * next re-attaches to it. Nothing is announced and nothing is settled.
       */
      kind: "detached"
    }
  | {
      kind: "failure"
      errorMessage: string
    }

export type AgentChatDesktopProtocolSuccessDecision =
  | {
      kind: "external-diff"
      assistantMessage: string | null
      entries: StudioChatRunLocalEntry[] | null
      shouldClearSubmittedAttachments: true
      shouldNotifyCompleted: true
    }
  | {
      kind: "assistant-message"
      assistantBody: string
      entries: StudioChatRunLocalEntry[]
      shouldClearSubmittedAttachments: true
      shouldNotifyCompleted: true
    }
  | {
      kind: "no-chat-entry"
      shouldClearSubmittedAttachments: false
      shouldNotifyCompleted: false
    }

export function buildAgentChatDesktopProtocolEntryIds(draftId: string): AgentChatDesktopProtocolEntryIds {
  return buildAgentChatLifecycleEntryIds({ prefix: "desktop", draftId })
}

export function buildAgentChatDesktopProtocolInitialEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatDesktopProtocolEntryIds
  assistantCreatedAt: string
}): StudioChatRunLocalEntry[] {
  return buildAgentChatLifecycleInitialEntries(input)
}

/**
 * Lot fidelity F-C (9 Oct 2026): THE ANSWER IS WHAT THE PERSON READ, NEVER LESS.
 *
 * The turn's body at its end used to be the run's final message first
 * (`assistantMessage || finalText || streamed`). Both harnesses report as that
 * message only their LAST text block (Claude's `result.result`, Codex's last
 * `agentMessage`), so the narration the person had just read live -- every
 * message before the last -- vanished from the turn the moment it ended.
 *
 * The rule now, the same whichever side is longer:
 *  - what was streamed CONTAINS the final message (the final is its last part,
 *    or a part of it): the streamed body stays -- it is everything the model
 *    wrote, as it was shown;
 *  - the final message CONTAINS what was streamed (the stream missed a part, or
 *    a provider reports the full text): the final message, which holds all of
 *    what was read and more;
 *  - neither holds the other: the longer one, so the turn never shrinks below
 *    what the person already read.
 * Containment ignores whitespace: the stream puts a paragraph break between two
 * items of one turn (`applyAssistantStreamItemSeam`), a provider may join the
 * same blocks with another separator, and that is the same text.
 */
export function chooseAgentChatDesktopProtocolAnswerBody(input: {
  streamedBody: string
  finalMessage: string | null | undefined
}): string {
  const streamed = input.streamedBody.trim()
  const final = (input.finalMessage ?? "").trim()
  if (!final) return streamed
  if (!streamed) return final
  const streamedText = stripAgentChatAnswerWhitespace(streamed)
  const finalText = stripAgentChatAnswerWhitespace(final)
  if (streamedText.includes(finalText)) return streamed
  if (finalText.includes(streamedText)) return final
  return finalText.length > streamedText.length ? final : streamed
}

function stripAgentChatAnswerWhitespace(text: string): string {
  return text.replace(/\s+/gu, "")
}

export function buildAgentChatDesktopProtocolSuccessDecision(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatDesktopProtocolEntryIds
  answeredAt: string
  projection: CodevalancheAgentStudioProjection
  runId: string | null | undefined
  streamedAssistantBody: string
  finalText?: string
  isCodexOrClaudeModel: boolean
}): AgentChatDesktopProtocolSuccessDecision {
  const codexAssistantMessage = extractCodevalancheDesktopCodexAssistantMessage(input.projection)
  // A provider's proven final is the completed message. Its live progress is
  // retained in the native transcript and journal; legacy runs keep the
  // existing lossless chooser when no structured final provenance exists.
  const answerBody = input.projection.nativeFinalAnswer && codexAssistantMessage
    ? codexAssistantMessage : chooseAgentChatDesktopProtocolAnswerBody({
    streamedBody: input.streamedAssistantBody,
    finalMessage: codexAssistantMessage || input.finalText?.trim() || "",
  })
  if (input.projection.externalDiff) {
    // Lot fidelity F-C, B2 (9 Oct 2026): every harness writes the project
    // itself; a diff at the end of its turn records what it ALREADY wrote. The
    // turn keeps the model's own answer, and no text is invented when it wrote
    // none. RETIRED: "Codevalanche prepared the changes … review them and apply
    // them from the run controls" -- false (no producer leaves a diff unapplied,
    // the apply route is gone) and, through legacy routing without a harness id,
    // still reachable until now.
    const assistantMessage = answerBody || null
    return {
      kind: "external-diff",
      assistantMessage,
      entries: assistantMessage
        ? buildAgentChatDesktopProtocolCompletedEntries({
            draft: input.draft,
            entryIds: input.entryIds,
            answeredAt: input.answeredAt,
            assistantBody: assistantMessage,
            runId: input.runId,
            assistantTechnicalStatus: readAgentChatDesktopProtocolAssistantTechnicalStatus(input.projection),
          })
        : null,
      shouldClearSubmittedAttachments: true,
      shouldNotifyCompleted: true,
    }
  }
  const assistantBody = answerBody
  if (assistantBody) {
    return {
      kind: "assistant-message",
      assistantBody,
      entries: buildAgentChatDesktopProtocolCompletedEntries({
        draft: input.draft,
        entryIds: input.entryIds,
        answeredAt: input.answeredAt,
        assistantBody,
        runId: input.runId,
      }),
      shouldClearSubmittedAttachments: true,
      shouldNotifyCompleted: true,
    }
  }
  return {
    kind: "no-chat-entry",
    shouldClearSubmittedAttachments: false,
    shouldNotifyCompleted: false,
  }
}

/**
 * Q50 — only a real stop is announced as one.
 *
 * Measured on 0.2.7811 (25 Sep 2026, run d6b58de3…, run.enter 21:18:01Z,
 * child.exited 21:18:34Z exit 0): the owner sent a prompt and clicked New task
 * two seconds later. New task opens another workspace, which remounts the chat
 * container (`key={selectedWorkspace.id}`); its unmount aborts the live
 * stream with `CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE`
 * (`useStudioRunController.ts`), and this decision read that abort as a stop:
 * the notice "Stopped before completion."
 * while the run went on and finished normally.
 *
 * A stop the person asked for aborts the stream with `"user_cancelled"`, AFTER
 * the server confirmed the cancel (`handleStopAgentRun`). A context change
 * only lets go of the stream. The abort reason tells them apart; the error's
 * own message is checked too, because `throwIfStudioRunContextStale` throws a
 * DOMException named after the same reason.
 */
export function isAgentChatDesktopRunDetachAbort(input: {
  error: unknown
  abortReason?: unknown
}): boolean {
  if (input.abortReason === CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE) return true
  const message = input.error instanceof Error || (typeof DOMException !== "undefined" && input.error instanceof DOMException)
    ? (input.error as Error).message
    : typeof input.error === "string" ? input.error : ""
  return message.trim() === CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE
}

/**
 * Live bug #1 (owner, 9 Oct 2026): the prompt already sent came back into the
 * composer after a trip to another project.
 *
 * A fetch whose signal is aborted WITH A REASON rejects with that reason
 * itself, and so does a read of its body. The registry aborts with a bare
 * string (`CODEVALANCHE_STUDIO_CONTEXT_CHANGED_ABORT_MESSAGE`, or
 * `"user_cancelled"`), which no AbortError check recognises, so leaving the
 * project was read as a FAILED run: the user's line was taken out of the
 * transcript, the run was announced failed, and the sent words were put back
 * into that conversation's saved draft -- while the run went on and finished
 * normally (installed 0.2.8863: run bd8dbf79, sent 06:04:22Z, words restored
 * 06:05:40Z, child exited ok 06:06:22Z). The rejection that IS the run
 * controller's own abort reason is that abort.
 */
function isAgentChatDesktopRunOwnAbortRejection(input: { error: unknown; abortReason?: unknown }): boolean {
  return input.abortReason !== undefined && input.error === input.abortReason
}

export function buildAgentChatDesktopProtocolFailureDecision(input: {
  error: unknown
  isAbortError: boolean
  /** Q50: the reason the run's own controller was aborted with, when it was. */
  abortReason?: unknown
  /** #140: the run's recorded failure code, when the projection carries one. */
  failedReason?: string | null
  /** n10 U1a 0020: what that failure names for the owner to fix (`server`), when it names one. */
  failedDetail?: Readonly<Record<string, string>> | null
  promptRestored?: boolean
  /**
   * W7-CONT-LOCAL: where the failed turn ran. A failure (never an abort or a
   * detach) is announced; only a cloud provider outage reaches the
   * conversation's "Continue locally?" question, everything else is silent.
   */
  continueLocal?: Omit<CodevalancheContinueLocalFailure, "failedReason">
}): AgentChatDesktopProtocolFailureDecision {
  const isAbort = input.isAbortError || isAgentChatDesktopRunOwnAbortRejection(input)
  if (isAbort && isAgentChatDesktopRunDetachAbort(input)) return { kind: "detached" }
  if (isAbort) {
    return {
      kind: "abort",
      toast: {
        kind: "success",
        message: studioT("studio.run.stoppedBeforeCompletion"),
        // The stopped turn already says it on screen: a toast only covered the composer. Any other abort is still shown.
        ...(input.abortReason === "user_cancelled" ? { presentation: "announcement" as const } : {}),
      },
    }
  }
  if (input.continueLocal) {
    const { workspaceId, conversationId, failedModelId, message, runId } = input.continueLocal
    const reported = [typeof input.error === "string" ? input.error : input.error instanceof Error ? input.error.message : "", message ?? ""]
    announceCodevalancheContinueLocalFailure({ workspaceId, conversationId, failedModelId, runId, failedReason: input.failedReason ?? null,
      message: reported.filter(Boolean).join("\n") })
  }
  return {
    kind: "failure",
    errorMessage: formatAgentChatDesktopProtocolFailure(input.error, input.failedReason, input.failedDetail, input.promptRestored),
  }
}

export function formatAgentChatDesktopProtocolFailure(
  error: unknown,
  failedReason?: string | null,
  failedDetail?: Readonly<Record<string, string>> | null,
  promptRestored = true,
): string {
  // n10 U1a 0020: a failure that names what the owner must fix says it, with the name.
  const detailed = describeCodevalancheStudioRunFailureDetail(failedReason, failedDetail)
  if (detailed) return detailed
  const received = error instanceof Error ? error.message.trim() : typeof error === "string" ? error.trim() : ""
  // The native run route can return its sentence without the machine code.
  if (received === CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.mission.closed.detail"]) return studioT("studio.mission.closed.detail")
  const codeHead = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::[\s\S]*)?$/i.exec(received)?.[1]
  const raw = codeHead ?? received
  const continuationRefusal = readAlternateModelFailureCopy(raw, failedReason)
    ?? (codeHead ? readAlternateModelFailureCopy(received, failedReason) : null)
  if (continuationRefusal) return continuationRefusal
  // #140: a failure with a plain sentence of its own reads as that sentence, in
  // the reader's language -- the one the transcript writes under the turn.
  // RETIRED HERE: "Run failed. Your prompt was restored..." for a turn Claude
  // refused before it started, and "The selected harness could not
  // authenticate" for a `*_prompt_required` code (it matched "required").
  const classKey = readCodevalancheAgentFailureClassKey(failedReason ?? null)
    ?? (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(raw) ? readCodevalancheAgentFailureClassKey(raw) : null)
  if (classKey) return studioT(classKey)
  if (raw === "claude_model_id_invalid") return studioT("studio.runStatus.failureClaudeModelId")
  if (!promptRestored) return studioT("studio.runStatus.runDidNotSucceed")
  if (!raw) {
    return studioT("studio.runFailure.noExplanation")
  }
  // Lot F — F1: the start was refused because a queued message still runs in
  // this conversation -- the queue's doing, not the harness's. RETIRED HERE:
  // "The selected harness reported codevalanche desktop conversation queue
  // claim active." The code stays in the start route's answer.
  if (/\bcodevalanche_desktop_conversation_queue_claim_active\b/u.test(raw)) {
    return studioT("studio.runStatus.queuedMessageStillRunning")
  }
  if (/native_harness_binding_required|durable runtime truth|verified permission/i.test(raw)) {
    return studioT("studio.runFailure.runRecord")
  }
  // #154 (12 Oct 2026): Codex was given a model chosen under another account.
  if (/\bcodex_cli_exact_account_required\b/u.test(raw)) return studioT("studio.runFailure.codexAccountMismatch")
  // #154: only a sign-in or credential problem reads as one. RETIRED HERE:
  // `required` as a sign of it, which sent `detail_required`, `query_required`,
  // `anchor_required` and every `*_prompt_required` to "Reconnect it in Settings".
  if (/credential|authentication|not_signed_in|sign_in|login|api_key|reconnect|(?:^|_)auth(?:_|$)/i.test(raw)) {
    return studioT("studio.runFailure.authenticate", { detail: humanizeHarnessFailure(raw) })
  }
  if (/thread_(?:store|identity)|process_tree_cleanup|authority_revoked/i.test(raw)) {
    return studioT("studio.runFailure.lostSession", { detail: humanizeHarnessFailure(raw) })
  }
  // #154: a code with no sentence of its own is named as a code, with no advice
  // that could be wrong. RETIRED HERE: "The selected harness reported detail
  // required." -- the code's words read as an English sentence.
  // Report #4: the code stays in the logs; the sentence carries no code.
  if (isHarnessFailureCode(raw)) return studioT("studio.runFailure.unknownCode")
  // Ș6 (28 Nov 2026): the network or the engine dropped right at Send. The browser's own words
  // ("Failed to fetch") are English in every language and say nothing the person can act on.
  if (isAgentChatTransportFailure(raw)) {
    return studioT("studio.runFailure.promptRestored", { detail: studioT("studio.runStatus.failureServiceUnreachable") })
  }
  return studioT("studio.runFailure.promptRestored", { detail: humanizeHarnessFailure(raw) })
}

/** What the failed turn already says itself (`runtime/provider_refusal.rs`): the banner stays for what it does not say. */
const TOLD_BY_THE_TURN = ["studio.runStatus.runDidNotSucceed", "studio.runStatus.failureProviderUnavailable", "studio.runStatus.failureKeyRejected", "studio.runStatus.failureOpenAiKeyRejected",
  "studio.runStatus.failureNoCredit", "studio.runStatus.failureClaudeSignIn", "studio.runStatus.failureCodexSignIn"] as const
export function agentChatFailureBanner(message: string) {
  return TOLD_BY_THE_TURN.some(key => message === studioT(key)) ? null : message
}

/** What WebView2, Firefox, Safari and Node's fetch say when the request never got an answer. */
function isAgentChatTransportFailure(raw: string) {
  return /^(?:TypeError:\s*)?(?:failed to fetch|load failed|networkerror when attempting to fetch resource\.?|fetch failed(?::.*)?|network ?error|net::ERR_[A-Z_]+)$/iu.test(raw)
    || /\bECONN(?:REFUSED|RESET|ABORTED)\b|\bETIMEDOUT\b|\bEPIPE\b/u.test(raw)
}

function isHarnessFailureCode(raw: string) {
  return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?::\S*)?$/i.test(raw)
}

function humanizeHarnessFailure(raw: string) {
  // #154: a code stays a code ("code: not_signed_in"), never words made of it.
  if (isHarnessFailureCode(raw)) return studioT("studio.runFailure.codeDetail", { code: raw })
  return /[.!?]$/.test(raw) ? raw : `${raw}.`
}

export function buildAgentChatDesktopProtocolFailureCleanupIds(
  entryIds: AgentChatDesktopProtocolEntryIds,
): string[] {
  return buildAgentChatLifecycleFailureCleanupIds(entryIds)
}

function buildAgentChatDesktopProtocolCompletedEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatDesktopProtocolEntryIds
  answeredAt: string
  assistantBody: string
  runId: string | null | undefined
  assistantTechnicalStatus?: StudioChatRunLocalEntry["assistantTechnicalStatus"]
}): StudioChatRunLocalEntry[] {
  return buildAgentChatLifecycleCompletedEntries({
    draft: input.draft,
    entryIds: input.entryIds,
    assistantBody: input.assistantBody,
    assistantCreatedAt: input.answeredAt,
    runId: input.runId,
    assistantTechnicalStatus: input.assistantTechnicalStatus,
  })
}

function readAgentChatDesktopProtocolAssistantTechnicalStatus(
  projection: CodevalancheAgentStudioProjection,
): StudioChatRunLocalEntry["assistantTechnicalStatus"] | undefined {
  const result = projection.externalDiffDecision?.result
  if (result === "applied" || result === "rejected" || result === "failed") return result
  return undefined
}
