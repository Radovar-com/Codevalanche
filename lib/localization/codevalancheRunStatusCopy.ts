import { getCodevalancheTimePresentation } from "./codevalancheLocalePresentationRef.ts"
import { formatCodevalancheDateTime } from "./codevalancheTimeFormat.ts"
import type { CodevalancheTranslator } from "./codevalancheLocaleMessages.ts"
import { CODEVALANCHE_ENGLISH_TEXTS } from "./codevalancheEnglishTexts.ts"

/**
 * The sentences a finished turn writes into, or reads back out of, a transcript.
 *
 * Measured on 0.2.6475, 2026-09-04 (handoff section 4.2): fifteen of these
 * literals read Romanian inside an English interface -- "Am lucrat pe cererea
 * ta in proiect.", "Fisiere atinse: ...", "Modificarile au fost aplicate." --
 * because they were authored as server-side string literals and the
 * localization scanner reads only `.tsx`. They now live in the Studio bundles
 * with `en` and `ro` authored, and every site resolves them through here.
 *
 * Two rules this module encodes:
 *
 *  - The ENGLISH bundle is a static import, not a translator lookup. A
 *    transcript summary is persisted bytes written on a server request that has
 *    no locale runtime; a lazily registered bundle would resolve to the bare
 *    key and put `studio.runStatus.changesApplied` in front of the user. The
 *    static import cannot fail.
 *  - A caller that HAS a translator (a mounted surface) may pass it, and the
 *    reader's language wins. Callers that write persisted bytes deliberately do
 *    not pass one, so the stored transcript stays a stable English byte the way
 *    every other persisted `summary` does.
 */
const CONVERSATION_LIMIT_KEYS = [
  "studio.conversationAdvisory.stopped", "studio.conversationAdvisory.reset", "studio.conversationAdvisory.resetUnknown", "studio.conversationAdvisory.resetPassed",
  "studio.conversationAdvisory.wait", "studio.conversationAdvisory.resumesAutomatically", "studio.conversationAdvisory.limit", "studio.conversationAdvisory.weekly", "studio.conversationAdvisory.session",
  "studio.conversationAdvisory.closeToLimit", "studio.conversationAdvisory.closeToFiveHour", "studio.conversationAdvisory.closeToWeekly",
  "studio.conversationAdvisory.keepWorking",
] as const

export type CodevalancheRunStatusKey =
  | (typeof CONVERSATION_LIMIT_KEYS)[number]
  | "studio.mission.closed.detail"
  | "studio.runStatus.changesApplied"
  | "studio.runStatus.changesReadyForReview"
  | "studio.runStatus.changesRejected"
  | "studio.runStatus.codexQuotaRefusal"
  | "studio.runStatus.codexQuotaRefusalNamed"
  | "studio.runStatus.filesTouched"
  | "studio.runStatus.noFilesChanged"
  | "studio.runStatus.preparedChanges"
  | "studio.runStatus.reviewFromRunControls"
  | "studio.runStatus.runDidNotSucceed"
  | "studio.runStatus.workedOnRequest"
  | "studio.runStatus.workedOnRequestWithModel"
  | "studio.runStatus.workspaceFiles"
  | "studio.runStatus.runStopped"
  | "studio.runStatus.runFailedBecause"
  // The outcome lines an automation run writes into its thread (`_runner.ts` `buildAutomationRunFallbackBody`, and the native runtime's port of it).
  | "studio.runStatus.automationNoFindings"
  | "studio.runStatus.automationProposedChange"
  | "studio.runStatus.automationRunFailed"
  | "studio.runStatus.automationUnknownReason"
  | "studio.runStatus.failureStoppedOrTimedOut"
  | "studio.runStatus.failureUsageLimit"
  | "studio.runStatus.failureSignInRequired"
  | "studio.runStatus.failureProviderUnavailable"
  | "studio.runStatus.failureModelBinding"
  | "studio.runStatus.failureClaudeModelId"
  | "studio.runStatus.failureClaudeSignIn"
  | "studio.runStatus.failureCodexSignIn"
  | "studio.runStatus.failureCodexThreadBusy"
  | "studio.runStatus.failureNativeRuntimeIdentity"
  | "studio.runStatus.failureCompactThread"
  | "studio.runStatus.failureCompactIncomplete"
  | "studio.runStatus.failureCompactFailed"
  | "studio.runStatus.failureCompactArguments"
  | "studio.runStatus.interruptedContinued"
  | "studio.runStatus.interruptedRepeated"
  | "studio.runStatus.interruptedChecked"
  | "studio.runStatus.stoppedWithoutAnswer"
  | "studio.runStatus.interruptedWithoutAnswer"
  | "studio.runStatus.stopRequestedWithoutAnswer"
  | "studio.runStatus.closedWithoutAnswer"
  // Lot C — C1 (Q11): the changed-files list of a turn in a project without git.
  | "studio.runStatus.changedFilesWithoutGit"
  // Lot D — D6 (Q84): the "No files changed" receipt; (Q83) a vendor's endings.
  | "studio.runStatus.receiptNoChangeEditAsked"
  | "studio.runStatus.receiptNoChangeEditAskedGitIgnored"
  | "studio.runStatus.receiptNoChangeClaimed"
  | "studio.runStatus.receiptNoChangeClaimedGitIgnored"
  | "studio.runStatus.receiptWriteReportedNoChange"
  | "studio.runStatus.receiptWriteReportedNoChangeGitIgnored"
  | "studio.runStatus.receiptPathsAndMore"
  | "studio.runStatus.failureProviderRateLimited"
  | "studio.runStatus.failureProviderNoCredit"
  // COR-W (5 Dec 2026): a local model's run, with the model or architecture named.
  | "studio.runStatus.failureLocalModelDownloadingNamed"
  | "studio.runStatus.failureLocalModelArchitectureNamed"
  // Lot E — E4 (F16): a turn that ended without an answer, for either harness.
  | "studio.runStatus.failureNoAnswer"
  | "studio.runStatus.failureCodexHome"
  | "studio.runStatus.failureAgentHelperStopped"
  | "studio.runStatus.failureAgentStartTimedOut"
  | "studio.runStatus.failureCodexGuardBusy"
  | "studio.runStatus.failureWorkspacePreparation"
  // Item 1b (7 Oct 2026): the attachment Codex never confirmed -- a notice on a
  // completed turn, and the sentence for runs recorded as failed before that.
  | "studio.runStatus.failureAttachmentNotConfirmed"
  | "studio.runStatus.attachmentsNotConfirmed"
  // Live bug #36 (10 Oct 2026): a run that waited out its CLI's update.
  | "studio.runStatus.failureHarnessUpdating"
  // #140 (12 Oct 2026): a turn refused because it carried no words it could read.
  | "studio.runStatus.failureTextRequired"
  // #152 (12 Oct 2026): the first Claude sign-in refusal after the app started.
  | "studio.runStatus.failureClaudeStillStarting"
  // F2 (10 Oct 2026): a Codex turn whose process was not confirmed closed.
  | "studio.runStatus.codexProcessNotConfirmedClosed"
  // Connections: an external agent's turn whose process was not confirmed closed.
  | "studio.runStatus.agentProcessNotConfirmedClosed"
  // #155 (12 Oct 2026): see CODEVALANCHE_RUN_FAILURE_CODE_SENTENCE_KEYS.
  | (typeof CODEVALANCHE_RUN_FAILURE_CODE_SENTENCE_KEYS)[number]
  | "studio.failure.codeLine"

/**
 * #155 (12 Oct 2026): the sentences of the codes that had copy of their own --
 * English on every interface before -- and of the failure classes of the codes
 * that reached the conversation raw ("The run failed: <code>", 96 of 107
 * measured codes), and the neutral sentence for a code in no class. The English
 * is repeated in `CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES`, byte for byte.
 */
const CODEVALANCHE_RUN_FAILURE_CODE_SENTENCE_KEYS = [
  "studio.runStatus.failureConnectionUnavailable",
  "studio.runStatus.failureConnectionAuthMethod",
  "studio.runStatus.failureNativePermissionRequired",
  "studio.runStatus.failureNativePermissionInvalid",
  "studio.runStatus.failureConnectionApiKeyRequired",
  "studio.runStatus.failureClaudeEndedUnexplained",
  "studio.runStatus.failureVoiceToolUse",
  "studio.runStatus.failureOpenAiKeyRejected",
  "studio.runStatus.failureClaudeNotStarted",
  "studio.runStatus.failureNoProjectHarness",
  "studio.runStatus.failureGeminiNotStarted",
  "studio.runStatus.failureGeminiSignedOut",
  "studio.runStatus.failureClaudeRateLimited",
  "studio.runStatus.failureRateLimited",
  "studio.runStatus.failureFolderBusy",
  "studio.runStatus.failureWorkPlaceChanged",
  "studio.runStatus.failureRecordTooLarge",
  // 22 Dec 2026: the rest of `transcript.rs` `unanswered_failure`'s sentences,
  // written alone in English; read in the reader's language (a paired PC too).
  "studio.runStatus.failureUnanswered",
  "studio.runStatus.failureLocalEngineNotStarted",
  "studio.runStatus.failureLocalEngineRefused",
  "studio.runStatus.failureLocalTurnReleased",
  "studio.runStatus.failureLocalRequestTooLarge",
  "studio.runStatus.failureModelNotOffered",
  "studio.runStatus.failureClaudeTooOld",
  "studio.runStatus.failureLocalTerminalDisabled",
  "studio.runStatus.failureLocalModelNoMessage",
  "studio.runStatus.failureLocalModelNotInstalled",
  // COR-W (5 Dec 2026).
  "studio.runStatus.failureLocalModelDownloading",
  "studio.runStatus.failureLocalModelArchitecture",
  "studio.runStatus.failureLocalModelFileIncomplete",
  "studio.runStatus.failureLocalModelOutOfMemory",
  "studio.runStatus.failureLocalAnswerCap",
  "studio.runStatus.failureLocalAnswerRepetition",
  "studio.runStatus.failureLocalAnswerStalled",
  "studio.runStatus.failureConnectionLost",
  "studio.runStatus.failureCodexJournalStalled",
  "studio.runStatus.failureWorkspaceQueueInvalid",
  "studio.runStatus.failureDataFromNewerVersion",
  "studio.runStatus.failureDataNotSaved",
  "studio.runStatus.failureDataDiskUnavailable",
  "studio.runStatus.failureDataAlreadyOpen",
  "studio.runStatus.failureDataDamaged",
  "studio.runStatus.failureDataNotOurs",
  "studio.runStatus.failureDataChangedElsewhere",
  "studio.runStatus.failureDataClosed",
  "studio.runStatus.failureTerminalCommandMissing",
  "studio.runStatus.failureTerminalDenied",
  "studio.runStatus.failureNoVerifiedDiff",
  "studio.runStatus.failureVerificationCommandMissing",
  "studio.runStatus.failureDiffVerificationApproval",
  "studio.runStatus.failureInterruptedByRestart",
  "studio.runStatus.failureApprovalNeeded",
  // #195 (13 Oct 2026): an approval answered after the agent that asked was gone.
  "studio.runRefusal.answerNotNeeded",
  "studio.runStatus.failureCommandTimedOut",
  "studio.runStatus.failureServiceUnreachable",
  "studio.runStatus.failureContextWindow",
  "studio.runStatus.failureLocalContextTooSmall",
  "studio.runStatus.failureAccountChanged",
  "studio.runStatus.failureNoCredit",
  "studio.runStatus.failureBudgetExhausted",
  "studio.runStatus.failureWorkspaceBudgetExhausted",
  "studio.runStatus.failureHarnessStopped",
  "studio.runStatus.failureAgentGaveNoReason",
  "studio.runStatus.failureSessionUnconfirmed",
  "studio.runStatus.failureSessionGone",
  "studio.runStatus.failureCodexSettingsLinked",
  "studio.runStatus.failureClaudeSettingsLinked",
  "studio.runStatus.failureLocalEngine",
  "studio.runStatus.failurePathRefused",
  "studio.runStatus.failureFileUnavailable",
  "studio.runStatus.failureRunRecord",
  "studio.runStatus.failureHarnessBusy",
  // N25 (13 Oct 2026): the usage-limit pause's own refusals.
  "studio.runStatus.failureQuotaPauseDamaged",
  "studio.runStatus.failureQuotaPauseBusy",
  "studio.runStatus.failureQuotaPauseNotResumed",
  // Rust-authored refusals: `lib/agent/codevalancheRustFailureCodes.ts`.
  "studio.runStatus.failureLocalServerAddress",
  "studio.runStatus.failureLocalServerProtocol",
  "studio.runStatus.failureProviderDisabled",
  "studio.runStatus.failureProviderSettings",
  "studio.runStatus.failureRunFolder",
  "studio.runStatus.failureStepLimit",
  "studio.runStatus.failureSessionClosing",
  "studio.runStatus.failureContentDeclined",
  "studio.runStatus.failureStreamState", "studio.runStatus.failureResponseInvalid",
  "studio.runStatus.failureAttachmentsUnsupported",
  "studio.runStatus.failureRunRetired",
  "studio.runStatus.failureKeyRejected",
  "studio.runStatus.failureVerifierReadOnly",
  "studio.runStatus.failureUnknown",
] as const

export const CODEVALANCHE_RUN_STATUS_KEYS: readonly CodevalancheRunStatusKey[] = [
  "studio.runStatus.changesApplied",
  "studio.runStatus.changesReadyForReview",
  "studio.runStatus.changesRejected",
  "studio.runStatus.codexQuotaRefusal",
  "studio.runStatus.codexQuotaRefusalNamed",
  "studio.runStatus.filesTouched",
  "studio.runStatus.noFilesChanged",
  "studio.runStatus.preparedChanges",
  "studio.runStatus.reviewFromRunControls",
  "studio.runStatus.runDidNotSucceed",
  "studio.runStatus.workedOnRequest",
  "studio.runStatus.workedOnRequestWithModel",
  "studio.runStatus.workspaceFiles",
  "studio.runStatus.runStopped",
  "studio.runStatus.runFailedBecause",
  "studio.runStatus.automationNoFindings",
  "studio.runStatus.automationProposedChange",
  "studio.runStatus.automationRunFailed",
  "studio.runStatus.automationUnknownReason",
  "studio.runStatus.failureStoppedOrTimedOut",
  "studio.runStatus.failureUsageLimit",
  "studio.runStatus.failureSignInRequired",
  "studio.runStatus.failureProviderUnavailable",
  "studio.runStatus.failureModelBinding",
  "studio.runStatus.failureClaudeModelId",
  "studio.runStatus.failureClaudeSignIn",
  "studio.runStatus.failureCodexSignIn",
  "studio.runStatus.failureCodexThreadBusy",
  "studio.runStatus.failureNativeRuntimeIdentity",
  "studio.runStatus.failureCompactThread",
  "studio.runStatus.failureCompactIncomplete",
  "studio.runStatus.failureCompactFailed",
  "studio.runStatus.failureCompactArguments",
  "studio.runStatus.interruptedContinued",
  "studio.runStatus.interruptedRepeated",
  "studio.runStatus.interruptedChecked",
  "studio.runStatus.stoppedWithoutAnswer",
  "studio.runStatus.interruptedWithoutAnswer",
  "studio.runStatus.stopRequestedWithoutAnswer",
  "studio.runStatus.closedWithoutAnswer",
  // Lot C — C1 (Q11).
  "studio.runStatus.changedFilesWithoutGit",
  // Lot D — D6 (Q84, Q83).
  "studio.runStatus.receiptNoChangeEditAsked",
  "studio.runStatus.receiptNoChangeEditAskedGitIgnored",
  "studio.runStatus.receiptNoChangeClaimed",
  "studio.runStatus.receiptNoChangeClaimedGitIgnored",
  "studio.runStatus.receiptWriteReportedNoChange",
  "studio.runStatus.receiptWriteReportedNoChangeGitIgnored",
  "studio.runStatus.receiptPathsAndMore",
  "studio.runStatus.failureProviderRateLimited",
  "studio.runStatus.failureProviderNoCredit",
  // COR-W.
  "studio.runStatus.failureLocalModelDownloadingNamed",
  "studio.runStatus.failureLocalModelArchitectureNamed",
  // Lot E — E4 (F16).
  "studio.runStatus.failureNoAnswer",
  "studio.runStatus.failureCodexHome",
  "studio.runStatus.failureAgentHelperStopped",
  "studio.runStatus.failureAgentStartTimedOut",
  "studio.runStatus.failureCodexGuardBusy",
  "studio.runStatus.failureWorkspacePreparation",
  // Item 1b.
  "studio.runStatus.failureAttachmentNotConfirmed",
  "studio.runStatus.attachmentsNotConfirmed",
  // Live bug #36.
  "studio.runStatus.failureHarnessUpdating",
  // F2.
  "studio.runStatus.codexProcessNotConfirmedClosed",
  // Connections.
  "studio.runStatus.agentProcessNotConfirmedClosed",
  // #140.
  "studio.runStatus.failureTextRequired",
  // #152.
  "studio.runStatus.failureClaudeStillStarting",
  // #155.
  ...CODEVALANCHE_RUN_FAILURE_CODE_SENTENCE_KEYS,
  "studio.failure.codeLine",
]

/**
 * The opening sentences that mark a stored conversation body as the READABLE
 * assistant summary rather than a technical dump.
 *
 * The Romanian entries are not copy: they are bytes already persisted in every
 * profile written before 2026-09-05, when these sentences were authored as
 * server-side literals. Dropping them would make every existing summary stop
 * being recognised as readable. New bodies are written from the bundle.
 */
export const CODEVALANCHE_READABLE_ASSISTANT_BODY_PREFIXES: readonly string[] = [
  CODEVALANCHE_ENGLISH_TEXTS["studio.runStatus.workedOnRequest"],
  CODEVALANCHE_ENGLISH_TEXTS["studio.runStatus.preparedChanges"],
  "Am lucrat pe cererea ta in proiect.",
  "Am pregatit modificarile pentru proiect.",
]

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g

function interpolate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(PLACEHOLDER, (match, name: string) => (
    Object.hasOwn(values, name) ? values[name] as string : match
  ))
}

/**
 * The run-status sentence for `key`, in the reader's language when a translator
 * is supplied and in English otherwise.
 */
export function formatCodevalancheRunStatusCopy(
  key: CodevalancheRunStatusKey,
  values: Readonly<Record<string, string>> = {},
  translator?: CodevalancheTranslator | null,
): string {
  if (translator && translator.has(key)) return translator.t(key, values)
  const english: string = CODEVALANCHE_ENGLISH_TEXTS[key]
  return interpolate(english, values)
}

/** The sentence for a technical run status, or the "ready for review" default. */
export function formatCodevalancheRunTechnicalStatusCopy(
  status: "applied" | "rejected" | "failed" | null | undefined,
  translator?: CodevalancheTranslator | null,
): string {
  if (status === "applied") return formatCodevalancheRunStatusCopy("studio.runStatus.changesApplied", {}, translator)
  if (status === "rejected") return formatCodevalancheRunStatusCopy("studio.runStatus.changesRejected", {}, translator)
  if (status === "failed") return formatCodevalancheRunStatusCopy("studio.runStatus.runDidNotSucceed", {}, translator)
  return formatCodevalancheRunStatusCopy("studio.runStatus.changesReadyForReview", {}, translator)
}

/**
 * The run-status sentences a transcript body is built from, in the order a
 * body puts them.
 *
 * A body is stored English on purpose - see the module note above - so the
 * only place a reader's language can win is the render. That is what
 * `localizeCodevalancheRunStatusBody` below does, and this is the set of
 * sentences it knows how to recognise.
 */
const LOCALIZABLE_BODY_KEYS: readonly CodevalancheRunStatusKey[] = [
  ...CONVERSATION_LIMIT_KEYS,
  "studio.runStatus.receiptWriteReportedNoChange",
  "studio.runStatus.receiptWriteReportedNoChangeGitIgnored",
  "studio.runStatus.workedOnRequest",
  "studio.runStatus.workedOnRequestWithModel",
  "studio.runStatus.preparedChanges",
  "studio.runStatus.filesTouched",
  "studio.runStatus.reviewFromRunControls",
  "studio.runStatus.changesApplied",
  "studio.runStatus.changesReadyForReview",
  "studio.runStatus.changesRejected",
  "studio.runStatus.runDidNotSucceed",
  "studio.runStatus.runStopped",
  "studio.runStatus.interruptedContinued",
  "studio.runStatus.interruptedRepeated",
  "studio.runStatus.interruptedChecked",
  // Written alone by `transcript.rs` and `abandoned_settlement.rs` when a run
  // ended with no answer; read in the reader's language.
  "studio.runStatus.stoppedWithoutAnswer",
  "studio.runStatus.interruptedWithoutAnswer",
  "studio.runStatus.stopRequestedWithoutAnswer",
  "studio.runStatus.closedWithoutAnswer",
  "studio.runStatus.runFailedBecause",
  "studio.runStatus.automationNoFindings",
  "studio.runStatus.automationProposedChange",
  "studio.runStatus.automationRunFailed",
  // Lot C — C1 (Q11): written under a changed-files list that came from the
  // turn's own record, read in the reader's language.
  "studio.runStatus.changedFilesWithoutGit",
  // Lot D — D6 (Q84): the "No files changed" receipt was English in every
  // interface language. The two older sentences keep their exact bytes, so a
  // receipt persisted before this change reads in the reader's language too.
  "studio.runStatus.receiptNoChangeEditAsked",
  "studio.runStatus.receiptNoChangeEditAskedGitIgnored",
  "studio.runStatus.receiptNoChangeClaimed",
  "studio.runStatus.receiptNoChangeClaimedGitIgnored",
  // Item 1b: written under a COMPLETED answer whose attachments the harness
  // never confirmed; read in the reader's language.
  "studio.runStatus.attachmentsNotConfirmed",
  // F2: written under a turn whose Codex process was not confirmed closed.
  "studio.runStatus.codexProcessNotConfirmedClosed",
  // 10 Nov 2026: written alone for a run the provider refused with 429
  // (transcript.rs `unanswered_failure`); read in the reader's language.
  "studio.runStatus.failureRateLimited",
  "studio.runStatus.failureAgentHelperStopped",
  "studio.runStatus.failureAgentStartTimedOut",
  "studio.runStatus.failureFolderBusy",
  "studio.runStatus.failureWorkPlaceChanged",
  "studio.runStatus.failureRecordTooLarge",
  // 22 Dec 2026: the rest of `transcript.rs` `unanswered_failure`'s sentences,
  // written alone in English; read in the reader's language (a paired PC too).
  "studio.runStatus.failureUnanswered",
  "studio.runStatus.failureAgentGaveNoReason",
  "studio.runStatus.failureContentDeclined",
  "studio.runStatus.failureStepLimit",
  "studio.runStatus.failureProviderUnavailable",
  "studio.runStatus.failureLocalEngineNotStarted",
  "studio.runStatus.failureLocalEngineRefused",
  "studio.runStatus.failureLocalTurnReleased",
  "studio.runStatus.failureLocalRequestTooLarge",
  "studio.runStatus.failureModelNotOffered",
  "studio.runStatus.failureClaudeSettingsLinked",
  "studio.runStatus.failureCodexSettingsLinked",
  "studio.runStatus.failureConnectionLost",
  // Drum zi 28 Nov 2026: written alone for a Claude turn on a spent plan window.
  "studio.runStatus.failureUsageLimit",
]

/**
 * The two fragments a `{files}` value can itself be Codevalanche copy rather
 * than a file list, so that "Files touched: no files changed." does not render
 * half translated.
 */
const LOCALIZABLE_FILE_FRAGMENT_KEYS: readonly CodevalancheRunStatusKey[] = [
  "studio.runStatus.noFilesChanged",
  "studio.runStatus.workspaceFiles",
]

/**
 * The plain sentences a `{reason}` in "The run failed: {reason}" can be, one per
 * common failure class (L2-H). `formatCodevalancheAgentUserFacingError` writes
 * them in English into the transcript; the reader gets them in their language.
 * Any other reason -- a provider's own sentence -- is left exactly as recorded.
 */
export const CODEVALANCHE_RUN_FAILURE_CLASS_KEYS = [
  "studio.mission.closed.detail",
  "studio.runStatus.failureNativeRuntimeIdentity",
  "studio.runStatus.failureCompactThread",
  "studio.runStatus.failureCompactIncomplete",
  "studio.runStatus.failureCompactFailed",
  "studio.runStatus.failureCompactArguments",
  "studio.runStatus.failureStoppedOrTimedOut",
  "studio.runStatus.failureUsageLimit",
  "studio.runStatus.failureSignInRequired",
  "studio.runStatus.failureProviderUnavailable",
  "studio.runStatus.failureModelBinding",
  "studio.runStatus.failureClaudeModelId",
  // Q49: the harness-specific "sign in again" sentences.
  "studio.runStatus.failureClaudeSignIn",
  "studio.runStatus.failureCodexSignIn",
  "studio.runStatus.failureCodexThreadBusy",
  // Lot E — E4 (F16): a turn that ended without an answer, for either harness.
  "studio.runStatus.failureNoAnswer",
  "studio.runStatus.failureCodexHome",
  "studio.runStatus.failureAgentHelperStopped",
  "studio.runStatus.failureAgentStartTimedOut",
  "studio.runStatus.failureCodexGuardBusy",
  "studio.runStatus.failureWorkspacePreparation",
  "studio.runStatus.failureAttachmentNotConfirmed",
  "studio.runStatus.failureHarnessUpdating",
  "studio.runStatus.codexProcessNotConfirmedClosed",
  // Connections: an external agent's process that was not confirmed closed.
  "studio.runStatus.agentProcessNotConfirmedClosed",
  // #140.
  "studio.runStatus.failureTextRequired",
  // #152.
  "studio.runStatus.failureClaudeStillStarting",
  // #155.
  ...CODEVALANCHE_RUN_FAILURE_CODE_SENTENCE_KEYS,
] as const satisfies readonly CodevalancheRunStatusKey[]

/**
 * Q49: the English bytes the Claude sign-in failure was written with before it
 * had a bundle sentence. Transcripts persisted before then still carry them;
 * they read as the current sentence in the reader's language.
 */
const RETIRED_FAILURE_REASON_SENTENCES: ReadonlyMap<string, CodevalancheRunFailureClassKey> = new Map([
  ["Something went wrong (the run stopped).", "studio.runStatus.failureUnknown"],
  ["The Claude CLI is signed out. Sign in under AI Providers, then run this again.", "studio.runStatus.failureClaudeSignIn"],
])

/**
 * The page was "AI Providers", and in a few sentences "AI Connections", until
 * Maintainer named it "Your AIs" (3 Nov 2026). Stored transcripts keep the old
 * English bytes; they read as the current sentence in the reader's language.
 */
const RENAMED_PAGE_FAILURE_SENTENCES: ReadonlyMap<string, CodevalancheRunFailureClassKey> = new Map([
  ["The connection to the AI service was lost for over a minute, so this reply stopped. Check your internet, then send your message again.", "studio.runStatus.failureConnectionLost"],
  ["Claude isn't signed in, or its sign-in expired. Sign in again under AI Providers, then run this again.", "studio.runStatus.failureClaudeSignIn"],
  ["Codex isn't signed in, or its sign-in expired. Sign in again under AI Providers, then run this again.", "studio.runStatus.failureCodexSignIn"],
  ["The Claude CLI ended the run without explaining why. Try again; if it repeats, check the CLI is signed in and up to date under AI Providers.", "studio.runStatus.failureClaudeEndedUnexplained"],
  ["The OpenAI API key was not accepted. Check the key under AI Providers, then run this again.", "studio.runStatus.failureOpenAiKeyRejected"],
  ["Claude Code could not be started. Check that it is installed (you can install it under AI Providers), then try again.", "studio.runStatus.failureClaudeNotStarted"],
  ["The AI app's account changed or is no longer available. Check the account under AI Providers, then try again.", "studio.runStatus.failureAccountChanged"],
  ["The AI app stopped unexpectedly before the task finished. Try again; if it keeps happening, check the app under AI Providers.", "studio.runStatus.failureHarnessStopped"],
  ["This connection cannot start a new task. Open AI Connections to check or enable it, then try again.", "studio.runStatus.failureConnectionUnavailable"],
  ["This connection could not verify the authentication method required by this AI app. Choose a verified connection in AI Connections.", "studio.runStatus.failureConnectionAuthMethod"],
  ["This connection needs its own API key. Add the key in AI Connections, then try again.", "studio.runStatus.failureConnectionApiKeyRequired"],
])

// Only exact internal sentences are rewritten; vendor-authored explanations stay intact.
const NATIVE_REFUSAL_REASON_SENTENCES: ReadonlyMap<string, CodevalancheRunFailureClassKey> = new Map(
  ([
    ["native_permission_required", "Select a native permission profile for this harness, then submit the run again.", "studio.runStatus.failureNativePermissionRequired"],
    ["native_permission_invalid", "The saved native permission profile does not match this harness. Select a current profile and submit again.", "studio.runStatus.failureNativePermissionInvalid"],
    ["claude_cli_api_key_required", "Anthropic BYOK execution requires the current Anthropic API key and never falls back to a Claude subscription credential.", "studio.runStatus.failureConnectionApiKeyRequired"],
  ] as const).flatMap(([code, sentence, key]) => [[sentence, key], [`${sentence} (${code})`, key]] as const),
)

/**
 * Q49: which failure line asks the person to sign in again, whatever language
 * it was rendered in. A surface uses it to offer the way to AI Providers
 * beside the sentence. The body is checked line by line against the English
 * bytes, the retired English bytes, and the reader's own sentence.
 */
const CODEVALANCHE_RUN_SIGN_IN_FAILURE_KEYS = [
  "studio.runStatus.failureSignInRequired",
  "studio.runStatus.failureClaudeSignIn",
  "studio.runStatus.failureCodexSignIn",
  "studio.runStatus.failureKeyRejected",
] as const satisfies readonly CodevalancheRunFailureClassKey[]

export function isCodevalancheRunSignInFailureBody(
  body: string,
  translator?: CodevalancheTranslator | null,
): boolean {
  const text = String(body || "")
  if (!text.trim()) return false
  for (const key of CODEVALANCHE_RUN_SIGN_IN_FAILURE_KEYS) {
    if (text.includes(CODEVALANCHE_ENGLISH_TEXTS[key])) return true
    if (translator && translator.has(key) && text.includes(translator.t(key))) return true
  }
  for (const retired of RETIRED_FAILURE_REASON_SENTENCES.keys()) {
    if (text.includes(retired)) return true
  }
  for (const [sentence, key] of RENAMED_PAGE_FAILURE_SENTENCES) {
    if ((CODEVALANCHE_RUN_SIGN_IN_FAILURE_KEYS as readonly string[]).includes(key) && text.includes(sentence)) return true
  }
  return false
}

type CodevalancheRunFailureClassKey = (typeof CODEVALANCHE_RUN_FAILURE_CLASS_KEYS)[number]

type BodySentenceMatcher = Readonly<{
  key: CodevalancheRunStatusKey
  pattern: RegExp
  placeholders: readonly string[]
}>

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * An English template compiled into an anchored matcher.
 *
 * The literal segments are escaped and matched exactly; each `{name}` becomes
 * a non-greedy capture. Anchoring at both ends is what keeps this from
 * rewriting a line that merely contains the sentence.
 */
function compileBodySentenceMatcher(key: CodevalancheRunStatusKey): BodySentenceMatcher {
  const template: string = CODEVALANCHE_ENGLISH_TEXTS[key]
  const placeholders: string[] = []
  let pattern = ""
  let cursor = 0
  PLACEHOLDER.lastIndex = 0
  for (let match = PLACEHOLDER.exec(template); match; match = PLACEHOLDER.exec(template)) {
    pattern += escapeRegExp(template.slice(cursor, match.index))
    pattern += "(.+?)"
    placeholders.push(match[1] as string)
    cursor = match.index + match[0].length
  }
  pattern += escapeRegExp(template.slice(cursor))
  return Object.freeze({ key, pattern: new RegExp(`^${pattern}$`, "u"), placeholders })
}

const BODY_SENTENCE_MATCHERS: readonly BodySentenceMatcher[] =
  LOCALIZABLE_BODY_KEYS.map(compileBodySentenceMatcher)

// #155: "The run failed: <sentence>", a blank line, then "Error code: <code>".
const RUN_FAILED_LINE = compileBodySentenceMatcher("studio.runStatus.runFailedBecause")
const FAILURE_CODE_LINE = compileBodySentenceMatcher("studio.failure.codeLine")
const MACHINE_CODE = /^[\w.:/-]+$/u

/**
 * Q83 (lot D — D6): the endings Codevalanche writes for a provider that kept
 * limiting requests, or whose account has no credit left. Unlike the classes
 * above they NAME the provider, so they are matched as templates and the
 * provider's name is carried over exactly as it was written.
 */
const CODEVALANCHE_RUN_PROVIDER_FAILURE_KEYS = [
  "studio.runStatus.failureProviderRateLimited",
  "studio.runStatus.failureProviderNoCredit",
  // COR-W (5 Dec 2026): the reasons a local model could not run that name the
  // model or its architecture (`transcript.rs` writes the engine's sentence).
  "studio.runStatus.failureLocalModelDownloadingNamed",
  "studio.runStatus.failureLocalModelArchitectureNamed",
] as const satisfies readonly CodevalancheRunStatusKey[]

const PROVIDER_FAILURE_MATCHERS: readonly BodySentenceMatcher[] =
  CODEVALANCHE_RUN_PROVIDER_FAILURE_KEYS.map(compileBodySentenceMatcher)

/** Q84: "`a`, `b`, `c` and 2 more" — the receipt's list of unchecked regions. */
const PATHS_AND_MORE = /^(.+) and (\d+) more$/u

function localizeFragment(name: string, value: string, translator: CodevalancheTranslator): string {
  if (name === "limit") {
    for (const key of ["studio.conversationAdvisory.limit", "studio.conversationAdvisory.weekly", "studio.conversationAdvisory.session"] as const) {
      if (value === CODEVALANCHE_ENGLISH_TEXTS[key]) return translator.t(key)
    }
  }
  if (name === "time" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))) {
    return formatCodevalancheDateTime(value, { ...getCodevalancheTimePresentation(), locale: translator.locale })
  }
  const fragmentKeys: readonly CodevalancheRunStatusKey[] = name === "files"
    ? LOCALIZABLE_FILE_FRAGMENT_KEYS
    : name === "reason" ? CODEVALANCHE_RUN_FAILURE_CLASS_KEYS : []
  for (const key of fragmentKeys) {
    if (value === CODEVALANCHE_ENGLISH_TEXTS[key]) return formatCodevalancheRunStatusCopy(key, {}, translator)
  }
  // The native and Node runners both write "unknown error" when a failed automation run recorded no reason.
  if (name === "reason" && value === "unknown error") return formatCodevalancheRunStatusCopy("studio.runStatus.automationUnknownReason", {}, translator)
  const retired = name === "reason" ? RETIRED_FAILURE_REASON_SENTENCES.get(value) ?? RENAMED_PAGE_FAILURE_SENTENCES.get(value) ?? NATIVE_REFUSAL_REASON_SENTENCES.get(value) : undefined
  if (retired) return formatCodevalancheRunStatusCopy(retired, {}, translator)
  // Lot D — D6. The paths themselves are never translated; only the count is.
  if (name === "paths" || name === "ignoredPaths") {
    const more = PATHS_AND_MORE.exec(value)
    return more
      ? formatCodevalancheRunStatusCopy("studio.runStatus.receiptPathsAndMore", { paths: more[1]!, count: more[2]! }, translator)
      : value
  }
  if (name === "reason") {
    for (const matcher of PROVIDER_FAILURE_MATCHERS) {
      const match = matcher.pattern.exec(value)
      if (!match) continue
      const values: Record<string, string> = {}
      matcher.placeholders.forEach((placeholder, index) => {
        values[placeholder] = match[index + 1] as string
      })
      return formatCodevalancheRunStatusCopy(matcher.key, values, translator)
    }
  }
  return value
}

/**
 * A stored transcript body, rendered in the reader's language.
 *
 * Why here and not at the write: a transcript body is persisted bytes. The
 * eleven production call sites of `formatCodevalancheRunStatusCopy` all write
 * such bytes - four on the server, where no locale runtime exists at all, and
 * the rest into the localStorage outbox that is replayed into the server
 * ledger - so localizing the WRITE would put one reader's language into a
 * record every other reader, and every non-TypeScript consumer, reads back.
 * Localizing the RENDER leaves the bytes stable and still gives the reader
 * their own language, which is the only thing they can actually see.
 *
 * Line by line, anchored, and conservative: a line that is not one of the
 * known sentences is returned untouched, so a model's prose or a diff
 * survives byte-for-byte. A body written before this change is the same
 * English bytes, so it localizes too.
 *
 * Blast radius, stated plainly: this function rewrites ANY line it is given
 * that is exactly one of the known sentences, whoever wrote it. It does not
 * know the author. Keeping a reader's own words out of it is the CALLER's
 * job, and both transcript seams in CodevalancheStudioChatPanel.tsx do it by
 * gating on `role === "assistant"`; a user row is passed through untouched.
 * `tests/codevalanche-run-status-body-localization.test.mts` pins that gate.
 */
export function localizeCodevalancheRunStatusBody(
  body: string,
  translator?: CodevalancheTranslator | null,
): string {
  if (!translator) return body
  const lines = body.split("\n")
  const literal = markdownCodeLines(lines)
  const rendered = lines
    .map((line, index): string | null => {
      // Code is the author's bytes: a receipt sentence quoted in a code block
      // or code span is an example, not a status (Astra bug 21).
      if (literal[index]) return line
      // #155: the code line under a failed run's sentence, and only there -- a
      // model's own "Error code:" prose is never rewritten. The code itself never is.
      const code = index >= 2 && lines[index - 1] === "" && RUN_FAILED_LINE.pattern.test(lines[index - 2]!)
        ? FAILURE_CODE_LINE.pattern.exec(line)?.[1]
        : undefined
      if (code && MACHINE_CODE.test(code)) return null // the code stays in the logs, not in the reader's transcript
      const renamed = RENAMED_PAGE_FAILURE_SENTENCES.get(line)
      if (renamed) return formatCodevalancheRunStatusCopy(renamed, {}, translator)
      for (const matcher of BODY_SENTENCE_MATCHERS) {
        const match = matcher.pattern.exec(line)
        if (!match) continue
        const values: Record<string, string> = {}
        matcher.placeholders.forEach((name, index) => {
          const captured = match[index + 1] as string
          values[name] = localizeFragment(name, captured, translator)
        })
        return formatCodevalancheRunStatusCopy(matcher.key, values, translator)
      }
      return line
    })
  const kept = rendered.filter((line): line is string => line !== null)
  // Dropping the code line leaves the blank line that preceded it at the end.
  return (kept.length < rendered.length ? kept.join("\n").replace(/\n+$/u, "") : kept.join("\n"))
}

/**
 * Which lines sit inside Markdown code: fenced blocks (``` or ~~~, closed by a
 * fence of the same character at least as long, or left open to the end) and
 * code spans that continue over lines within one paragraph. Conservative: a
 * line counted as code is only left as written.
 */
function markdownCodeLines(lines: readonly string[]): boolean[] {
  const literal = lines.map(() => false)
  let fence: { char: string; length: number } | null = null
  let span = 0
  lines.forEach((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (fence) {
      literal[index] = true
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null
      return
    }
    if (span === 0) {
      const open = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
      if (open && !(open[1]![0] === "`" && line.slice(open[0].length).includes("`"))) {
        fence = { char: open[1]![0]!, length: open[1]!.length }
        literal[index] = true
        return
      }
    }
    if (line.trim() === "") { span = 0; return }
    // Walk backtick runs: a run opens a span that only a run of the same length closes.
    const startedInside = span > 0
    for (const run of line.match(/`+/gu) ?? []) {
      if (span === 0) span = run.length
      else if (run.length === span) span = 0
    }
    if (startedInside || span > 0) literal[index] = true
  })
  return literal
}
