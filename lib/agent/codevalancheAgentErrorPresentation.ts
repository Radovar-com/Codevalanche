import { redactAgentDiagnosticText as redactCodevalancheAgentUserFacingErrorText } from "./codevalancheSecretLikeRedaction.ts"
import { CODEVALANCHE_RUST_ENGINE_GONE_SENTENCE, CODEVALANCHE_RUST_FAILURE_CODE_ENTRIES, CODEVALANCHE_RUST_RUN_FOLDER_SENTENCE } from "./codevalancheRustFailureCodes.ts"

const ERROR_DETAIL_MAX_LENGTH = 260
const ANSI_COLOR_ESCAPE_PATTERN = new RegExp(String.raw`\x1b\[[0-9;]*m`, "g")

export { redactCodevalancheAgentUserFacingErrorText }

export function formatCodevalancheAgentUserFacingError(input: string | null | undefined): string {
  const normalized = redactCodevalancheAgentUserFacingErrorText(String(input || "").replace(ANSI_COLOR_ESCAPE_PATTERN, ""))
    .replace(/\r\n/g, "\n")
    .trim()

  if (!normalized) return "Codevalanche could not complete the action. Check the latest run evidence and try again."

  const knownMessage = formatKnownCodevalancheAgentError(normalized)
  if (knownMessage) return knownMessage

  // A harness that failed with an API error body hands us JSON. Measured on
  // 0.2.6481, 2026-09-04: a Codex run on a local model showed
  // `{"error":{"code":"context_window_exceeded","effectiveContextTokens":8192,
  // "message":"The prompt is 8916 tokens, ..."}}` verbatim, truncated
  // mid-key. The sentence inside is the one the user needs.
  const embedded = extractCodevalancheAgentErrorBodyMessage(normalized)
  if (embedded) return formatCodevalancheAgentUserFacingError(embedded)

  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !isStackTraceLine(line))

  const firstUsefulLine = lines[0] || "Codevalanche could not complete the action."
  return truncateCodevalancheAgentErrorDetail(firstUsefulLine.replace(/^Error:\s*/i, "").replace(/:\s*Error:\s*/i, ": "))
}

/**
 * A failure the user can read, from the code AND the message the site recorded.
 *
 * Measured (report D22/D31, 2026-09-04): the studio timeline joined them as
 * `${code}: ${message}` and handed the join to the formatter, so a failure
 * read "claude_cli_spawn_failed: spawn claude ENOENT" -- the raw identifier
 * first, the sentence second, and the exact-match copy table never fired
 * because the string was no longer the bare code.
 *
 * The order is the one the run transcript already used: the sentence, then
 * the code in brackets for a bug report to quote. A code that HAS copy wins
 * outright -- its sentence names the remedy, which the site's message does
 * not. A code with no copy never appears alone in front of the user.
 */
export function describeCodevalancheAgentFailure(
  code: string | null | undefined,
  message: string | null | undefined,
): string | null {
  const failureCode = String(code || "").trim()
  const detail = String(message || "").trim()
  if ((failureCode === "codex_cli_compact_failed" || failureCode === "codex_cli_compaction_failed")
    && detail && !BARE_FAILURE_CODE.test(detail)) {
    const nativeWords = redactCodevalancheAgentUserFacingErrorText(detail.replace(ANSI_COLOR_ESCAPE_PATTERN, ""))
    return nativeWords.includes(failureCode) ? nativeWords : `${nativeWords} (${failureCode})`
  }
  // Lot F-B — B3: the harness's own words, as it wrote them. See below.
  const reported = CODEVALANCHE_AGENT_REPORTED_FAILURE_CODES.has(failureCode.split(":", 1)[0]!)
  if ((reported || CODEVALANCHE_AGENT_NATIVE_MESSAGE_FAILURE_CODES.has(failureCode)) && detail && !BARE_FAILURE_CODE.test(detail)) {
    const nativeWords = formatCodevalancheAgentNativeHarnessMessage(detail)
    if (nativeWords) return nativeWords.includes(failureCode) ? nativeWords : `${nativeWords} (${failureCode})`
  }
  if (reported) return `${CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureAgentGaveNoReason"]} (${failureCode})`
  if (failureCode) {
    const known = formatCodevalancheAgentUserFacingError(failureCode)
    if (known !== failureCode) return known
    // A class sentence (below) names what happened, not which failure it was,
    // so the details keep the code beside it for a bug report to quote. The
    // run's transcript line takes the sentence alone (`_runtimeTranscript.ts`).
    const byClass = formatCodevalancheAgentFailureClassSentence(failureCode, detail)
    if (byClass) return `${byClass} (${failureCode})`
  }
  // #155 (12 Oct 2026): a code with no copy, no class and no words beside it
  // reads as the neutral sentence, never as the code alone. RETIRED HERE:
  // "claude_full_question_resume_session_missing" as the whole detail.
  if (!detail) return failureCode ? `${CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[UNKNOWN_FAILURE_KEY]} (${failureCode})` : null
  const sentence = formatCodevalancheAgentUserFacingError(detail)
  if (BARE_FAILURE_CODE.test(sentence)) {
    const codes = [...new Set([failureCode, sentence].filter(Boolean))].join(", ")
    return `${CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[UNKNOWN_FAILURE_KEY]} (${codes})`
  }
  if (!failureCode || sentence.includes(failureCode)) return sentence
  return `${sentence} (${failureCode})`
}

/** #155: the English of `studio.failure.codeLine`, the support line under a failure. */
const CODEVALANCHE_AGENT_FAILURE_CODE_LINE_PREFIX = "Error code: "

/**
 * #155 (12 Oct 2026): the reason a failed run's transcript line gives when its
 * code has no copy, no class, and the site recorded no words of its own: the
 * neutral sentence, then the code on a line of its own, the way the update
 * notice shows its code (lane U, F1(c)). Measured: 96 of 107 failure codes
 * reached the conversation as "The run failed: <code>". The reader's language
 * is applied at render (`localizeCodevalancheRunStatusBody`), the code line
 * included. A reason that is words, not a code, is kept as it was recorded.
 */
export function formatCodevalancheAgentUnknownRunFailure(code: string): string {
  const reason = code.trim()
  if (!reason || /\s/u.test(reason)) return reason
  return `${CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[UNKNOWN_FAILURE_KEY]}\n\n${CODEVALANCHE_AGENT_FAILURE_CODE_LINE_PREFIX}${reason}`
}

/**
 * #155: the bundle key of the sentence this module would show for a bare code
 * -- its own copy or its failure class -- for a surface that renders in the
 * reader's language (the chat header's error bar). Null when the code has
 * neither; the caller then says its own neutral sentence.
 */
/** Registered server copy; mounted readers resolve its code/sentence in their own locale. */
export function formatCodevalancheAgentExecutionRefusal(code: string): string {
  return formatCodevalancheAgentFailureClassSentence(code) ?? formatCodevalancheAgentUserFacingError(code)
}

export function readCodevalancheAgentFailureSentenceKey(code: string | null | undefined): CodevalancheAgentFailureClassKey | null {
  const bare = String(code || "").trim()
  if (!BARE_FAILURE_CODE.test(bare)) return null
  const known = formatKnownCodevalancheAgentError(bare)
  const sentence = known ?? formatCodevalancheAgentFailureClassSentence(bare)
  if (!sentence) return null
  const entry = (Object.entries(CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES) as [CodevalancheAgentFailureClassKey, string][])
    .find(([, english]) => english === sentence)
  return entry ? entry[0] : null
}

/**
 * Lot F-B — B3 (9 Oct 2026): the failure codes whose recorded message IS the
 * native harness's own report -- what the CLI said when the turn failed --
 * rather than a sentence Codevalanche wrote.
 *
 * Measured: Codex's "stream disconnected before completion: idle timeout
 * waiting for SSE" reached the conversation as "The command timed out before
 * it could finish. Try a narrower command or increase the task timeout." The
 * generic formatter below matches "timeout" and network words ANYWHERE in the
 * text and replaces the whole report with one of its own sentences, and what
 * it does keep is cut to the first line and 260 characters. For these codes
 * the CLI's report is shown as written instead: every line, secret-like values
 * redacted and colour escapes dropped, nothing reworded. Only an absurd size
 * is bounded (`CODEVALANCHE_AGENT_NATIVE_MESSAGE_MAX_LENGTH`); the run keeps
 * the whole text in its failed tool call. A failure whose CLI said nothing
 * keeps Codevalanche's sentence for its code, as before.
 *
 * Codex: `codex_cli_run_failed` is the provider's code for a turn the CLI
 * failed with its own message (`codexCliRunFinalization.ts`
 * `classifyCliError`), and `codex_cli_api_credits_exhausted` is the same
 * report recognised as the account's credit refusal.
 *
 * Claude (lot F-A — F3/F4): `claude_cli_error_result` is the provider's code
 * for a turn the CLI failed with an error `result` that said something -- its
 * `result` text, its `errors[]`, the request's status and code
 * (`claudeCliChildFailure.ts` `fileClaudeCliFailureCode`).
 */
const CODEVALANCHE_AGENT_NATIVE_MESSAGE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "codex_cli_run_failed",
  "codex_cli_api_credits_exhausted",
  "claude_cli_error_result",
  "agent_usage_limit_reached",
])

/**
 * 26 Dec 2026: the codes that only say "the agent answered with an error"
 * (`runtime/agent_failure.rs` `REPORTED`, kept equal by
 * `tests/agents/codevalanche-agent-reported-failures.test.mts`). Their recorded
 * message is the agent's own reason, shown as written; without one the run
 * says the agent gave none.
 */
export const CODEVALANCHE_AGENT_REPORTED_FAILURE_CODES: ReadonlySet<string> = new Set([
  "acp_rpc_error",
  "acp_request_refused",
  "gemini_cli_nonzero_exit",
  "gemini_cli_turn_failed",
  "msp_rpc_error",
  "muse_turn_failed",
  "opencode_native_error",
  "pi_turn_failed",
  "rpc_error",
  // ZCode adds its own number after a colon: `zcode_native_turn_failed:1302`.
  "zcode_native_turn_failed",
])

/** B3: a native report longer than this is shown cut, with the cut marked; the run keeps it whole. */
const CODEVALANCHE_AGENT_NATIVE_MESSAGE_MAX_LENGTH = 4096

/**
 * B3: a native harness's failure report as the user reads it -- verbatim and
 * multi-line, with only secret-like values redacted, ANSI colour escapes and
 * Windows line ends normalised, and a report past
 * `CODEVALANCHE_AGENT_NATIVE_MESSAGE_MAX_LENGTH` cut with "…".
 */
function formatCodevalancheAgentNativeHarnessMessage(message: string | null | undefined): string {
  const text = redactCodevalancheAgentUserFacingErrorText(String(message || "").replace(ANSI_COLOR_ESCAPE_PATTERN, ""))
    .replace(/\r\n?/gu, "\n")
    .trim()
  if (text.length <= CODEVALANCHE_AGENT_NATIVE_MESSAGE_MAX_LENGTH) return text
  let end = CODEVALANCHE_AGENT_NATIVE_MESSAGE_MAX_LENGTH - 1
  // Never half of a surrogate pair.
  const unit = text.charCodeAt(end)
  if (unit >= 0xdc00 && unit <= 0xdfff) end -= 1
  return `${text.slice(0, end).trimEnd()}…`
}

/**
 * The codes with copy of their own. The sentences live in the class table
 * below so the reader's language applies at render; #155 (12 Oct 2026) moved
 * every one of them there -- they were English on every interface before.
 *
 * The Claude CLI's own codes: without copy the raw identifier reached the
 * transcript verbatim -- measured on 0.2.6473, 2026-09-04, where a failed run
 * read "claude_cli_external_agent_failed" to the user. Q49 (0.2.7811, 25 Sep
 * 2026): the harness-specific sign-in verdicts name the harness and the place to
 * fix it (the conversation draws an "Open AI Providers" button beside them).
 */
const KNOWN_FAILURE_SENTENCE_KEYS: ReadonlyMap<string, CodevalancheAgentFailureClassKey> = new Map([
  // Connections refusals use the same persisted-copy/render-locale path as
  // existing run failures; the executor has no authority over the reader locale.
  ["managed_connection_new_run_unavailable", "studio.runStatus.failureConnectionUnavailable"],
  ["connection_new_run_unavailable", "studio.runStatus.failureConnectionUnavailable"],
  ["native_default_configuration_unavailable", "studio.runStatus.failureConnectionUnavailable"],
  ["gemini_cli_native_source_required", "studio.runStatus.failureConnectionUnavailable"],
  ["gemini_cli_native_source_changed", "studio.runStatus.failureConnectionUnavailable"],
  ["zcode_native_source_unavailable", "studio.runStatus.failureConnectionUnavailable"],
  ["gemini_cli_connection_auth_method_unqualified", "studio.runStatus.failureConnectionAuthMethod"],
  ["acp_authentication_required", "studio.runStatus.failureConnectionAuthMethod"],
  ["native_default_route_unqualified", "studio.runStatus.failureModelBinding"],
  ["native_default_option_unqualified", "studio.runStatus.failureModelBinding"],
  ["native_source_context_changed", "studio.runStatus.failureAccountChanged"],
  ["native_source_reference_required", "studio.runStatus.failureAccountChanged"],
  ["connection_binding_unavailable", "studio.runStatus.failureAccountChanged"],
  ["automation_connection_binding_unavailable", "studio.runStatus.failureAccountChanged"],
  ["connection_run_lease_stale", "studio.runStatus.failureAccountChanged"],
  ["native_default_invalid_choice", "studio.runStatus.failureModelBinding"],
  ["native_default_attestation_required", "studio.runStatus.failureModelBinding"],
  ["native_source_retained_context_unqualified", "studio.runStatus.failureSessionGone"],
  // Connections: the external agents (ACP, Muse, OpenCode, Pi) refuse with their own codes and no
  // words beside them, so each one reads as the sentence of its class instead of the bare code.
  ...externalAgentRefusalCodes(),
  ["agent_helper_stopped", "studio.runStatus.failureAgentHelperStopped"],
  ["agent_start_timed_out", "studio.runStatus.failureAgentStartTimedOut"],
  ["codex_delete_guard_busy", "studio.runStatus.failureCodexGuardBusy"],
  ["native_codex_home_unavailable", "studio.runStatus.failureCodexHome"],
  ["workspace_execution_context_refused", "studio.runStatus.failureWorkspacePreparation"],
  ["claude_cli_external_agent_failed", "studio.runStatus.failureClaudeEndedUnexplained"],
  ["claude_cli_voice_tool_restriction_violation", "studio.runStatus.failureVoiceToolUse"],
  ["claude_cli_not_signed_in", "studio.runStatus.failureClaudeSignIn"],
  ["codex_cli_not_signed_in", "studio.runStatus.failureCodexSignIn"],
  ["codex_cli_native_signed_out", "studio.runStatus.failureCodexSignIn"],
  ["codex_cli_api_key_auth_failed", "studio.runStatus.failureOpenAiKeyRejected"],
  ["claude_cli_not_installed", "studio.runStatus.failureClaudeNotStarted"],
  ["claude_cli_spawn_failed", "studio.runStatus.failureClaudeNotStarted"],
  ["native_harness_binding_required", "studio.runStatus.failureNoProjectHarness"],
  ["gemini_cli_not_installed", "studio.runStatus.failureGeminiNotStarted"],
  ["gemini_cli_spawn_failed", "studio.runStatus.failureGeminiNotStarted"],
  ["gemini_cli_authentication_required", "studio.runStatus.failureGeminiSignedOut"],
  ["claude_cli_rate_limited", "studio.runStatus.failureClaudeRateLimited"],
  ["codex_cli_rate_limited", "studio.runStatus.failureRateLimited"],
  ["lock_busy", "studio.runStatus.failureFolderBusy"],
  ["agent_work_place_changed", "studio.runStatus.failureWorkPlaceChanged"],
  ["durable_writer_event_too_large", "studio.runStatus.failureRecordTooLarge"],
  ["claude_cli_too_old_for_model", "studio.runStatus.failureClaudeTooOld"],
  ["local_terminal_not_enabled", "studio.runStatus.failureLocalTerminalDisabled"],
  ["local_model_response_missing", "studio.runStatus.failureLocalModelNoMessage"],
  ["missing_terminal_command", "studio.runStatus.failureTerminalCommandMissing"],
  ["terminal_approval_denied", "studio.runStatus.failureTerminalDenied"],
  ["missing_external_diff", "studio.runStatus.failureNoVerifiedDiff"],
  ["missing_verification_command", "studio.runStatus.failureVerificationCommandMissing"],
  ["external_diff_verification_requires_explicit_terminal_approval", "studio.runStatus.failureDiffVerificationApproval"],
  ["external_agent_interrupted_by_runtime_restart", "studio.runStatus.failureInterruptedByRestart"],
  ["permission_not_granted", "studio.runStatus.failureApprovalNeeded"],
  ["native_permission_required", "studio.runStatus.failureNativePermissionRequired"],
  ["native_permission_invalid", "studio.runStatus.failureNativePermissionInvalid"],
  ["claude_cli_api_key_required", "studio.runStatus.failureConnectionApiKeyRequired"],
  // Not here: #152's `claude_cli_still_starting` (EXACT_FAILURE_CLASS_CODES), whose
  // sentence keeps its code in brackets -- a code here would read alone.
])

function formatKnownCodevalancheAgentError(error: string): string | null {
  const known = KNOWN_FAILURE_SENTENCE_KEYS.get(error)
  if (known) return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[known]
  if (/provider "local-terminal" is not configured/i.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureLocalTerminalDisabled"]
  }
  // A bare code with a class of its own reads as that class, not as the wording of its name
  // ("local_engine_model_load_timeout" is a model that would not load, not a command that timed out).
  if (BARE_FAILURE_CODE.test(error) && EXACT_FAILURE_CLASS_CODES.has(error)) return null
  // Defect 4 (3 Dec 2026): the same for a bare code that has a class by its code
  // ("network_timeout" ran out of time; it is not a terminal command to narrow).
  // The sentences below are read only for words, and for codes with no class.
  if (BARE_FAILURE_CODE.test(error)
    && (FAILURE_CLASS_CODES.has(error) || FAILURE_CLASS_PATTERNS.some(([, pattern]) => pattern.test(error)))) return null
  if (CODEVALANCHE_RUST_RUN_FOLDER_SENTENCE.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureRunFolder"]
  }
  if (CODEVALANCHE_RUST_ENGINE_GONE_SENTENCE.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureLocalEngine"]
  }
  if (/Local AI stream ended without content/i.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureLocalModelNoMessage"]
  }
  if (/permission was not verified/i.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureApprovalNeeded"]
  }
  if (/timed out|timeout/i.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureCommandTimedOut"]
  }
  if (/\bECONN(?:REFUSED|RESET)\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bETIMEDOUT\b|\bEHOSTUNREACH\b|fetch failed|failed to fetch|socket hang ?up|network (?:request )?(?:error|failed)/i.test(error)) {
    return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureServiceUnreachable"]
  }
  return null
}

/**
 * The common failure CLASSES, for a bare code that has no copy of its own and
 * no sentence of its own beside it.
 *
 * Measured on 0.2.7793, 2026-09-23: the transcript read "The run failed:
 * claude_cli_aborted (claude_cli_turn_cancelled_or_timed_out)" -- two codes
 * and no sentence. Every harness invents its own spelling of "stopped", "out
 * of quota", "signed out", "cannot reach the provider" and "wrong model", so
 * the class is recognised from the code's words, and only for a bare
 * `snake_case` code: prose is never matched here. A code with its own copy
 * above keeps it, and a site that recorded a real sentence keeps that sentence
 * (a local engine's exact refusal is more use than "could not be reached"); the
 * class answers only when the recorded message is empty or itself a code, as
 * `claude_cli_aborted` was. The sentences live in the Studio bundles
 * (`studio.runStatus.failure*`); the English bytes are repeated here because
 * this module sits on the prompt path, which must not import the localization
 * layer (`tests/codevalanche-localization-prompt-boundary.test.mts`), and a
 * transcript line is persisted English anyway. The reader's language is
 * applied at render (`localizeCodevalancheRunStatusBody`), and
 * `tests/codevalanche-run-failure-plain-sentence.test.mts` pins every sentence
 * here to its bundle message byte for byte.
 */
const BARE_FAILURE_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u

export const CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES = {
  "studio.mission.closed.detail": "Reopen the mission to start another turn.",
  "studio.runStatus.failureConnectionUnavailable": "This connection cannot start a new task. Open Your AIs to check or enable it, then try again.",
  "studio.runStatus.failureConnectionAuthMethod": "This connection could not verify the authentication method required by this AI app. Choose a verified connection in Your AIs.",
  "studio.runStatus.failureNativePermissionRequired": "Choose a native permission profile for this AI app, then try again.",
  "studio.runStatus.failureNativePermissionInvalid": "The saved permission profile does not match this AI app. Choose a current profile, then try again.",
  "studio.runStatus.failureConnectionApiKeyRequired": "This connection needs its own API key. Add the key in Your AIs, then try again.",
  "studio.runStatus.failureStoppedOrTimedOut": "The run stopped before it finished. It took too long or was cancelled. Try again.",
  "studio.runStatus.failureUsageLimit": "The usage limit for this model has been reached. Wait for it to reset, or choose another model.",
  "studio.runStatus.failureSignInRequired": "This AI provider needs you to sign in again. Sign in from Settings, then try again.",
  "studio.runStatus.failureProviderUnavailable": "The AI provider could not be reached right now. Try again in a moment, or choose another model.",
  "studio.runStatus.failureModelBinding": "This model is not set up correctly for this task. Choose the model again, or pick another one.",
  "studio.runStatus.failureClaudeModelId": "The Claude model identifier is invalid. Choose the model again, then try again.",
  "studio.runStatus.failureClaudeSignIn": "Claude isn't signed in, or its sign-in expired. Sign in again under Your AIs, then run this again.",
  "studio.runStatus.failureCodexSignIn": "Codex isn't signed in, or its sign-in expired. Sign in again under Your AIs, then run this again.",
  "studio.runStatus.failureCodexThreadBusy": "Another Codex session is using this task. Close it there, then try again.",
  "studio.runStatus.failureNativeRuntimeIdentity": "Codex could not be verified. Repair its runtime, then try again.",
  "studio.runStatus.failureCompactThread": "The native session is unavailable for compaction.",
  "studio.runStatus.failureCompactIncomplete": "The AI app did not confirm that session compaction finished.",
  "studio.runStatus.failureCompactFailed": "Session compaction failed.",
  "studio.runStatus.failureCompactArguments": "The compact command does not accept additional arguments.",
  // Lot E — E4 (F16): a turn that ended without an answer, for either harness.
  "studio.runStatus.failureNoAnswer": "The model finished without writing an answer, so the task did not complete. Try again.",
  "studio.runStatus.failureAgentHelperStopped": "The helper stopped while starting the agent. Try again.",
  "studio.runStatus.failureAgentStartTimedOut": "The PC is very busy, so the agent did not start in time. Try again.",
  "studio.runStatus.failureCodexGuardBusy": "The PC is very busy, so the deletion guard for Full access did not start in time, not even on a second try. Nothing was run. Wait a moment, then send the message again.",
  "studio.runStatus.failureCodexHome": "Codevalanche could not verify the Codex folder. Wait a moment and try again.",
  "studio.runStatus.failureWorkspacePreparation": "Codevalanche couldn't get this task's folder ready.",
  // Item 1b (7 Oct 2026): Codevalanche's own delivery check, never the harness's
  // verdict. A completed turn no longer fails on it; runs recorded before that
  // still read a sentence instead of the bare code.
  "studio.runStatus.failureAttachmentNotConfirmed": "Codex did not confirm that it received the attached files. Check its answer, or send the files again.",
  // Live bug #36 (10 Oct 2026): a run waits for its CLI's update and starts on
  // the new version; only a wait past the bound reaches this sentence.
  "studio.runStatus.failureHarnessUpdating": "The AI app was still being updated, so the run did not start. Try again in a moment.",
  // #140 (12 Oct 2026): a turn its harness refused because it carried no words
  // it could read -- files alone on a harness that takes no files, or nothing.
  "studio.runStatus.failureTextRequired": "This AI app needs words to start a turn, and this message had none it could read. Type a message, then send it again.",
  // #152 (12 Oct 2026): the one sign-in refusal a cold app start excuses (`claudeCliChildFailure.ts`).
  "studio.runStatus.failureClaudeStillStarting": "Claude was still starting, so it couldn't use its sign-in yet. Try again in a moment.",
  // F2 (10 Oct 2026): a Stop whose Codex process was not confirmed closed; on a
  // completed turn the same sentence is a notice under the answer.
  "studio.runStatus.codexProcessNotConfirmedClosed": "The Codex process was not confirmed closed.",
  // Connections: the same notice for an external agent (ACP, Muse, OpenCode, Pi) whose process was not confirmed closed.
  "studio.runStatus.agentProcessNotConfirmedClosed": "The AI app's process was not confirmed closed.",
  // #155 (12 Oct 2026): the codes with copy of their own, English bytes kept as
  // they were written, so transcripts persisted before read in the reader's language.
  "studio.runStatus.failureClaudeEndedUnexplained": "The Claude CLI ended the run without explaining why. Try again; if it repeats, check the CLI is signed in and up to date under Your AIs.",
  "studio.runStatus.failureVoiceToolUse": "The voice reply tried to use a tool. Voice replies can't use tools, so this reply was stopped. Your task was not affected.",
  "studio.runStatus.failureOpenAiKeyRejected": "The OpenAI API key was not accepted. Check the key under Your AIs, then run this again.",
  "studio.runStatus.failureClaudeNotStarted": "Claude Code could not be started. Check that it is installed (you can install it under Your AIs), then try again.",
  "studio.runStatus.failureNoProjectHarness": "This task is not bound to a project harness, so commands cannot run here. Open the task inside a project, then run it again.",
  "studio.runStatus.failureGeminiNotStarted": "The Gemini CLI could not be started. Check that it is installed, then try again.",
  "studio.runStatus.failureGeminiSignedOut": "The Gemini CLI is signed out. Run gemini in a terminal and sign in, then run this again.",
  "studio.runStatus.failureClaudeRateLimited": "The Claude CLI is rate limited right now. Wait for the window to reset, then run this again.",
  "studio.runStatus.failureRateLimited": "The provider is limiting requests right now, so the run stopped. Wait a few minutes and try again, or choose another model.",
  // 1.1.67 real-app proof (13 Nov 2026): another agent held the folder's undo turn.
  "studio.runStatus.failureFolderBusy": "Another agent is working in this folder right now, so this run did not start. Try again when it finishes.",
  // V19 (23 Dec 2026): the copy or its branch changed between the send and the start (`update_fn3.rs`).
  "studio.runStatus.failureWorkPlaceChanged": "This agent's working copy or its branch changed just before it started, so it did not start and nothing was changed. Your message was kept. Send it again to start on the current branch.",
  // Bug 7 (5 Dec 2026): the journal refused a record too large to keep.
  "studio.runStatus.failureRecordTooLarge": "Part of this run was too large to record, so the run stopped. Try again with fewer or smaller attachments.",
  "studio.runStatus.failureClaudeTooOld": "This model needs a newer Claude CLI than the one installed. Update the CLI, or pick another model.",
  "studio.runStatus.failureLocalTerminalDisabled": "Local terminal provider is not enabled for this runtime.",
  "studio.runStatus.failureLocalModelNoMessage": "The local model finished without returning a message. Try again or choose another local model.",
  // #145 (12 Oct 2026): a run on a local model this PC no longer has.
  "studio.runStatus.failureLocalModelNotInstalled": "This local model is no longer installed on this PC. Choose an installed model, or download it again under Local Models.",
  // COR-W (5 Dec 2026): a local model that could not run for a reason the
  // person can act on. The engine writes the last two byte for byte
  // (engine-control `runtime/load_failure.rs`).
  "studio.runStatus.failureLocalModelDownloading": "This local model has not finished downloading. Wait for the download to finish under Local Models, or choose another model.",
  "studio.runStatus.failureLocalModelArchitecture": "This version of the local engine can't run this model's architecture. Choose another model, or wait for a Codevalanche update that supports it.",
  "studio.runStatus.failureLocalModelFileIncomplete": "This model's file is incomplete or damaged, so the local engine could not load it. Download it again under Local Models, or choose another model.",
  "studio.runStatus.failureLocalModelOutOfMemory": "This model needs more memory than this computer has free, so the local engine could not load it. Close other apps, or choose a smaller model.",
  // W6 item 10 (16 Oct 2026): a local answer the engine ended itself -- at the
  // per-answer length cap, in a repetition loop, or after a long silence.
  "studio.runStatus.failureLocalAnswerCap": "The local model's answer reached the length limit for a single answer and was stopped before it finished. Send a follow-up to let it continue, or raise the limit for this model under Local Models.",
  "studio.runStatus.failureLocalAnswerRepetition": "The local model kept repeating the same text, so its answer was stopped. Try again, or choose another local model.",
  "studio.runStatus.failureLocalAnswerStalled": "The local model stopped producing new text for a long time, so its answer was stopped. Try again; if it keeps happening, reload the model under Local Models.",
  // Sabotage probe 2 (27 Nov 2026): Claude Code retried a dropped connection
  // for minutes with only "retrying: unknown" on screen; the run now ends.
  "studio.runStatus.failureConnectionLost": "The connection dropped and the reply stopped. After reconnecting, check what the agent did before sending the request again.",
  // Ș1 (28 Nov 2026): a stuck Codex journal now ends the reply instead of holding Stop;
  // a damaged workspace queue document refuses instead of crashing the engine.
  "studio.runStatus.failureCodexJournalStalled": "Codex's answer could not be saved in time, so this reply stopped instead of freezing the app. Send your message again.",
  "studio.runStatus.failureWorkspaceQueueInvalid": "The list of messages waiting in this conversation could not be read, so nothing in it was changed. Try again; if it repeats, restart Codevalanche.",
  // 28 Nov 2026: the store refuses a database a newer build wrote (after going back to an older version);
  // its code reached the person as `store.error.schema_too_new`.
  "studio.runStatus.failureDataFromNewerVersion": "This data was created by a newer version of Codevalanche. Install the newest version to open it.",
  // 28 Nov 2026: the rest of the store's refusals (`codevalanche-store/src/error.rs`), each with what the person can do.
  "studio.runStatus.failureDataNotSaved": "Codevalanche could not save or read this data, so nothing was changed. Try again; if it repeats, restart Codevalanche.",
  "studio.runStatus.failureDataDiskUnavailable": "Codevalanche could not reach its data on disk right now. Check that the disk has free space and that no other program is using it, then try again.",
  "studio.runStatus.failureDataAlreadyOpen": "Codevalanche's data is already open in another Codevalanche window. Close the other one, then try again.",
  "studio.runStatus.failureDataDamaged": "Codevalanche's data file is damaged and could not be repaired automatically. Nothing was moved or deleted.",
  "studio.runStatus.failureDataNotOurs": "This file is not Codevalanche data, so it was left untouched.",
  "studio.runStatus.failureDataChangedElsewhere": "This was changed somewhere else at the same time, so Codevalanche did not save your change. Try again.",
  "studio.runStatus.failureDataClosed": "Codevalanche was closing its data, so this was not saved. Restart Codevalanche and try again.",
  "studio.runStatus.failureTerminalCommandMissing": "Enter a command before running the terminal.",
  "studio.runStatus.failureTerminalDenied": "Terminal command was denied. No command was run.",
  "studio.runStatus.failureNoVerifiedDiff": "No verified diff is available to apply.",
  "studio.runStatus.failureVerificationCommandMissing": "Add a verification command before checking the diff.",
  "studio.runStatus.failureDiffVerificationApproval": "Diff verification is waiting for explicit terminal execution approval. Codevalanche did not run the command.",
  "studio.runStatus.failureInterruptedByRestart": "The external agent was interrupted when Codevalanche restarted; no completion was assumed.",
  "studio.runStatus.failureApprovalNeeded": "This action needs approval before Codevalanche can continue.",
  // #195 (13 Oct 2026): an approval answered after the agent that asked was gone.
  "studio.runRefusal.answerNotNeeded": "This request is no longer waiting for an answer, so nothing was allowed or denied.",
  "studio.runStatus.failureCommandTimedOut": "The command timed out before it could finish. Try a narrower command or increase the task timeout.",
  "studio.runStatus.failureServiceUnreachable": "Could not reach the service. Check your connection or local model server, then try again.",
  // #155: the failure classes of the codes that reached the conversation raw
  // (`FAILURE_CLASS_CODES` below), and the neutral sentence for any other code.
  "studio.runStatus.failureContextWindow": "The conversation no longer fits in this model's context window. Start a new task, or choose a model with a larger context window.",
  "studio.runStatus.failureLocalContextTooSmall": "This local model's context window is too small for this AI app. Load the model with a larger context window, or choose another model.",
  "studio.runStatus.failureAccountChanged": "The AI app's account changed or is no longer available. Check the account under Your AIs, then try again.",
  "studio.runStatus.failureNoCredit": "The AI provider's account has no credit left. Add credit with the provider, or choose another model.",
  "studio.runStatus.failureBudgetExhausted": "The run used up its budget and stopped. Send a follow-up if you want it to continue.",
  // UPF S4 (15 Oct 2026): the token budget the person set on the project is used up. Not "send a follow-up": it is refused again until the budget is raised.
  "studio.runStatus.failureWorkspaceBudgetExhausted": "This project has used up the token budget set for it, so the run did not start. Raise or remove the budget to continue.",
  "studio.runStatus.failureHarnessStopped": "The AI app stopped unexpectedly before the task finished. Try again; if it keeps happening, check the app under Your AIs.",
  "studio.runStatus.failureAgentGaveNoReason": "The AI app ended the run without explaining why. Try again, or choose another model.",
  "studio.runStatus.failureSessionUnconfirmed": "Codevalanche couldn't confirm that the AI app answered in this conversation's session, so the run stopped. Try again.",
  // N1-02 (13 Oct 2026): a follow-up whose native session the AI app no longer
  // has. Not "try again": the same session fails the same way every time.
  "studio.runStatus.failureSessionGone": "The AI app no longer has this conversation's session, so it can't continue it. Start a new task to go on.",
  "studio.runStatus.failureCodexSettingsLinked": "Codex's settings file (config.toml), yours or the project's, is a link or sits in a linked folder. With the Automatic model a task can't start that way. Put the real file in its place, or choose a model.",
  "studio.runStatus.failureClaudeSettingsLinked": "Claude Code's settings file (settings.json / settings.local.json), yours or the project's, is a link or sits in a linked folder. With the Automatic model a task can't start that way. Put the real file in its place, or choose a model.",
  "studio.runStatus.failureLocalEngine": "The local model server could not start or did not answer. Check it under Local Models, then try again, or choose another model.",
  "studio.runStatus.failureLocalTurnReleased": "This work went on after its turn had ended and the local model had been released, so it stopped before it was finished. Send a message to continue.",
  "studio.runStatus.failureLocalRequestTooLarge": "This request exceeded the local 8 MiB limit. Your chat and files are saved. Send a new message here to continue with recent text and file paths for earlier images. Attach any image you want the model to see again.",
  "studio.runStatus.failurePathRefused": "The run tried to use a path outside this project, or a protected one, so it was stopped.",
  "studio.runStatus.failureFileUnavailable": "A file or folder the run needed could not be found or read, so the run stopped. Try again.",
  "studio.runStatus.failureRunRecord": "Codevalanche could not keep this run's record consistent, so the run stopped. Try again; if it keeps happening, restart Codevalanche.",
  "studio.runStatus.failureHarnessBusy": "Too many tasks are running with this AI app right now. Wait for one to finish, then try again.",
  // N25 (13 Oct 2026): the usage-limit pause's own refusals (`QUOTA_PAUSE_*` below).
  "studio.runStatus.failureQuotaPauseDamaged": "The data that protects this message's usage-limit pause is missing or damaged, so the message will not be resent automatically. Send a new message to continue.",
  "studio.runStatus.failureQuotaPauseBusy": "This paused message is already being handled, so it was not sent again. Wait a moment, then check this conversation.",
  "studio.runStatus.failureQuotaPauseNotResumed": "Codevalanche could not safely resume this paused message, so it will not be resent automatically. Send a new message to continue.",
  // Rust-authored refusals (`codevalancheRustFailureCodes.ts`): the code's class wins over the native runtime's English sentence.
  "studio.runStatus.failureLocalServerAddress": "The local server's address is not valid. Check it under Your AIs, then try again.",
  "studio.runStatus.failureLocalServerProtocol": "This local server can't be used with this AI app. Choose another server or model.",
  "studio.runStatus.failureProviderDisabled": "This AI provider is turned off. Turn it on in Settings, then try again.",
  "studio.runStatus.failureProviderSettings": "Codevalanche couldn't read your AI provider settings, so the run did not start. Try again; if it keeps happening, restart Codevalanche.",
  "studio.runStatus.failureRunFolder": "Codevalanche couldn't set up a private folder for this run. Check that your disk has free space and can be written to, then try again.",
  "studio.runStatus.failureStepLimit": "The AI app stopped this task at its step limit before finishing. Send a follow-up to let it continue.",
  "studio.runStatus.failureSessionClosing": "The earlier session of this conversation is still closing. Wait a moment, then try again.",
  "studio.runStatus.failureContentDeclined": "The AI provider declined this request. Change the request, then try again.",
  "studio.runStatus.failureStreamState": "Reply updates stopped. Reopen this task and check its progress before sending again.",
  "studio.runStatus.failureResponseInvalid": "The AI provider's answer could not be read. Try again, or choose another model.",
  "studio.runStatus.failureAttachmentsUnsupported": "This AI app can't take attached files. Send the message without them, or choose another AI app.",
  "studio.runStatus.failureKeyRejected": "The AI provider did not accept your API key. Check the key under Your AIs, then try again.",
  "studio.runStatus.failureVerifierReadOnly": "A read-only check needs a Codex model, but this run used another AI app. Choose a Codex model for the checker, then try again.",
  "studio.runStatus.failureRunRetired": "This run was started by an older version of Codevalanche and can't be continued. Start the task again to run it with the current agent.",
  "studio.runStatus.failureUnknown": "Send your message again. The run stopped before it could finish. [CV-RUN-001]",
} as const

const UNKNOWN_FAILURE_KEY = "studio.runStatus.failureUnknown" satisfies keyof typeof CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES

export type CodevalancheAgentFailureClassKey = keyof typeof CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES

const FAILURE_CLASS_PATTERNS: ReadonlyArray<readonly [CodevalancheAgentFailureClassKey, RegExp]> = [
  ["studio.runStatus.failureUsageLimit", /(?:^|_)(?:usage_limit|quota|rate_limit|rate_limited|insufficient_quota|limit_reached)(?:_|$)/u],
  ["studio.runStatus.failureClaudeSignIn", /^claude_cli_(?:[a-z0-9]+_)*(?:not_signed_in|signed_out|sign_in_required|login_required|not_logged_in|authentication_required|auth_required|unauthenticated|unauthorized)(?:_|$)/u],
  ["studio.runStatus.failureCodexSignIn", /^codex_cli_(?:[a-z0-9]+_)*(?:not_signed_in|signed_out|sign_in_required|login_required|not_logged_in|authentication_required|auth_required|unauthenticated|unauthorized)(?:_|$)/u],
  ["studio.runStatus.failureSignInRequired", /(?:^|_)(?:not_signed_in|signed_out|sign_in_required|login_required|not_logged_in|authentication_required|auth_required|unauthenticated|unauthorized|invalid_api_key)(?:_|$)/u],
  ["studio.runStatus.failureModelBinding", /(?:^|_)(?:model_binding|invalid_model|model_not_found|unknown_model|unrecognized_model|unsupported_model|model_not_supported|model_unavailable|model_mismatch)(?:_|$)/u],
  ["studio.runStatus.failureProviderUnavailable", /(?:^|_)(?:(?:local_server|local_engine|engine_host|engine|provider|service|endpoint|gateway|server)_(?:unavailable|not_ready|unreachable)|overloaded)(?:_|$)/u],
  ["studio.runStatus.failureStoppedOrTimedOut", /(?:^|_)(?:cancelled|canceled|aborted|timed_out|timeout|deadline_exceeded)(?:_|$)/u],
]

// Lot E — E4 (F16): the codes that name a turn which ended without an answer,
// matched exactly and ahead of the site's own message. Measured (R3 divergence
// F16): Codex's site recorded only its code, so the transcript read "The run
// failed: codex_cli_assistant_message_missing"; Claude's site recorded an
// English sentence of its own, so the same event read differently, in English
// only, with the code in the line. Both now read the one bundle sentence, in the
// reader's language, and the code stays in the details.
const EXACT_FAILURE_CLASS_CODES: ReadonlyMap<string, CodevalancheAgentFailureClassKey> = new Map([
  ["claude_model_id_invalid", "studio.runStatus.failureClaudeModelId"],
  ["native_cli_identity_mismatch", "studio.runStatus.failureNativeRuntimeIdentity"],
  ["native_default_claude_settings_linked", "studio.runStatus.failureClaudeSettingsLinked"],
  ["native_default_codex_settings_linked", "studio.runStatus.failureCodexSettingsLinked"],
  // N1-02 (R3 F6): the lost native session, one sentence for every harness (N1-05: Gemini's).
  ["codex_cli_thread_not_found", "studio.runStatus.failureSessionGone"],
  ["claude_cli_session_not_found", "studio.runStatus.failureSessionGone"],
  ["gemini_cli_session_not_found", "studio.runStatus.failureSessionGone"],
  ["codex_cli_compact_thread_required", "studio.runStatus.failureCompactThread"],
  ["codex_cli_compact_completion_missing", "studio.runStatus.failureCompactIncomplete"],
  ["codex_cli_compaction_completion_missing", "studio.runStatus.failureCompactIncomplete"],
  ["codex_cli_compact_failed", "studio.runStatus.failureCompactFailed"],
  ["codex_cli_compaction_failed", "studio.runStatus.failureCompactFailed"],
  ["codex_cli_compact_arguments_unsupported", "studio.runStatus.failureCompactArguments"],
  ["codex_cli_model_unavailable", "studio.runStatus.failureModelBinding"],
  ["codex_cli_reasoning_effort_unavailable", "studio.runStatus.failureModelBinding"],
  ["codex_cli_native_parameter_unavailable", "studio.runStatus.failureModelBinding"],
  ["claude_reasoning_effort_unsupported", "studio.runStatus.failureModelBinding"],
  ["native_codex_home_unavailable", "studio.runStatus.failureCodexHome"],
  ["workspace_execution_context_refused", "studio.runStatus.failureWorkspacePreparation"],
  ["codex_cli_thread_busy", "studio.runStatus.failureCodexThreadBusy"],
  ["codex_cli_assistant_message_missing", "studio.runStatus.failureNoAnswer"],
  ["claude_cli_empty_terminal_result", "studio.runStatus.failureNoAnswer"],
  ["codex_cli_attachment_acknowledgement_missing", "studio.runStatus.failureAttachmentNotConfirmed"],
  ["cli_update_in_progress", "studio.runStatus.failureHarnessUpdating"],
  ["codex_cli_process_tree_cleanup_failed", "studio.runStatus.codexProcessNotConfirmedClosed"],
  // #140: every harness's "no words in this turn" refusal reads as one sentence.
  // RETIRED HERE: "Authorized Claude Full requires the raw current turn.
  // (claude_full_display_prompt_required)" under a bare "Run failed."
  ["claude_full_display_prompt_required", "studio.runStatus.failureTextRequired"],
  ["codex_cli_prompt_required", "studio.runStatus.failureTextRequired"],
  ["gemini_cli_prompt_required", "studio.runStatus.failureTextRequired"],
  ["deepseek_harness_prompt_required", "studio.runStatus.failureTextRequired"],
  ["zcode_native_prompt_required", "studio.runStatus.failureTextRequired"],
  // #152: no "Open AI Providers" button -- the account was signed in.
  ["claude_cli_still_starting", "studio.runStatus.failureClaudeStillStarting"],
  // #155: the site's English sentence said the same; this one reads in the reader's language.
  ["external_agent_empty_response", "studio.runStatus.failureNoAnswer"],
  // #145: the engine's and the start lifecycle's refusals of a model this PC does
  // not have ("<label> is not installed on this PC.", "Choose an installed local
  // model first.") read as one sentence with the way out; the code stays in the details.
  ["unknown_local_model", "studio.runStatus.failureLocalModelNotInstalled"],
  ["codevalanche_managed_model_not_installed", "studio.runStatus.failureLocalModelNotInstalled"],
  ["codevalanche_managed_model_unknown", "studio.runStatus.failureLocalModelNotInstalled"],
  // COR-W: RETIRED HERE for these: "The AI provider could not be reached right
  // now" (the code was `codevalanche_engine_host_not_ready`).
  ["local_model_download_incomplete", "studio.runStatus.failureLocalModelDownloading"],
  ["local_engine_model_architecture_unsupported", "studio.runStatus.failureLocalModelArchitecture"],
  ["local_engine_model_file_incomplete", "studio.runStatus.failureLocalModelFileIncomplete"],
  ["local_engine_model_out_of_memory", "studio.runStatus.failureLocalModelOutOfMemory"],
  // The engine's start with no known cause names the local server, as the
  // transcript does, not "the AI provider could not be reached".
  ["codevalanche_engine_host_not_ready", "studio.runStatus.failureLocalEngine"],
  ["codevalanche_engine_host_handshake_timeout", "studio.runStatus.failureLocalEngine"],
  ["local_engine_turn_released", "studio.runStatus.failureLocalTurnReleased"],
  ["local_engine_request_too_large", "studio.runStatus.failureLocalRequestTooLarge"],
  // W6 item 10: the engine's own endings of ONE local answer.
  ["codevalanche_local_answer_incomplete", "studio.runStatus.failureLocalAnswerCap"],
  ["codevalanche_local_response_repetition", "studio.runStatus.failureLocalAnswerRepetition"],
  ["codevalanche_local_response_stalled", "studio.runStatus.failureLocalAnswerStalled"],
  // The retired internal loop's refusal (`codevalancheAgentRetiredInternalLoop.ts`, Rust `http/runs/execution.rs`).
  ["codevalanche_internal_loop_run_retired", "studio.runStatus.failureRunRetired"],
  // The native (Rust) runtime's refusals that carry a sentence of their own; see `codevalancheRustFailureCodes.ts`.
  ...CODEVALANCHE_RUST_FAILURE_CODE_ENTRIES,
])

/**
 * #155 (12 Oct 2026): the failure CLASS of each code that reached the
 * conversation raw ("The run failed: <code>", 96 of 107 measured codes), matched
 * exactly and only when the site recorded no words of its own. A code in no
 * class reads as the neutral `failureUnknown` sentence with the code on a line
 * of its own -- never as advice it might not deserve. Deliberately in no class:
 * the arguments a tool call left out (`detail_required`, `query_required`,
 * `anchor_required`) and the exact Codex account a binding names, whose
 * composer notice lane P pinned to the neutral sentence.
 */
const FAILURE_CLASS_CODES: ReadonlyMap<string, CodevalancheAgentFailureClassKey> = new Map([
  ...classCodes("studio.runStatus.failureStoppedOrTimedOut", ["admission_interrupted", "safe_boundary_reached", "user_stopped_after_recovery", "recovery_choice_did_not_start"]),
  ...classCodes("studio.runStatus.failureContextWindow", ["context_window_exceeded", "local_engine_context_window_filled"]),
  ...classCodes("studio.runStatus.failureLocalContextTooSmall", ["local_engine_context_too_small_for_claude_code", "local_engine_context_too_small_for_codex"]),
  ...classCodes("studio.runStatus.failureAccountChanged", [
    "claude_cli_credential_rotated", "claude_cli_auth_refresh_unverified", "codex_cli_account_unavailable",
    "claude_cli_exact_account_required", "codevalanche_desktop_secret_authority_stale",
  ]),
  ...classCodes("studio.runStatus.failureNoCredit", ["claude_cli_provider_no_credit"]),
  ...classCodes("studio.runStatus.failureBudgetExhausted", ["run_budget_exhausted"]),
  ...classCodes("studio.runStatus.failureWorkspaceBudgetExhausted", ["workspace_budget_exhausted"]),
  ...classCodes("studio.runStatus.failureHarnessStopped", [
    "external_agent_output_invalid", "provider_execution_failed", "model_invoke_failed", "planner_failed", "not_runnable",
    "codevalanche_desktop_harness_turn_not_dispatched",
  ]),
  ...classCodes("studio.runStatus.failureSessionUnconfirmed", [
    "claude_cli_session_id_mismatch", "claude_cli_stream_identity_required", "claude_full_continuity_identity_required",
    "claude_full_run_identity_required",
  ]),
  ...classCodes("studio.runStatus.failureModelBinding", [
    "claude_cli_exact_binding_required", "codex_cli_exact_binding_required", "claude_cli_gateway_binding_missing",
    "claude_cli_native_permission_invalid", "native_owned_provider_required", "exact_harness_adapter_unavailable",
    "local_harness_engine_only", "provider_missing",
  ]),
  ...classCodes("studio.runStatus.failureLocalEngine", [
    "local_engine_launch_unavailable", "local_engine_model_start_failed", "local_engine_upstream_failed",
    "local_server_launch_unavailable", "invalid_base_url",
  ]),
  ...classCodes("studio.runStatus.failureApprovalNeeded", [
    "fs_write_requires_approval", "mcp_call_requires_exact_approval", "terminal_command_requires_approval",
  ]),
  // #195 (13 Oct 2026): an answer that reached no one. The native harness waits
  // for an approval as long as the person takes; these two codes only mean the
  // agent that asked is gone (the run ended, a restart). "This action needs
  // approval" told them to approve again what nothing was waiting for.
  ...classCodes("studio.runRefusal.answerNotNeeded", ["native_approval_expired", "native_approval_not_delivered"]),
  ...classCodes("studio.runStatus.failurePathRefused", [
    "absolute_path_blocked", "path_escape_blocked", "protected_path_blocked", "symlink_escape_blocked",
    "symlink_traversal_blocked", "windows_path_alias_blocked", "path_identity_conflict",
  ]),
  ...classCodes("studio.runStatus.failureFileUnavailable", [
    "directory_not_found", "file_not_found", "not_a_directory", "not_a_file", "file_too_large", "invalid_unicode_content",
    "workspace_read_failed", "path_resolution_failed", "workspace_root_unresolved", "empty_path", "anchor_ambiguous",
    "anchor_not_found",
  ]),
  ...classCodes("studio.runStatus.failureRunRecord", [
    "checkpoint_read_refused", "checkpoint_write_refused", "codevalanche_agent_event_log_anchor_head_mismatch",
    "codevalanche_agent_event_log_anchor_invalid_json", "legacy_unsigned_event_log", "sealed_index_unavailable",
    "recovery_state_unfolded", "sse_projection_lagged", "sse_projection_recovery_incomplete",
    "sse_projection_replayed_from_durable_log", "malformed_sse_event", "stale_sequence", "unknown_event_kind", "unsupported_payload_version",
    "codevalanche_desktop_accepted_prompt_not_persisted", "audit_read_failed", "worker_usage_claim_not_recorded",
  ]),
  ...classCodes("studio.runStatus.failureHarnessBusy", ["slot_queue_full"]),
])

function classCodes(key: CodevalancheAgentFailureClassKey, codes: readonly string[]): [string, CodevalancheAgentFailureClassKey][] {
  return codes.map((code) => [code, key])
}

/** The refusal codes of the external agents' executors, each with the sentence of its class. */
function externalAgentRefusalCodes(): [string, CodevalancheAgentFailureClassKey][] {
  const byRefusal: ReadonlyArray<readonly [CodevalancheAgentFailureClassKey, readonly string[]]> = [
    ["studio.runStatus.failureProviderUnavailable", ["acp_provider_unavailable", "muse_provider_unavailable", "opencode_provider_unavailable", "pi_provider_unavailable"]],
    ["studio.runStatus.failureModelBinding", [
      "acp_model_binding_changed", "muse_model_binding_changed", "opencode_model_binding_changed", "pi_model_binding_changed",
      "muse_run_binding_required", "pi_run_binding_required",
      "acp_option_unavailable", "muse_option_unavailable", "opencode_option_unavailable", "pi_option_unavailable",
    ]],
    ["studio.runStatus.failureWorkspacePreparation", [
      "acp_workspace_binding_changed", "muse_workspace_binding_changed", "opencode_workspace_binding_changed", "pi_workspace_binding_changed",
      "pi_approval_bridge_unavailable",
    ]],
    ["studio.runStatus.failureTextRequired", ["acp_prompt_required", "muse_prompt_required", "opencode_prompt_required", "pi_prompt_required"]],
    ["studio.runStatus.failureConnectionUnavailable", [
      "acp_connection_unavailable", "muse_connection_unavailable", "opencode_connection_unavailable", "pi_connection_unavailable",
      "acp_key_binding_unqualified", "muse_key_binding_unqualified", "pi_key_binding_unqualified",
      "acp_publisher_checksum_required", "muse_publisher_checksum_required", "opencode_publisher_checksum_required", "pi_publisher_checksum_required",
      "acp_session_not_verified", "muse_session_not_verified", "pi_session_not_verified",
      "acp_installation_changed", "muse_installation_changed", "opencode_installation_changed", "pi_installation_changed",
    ]],
    ["studio.runStatus.failureConnectionAuthMethod", ["pi_authentication_required"]],
    ["studio.runStatus.failureAccountChanged", ["acp_key_binding_changed", "muse_key_binding_changed", "pi_key_binding_changed"]],
    ["studio.runStatus.failureStoppedOrTimedOut", ["acp_cancelled", "muse_cancelled", "opencode_cancelled", "pi_cancelled"]],
    ["studio.runStatus.failureHarnessStopped", ["acp_turn_incomplete"]],
    ["studio.runStatus.agentProcessNotConfirmedClosed", [
      "acp_process_cleanup_unconfirmed", "muse_process_cleanup_unconfirmed", "opencode_process_cleanup_unconfirmed", "pi_process_cleanup_unconfirmed",
      "opencode_cancel_unconfirmed",
    ]],
  ]
  return byRefusal.flatMap(([key, codes]) => classCodes(key, codes))
}

/**
 * N25 (13 Oct 2026): THE USAGE-LIMIT PAUSE'S OWN REFUSALS. A run paused at a
 * provider's usage limit keeps a signed record of its pause
 * (`workspaceSubscriptionQuotaCheckpoint*.ts`); when that record cannot be
 * written, read or trusted, the run is refused with a
 * `workspace_subscription_quota_*` code. Each of those contains `_quota_`, so
 * the class patterns below read it as "The usage limit for this model has been
 * reached. Wait for it to reset" -- measured for `..._authority_key_missing`
 * and `..._authority_signature_invalid` -- which is wrong advice for a pause
 * that will not be resent at all. Matched ahead of the patterns, each reads as
 * one of three sentences, and the code stays beside it in the details:
 *
 *  - damaged: the pause's protection data is missing, damaged or does not
 *    verify, so the message is not resent; a new message continues;
 *  - busy: another resume holds the pause or already moved it on (its lock, a
 *    state another driver advanced), so nothing was sent twice;
 *  - any other refusal: it could not be resumed safely, so it is not resent.
 *
 * The codes that only say "not yet" (the reset has not come, the subscription
 * is not ready) are no refusal of the pause and keep the usage-limit sentence.
 * `tests/codevalanche-subscription-quota-refusal-copy.test.mts` reads every code
 * the quota modules throw and pins each to one of these.
 */
const QUOTA_PAUSE_CODE_PREFIX = "workspace_subscription_quota_"
const QUOTA_PAUSE_WAITING_CODES: ReadonlySet<string> = new Set([
  "readiness_reset_not_reached", "readiness_reset_unknown", "readiness_subscription_unavailable", "reset_not_reached",
])
const QUOTA_PAUSE_BUSY_CODES: ReadonlySet<string> = new Set([
  "checkpoint_busy", "resume_not_paused", "checkpoint_pause_state_invalid", "claim_state_invalid", "start_state_invalid",
  "resume_state_invalid", "complete_state_invalid", "release_state_invalid", "ambiguous_state_invalid",
])
const QUOTA_PAUSE_DAMAGED_CODES: ReadonlySet<string> = new Set([
  "authority_key_missing", "authority_key_corrupt", "authority_signature_invalid", "authority_corrupt", "authority_gap",
  "authority_conflict", "authority_root_unavailable", "checkpoint_missing", "checkpoint_corrupt", "history_corrupt",
  "pointer_corrupt", "pointer_conflict", "pointer_missing", "provenance_missing", "provenance_mismatch",
  "journal_corrupt", "journal_conflict", "journal_gap", "anchor_gap", "anchor_conflict", "wal_corrupt",
  "object_hash_mismatch", "object_content_invalid", "object_collision", "object_path_invalid", "object_path_escape",
  "request_corrupt", "attempt_corrupt", "provider_receipt_binding_invalid", "claim_evidence_invalid",
  "terminal_receipt_invalid", "terminal_receipt_binding_invalid",
])

function readQuotaPauseRefusalKey(code: string): CodevalancheAgentFailureClassKey | null {
  if (!code.startsWith(QUOTA_PAUSE_CODE_PREFIX)) return null
  const refusal = code.slice(QUOTA_PAUSE_CODE_PREFIX.length)
  if (QUOTA_PAUSE_WAITING_CODES.has(refusal)) return null
  if (QUOTA_PAUSE_BUSY_CODES.has(refusal)) return "studio.runStatus.failureQuotaPauseBusy"
  if (QUOTA_PAUSE_DAMAGED_CODES.has(refusal)) return "studio.runStatus.failureQuotaPauseDamaged"
  return "studio.runStatus.failureQuotaPauseNotResumed"
}

/**
 * #140: the bundle key of a failure's plain sentence, for a surface that
 * renders in the reader's language (the composer's notice after a failed
 * send). Same rule as `formatCodevalancheAgentFailureClassSentence`.
 */
export function readCodevalancheAgentFailureClassKey(
  code: string | null | undefined,
  message?: string | null,
): CodevalancheAgentFailureClassKey | null {
  const sentence = formatCodevalancheAgentFailureClassSentence(String(code || ""), message)
  if (!sentence) return null
  const entry = (Object.entries(CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES) as [CodevalancheAgentFailureClassKey, string][])
    .find(([, english]) => english === sentence)
  return entry ? entry[0] : null
}

export function formatCodevalancheAgentFailureClassSentence(
  code: string,
  message?: string | null,
): string | null {
  const bare = code.trim()
  // A code listed by name is a code however it is spelled (the store writes dotted ones: store.error.schema_too_new).
  if (!BARE_FAILURE_CODE.test(bare) && !EXACT_FAILURE_CLASS_CODES.has(bare)) return null
  // A native summarizer's own human explanation stays primary. Only an
  // unexpanded control code needs the localized generic failure sentence.
  const detail = String(message || "").trim()
  if ((bare === "codex_cli_compact_failed" || bare === "codex_cli_compaction_failed")
    && detail && !BARE_FAILURE_CODE.test(formatCodevalancheAgentUserFacingError(detail))) return null
  // Lot E — E4 (F16): see EXACT_FAILURE_CLASS_CODES.
  const exact = EXACT_FAILURE_CLASS_CODES.get(bare)
  if (exact) return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[exact]
  // N25: see QUOTA_PAUSE_CODE_PREFIX.
  const quotaPause = readQuotaPauseRefusalKey(bare)
  if (quotaPause) return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[quotaPause]
  const byCode = FAILURE_CLASS_CODES.get(bare)
    ?? FAILURE_CLASS_PATTERNS.find(([, pattern]) => pattern.test(bare))?.[0]
  // The executor's registered sentence is our copy, not native prose. Keep
  // it recognizable by the transcript's reader-locale projection as well.
  if (detail && !BARE_FAILURE_CODE.test(formatCodevalancheAgentUserFacingError(detail))
    && (!byCode || detail !== CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[byCode])) return null
  if (byCode) return CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES[byCode]
  return null
}

/**
 * The human sentence inside a JSON error body, when the text IS one: either
 * `{"error":{"message":...}}` or `{"message":...}`, optionally preceded by a
 * short label such as `API Error: 400 `. Null for anything else, so plain
 * text keeps its current path.
 */
function extractCodevalancheAgentErrorBodyMessage(text: string): string | null {
  const start = text.indexOf("{")
  if (start < 0 || start > 80) return null
  const candidate = text.slice(start).trim()
  const end = candidate.lastIndexOf("}")
  if (end < 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.slice(0, end + 1))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const record = parsed as { error?: unknown; message?: unknown }
  const error = record.error && typeof record.error === "object" ? record.error as { message?: unknown; code?: unknown } : null
  const message = typeof error?.message === "string"
    ? error.message
    : typeof record.message === "string"
      ? record.message
      : ""
  const code = typeof error?.code === "string" ? error.code.trim() : ""
  const sentence = message.trim()
  if (!sentence) return code || null
  // Keep the code for the bug report unless the sentence already names it.
  return code && !sentence.includes(code) ? `${sentence} (${code})` : sentence
}

function isStackTraceLine(line: string): boolean {
  return (
    /^\s*at\s+/.test(line) ||
    /^\s*Caused by:\s*/i.test(line) ||
    /\((?:[A-Za-z]:\\|\/).+:\d+:\d+\)$/.test(line) ||
    /(?:[A-Za-z]:\\|\/).+:\d+:\d+$/.test(line)
  )
}

function truncateCodevalancheAgentErrorDetail(detail: string): string {
  if (detail.length <= ERROR_DETAIL_MAX_LENGTH) return detail
  return `${detail.slice(0, ERROR_DETAIL_MAX_LENGTH - 1).trimEnd()}...`
}
