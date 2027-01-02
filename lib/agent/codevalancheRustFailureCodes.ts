import type { CodevalancheAgentFailureClassKey } from "./codevalancheAgentErrorPresentation.ts"

/**
 * The failure codes the native (Rust) runtime files WITH an English sentence of
 * its own, each paired with the plain sentence the reader sees instead.
 *
 * Why a table: `formatCodevalancheAgentFailureClassSentence` keeps a site's own
 * words when a code has no exact entry, so a refusal such as
 * `provider_disabled` + "This provider is disabled in Settings. Enable it before
 * running this model." reached the person in English whatever their language.
 * An entry here puts the class sentence (a bundle key, translated in all 17
 * languages) ahead of the Rust sentence; the code stays in the details, and the
 * English still goes to the log and to the route's own response.
 *
 * Rules for this table:
 *  - The value is a key of `CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES`; the
 *    reader's language is applied at render, never here.
 *  - A code that already had a class by its words keeps that class (the table
 *    only makes the class win over the site's sentence), so a bare code and a
 *    code with Rust's sentence read the same.
 *  - Codes are specific: a generic spelling (`http_error`, `write_failed`)
 *    would also catch other flows, so those are matched by sentence instead
 *    (`formatKnownCodevalancheAgentError`).
 *
 * `tests/codevalanche-rust-failure-codes.test.mts` pins every entry to a code
 * the Rust sources still emit and to its sentence in each bundle.
 */
type Entry = readonly [string, CodevalancheAgentFailureClassKey]

function codes(key: CodevalancheAgentFailureClassKey, list: readonly string[]): Entry[] {
  return list.map((code) => [code, key] as const)
}

export const CODEVALANCHE_RUST_FAILURE_CODE_ENTRIES: readonly Entry[] = [
  ...codes("studio.mission.closed.detail", ["missions_conversation_archived"]),
  // A Claude Code run whose connection stayed down past the limit (`actors/claude.rs`).
  ...codes("studio.runStatus.failureConnectionLost", ["claude_cli_connection_lost"]),
  // Claude's own service was down or overloaded (`runtime/claude_failure.rs`).
  ...codes("studio.runStatus.failureProviderUnavailable", ["claude_cli_provider_unavailable"]),
  // The provider refused the key of this connection (`runtime/provider_refusal.rs`).
  ...codes("studio.runStatus.failureKeyRejected", ["claude_cli_provider_key_rejected"]),
  // The store, opened by an older build after a newer one migrated it (`codevalanche-store/src/error.rs`).
  ...codes("studio.runStatus.failureDataFromNewerVersion", ["store.error.schema_too_new"]),
  ...codes("studio.runStatus.failureDataNotSaved", ["store.error.sqlite", "store.error.json", "store.error.invalid_input", "store.error.writer_panicked"]),
  ...codes("studio.runStatus.failureDataDiskUnavailable", ["store.error.io", "store.error.unavailable"]),
  ...codes("studio.runStatus.failureDataAlreadyOpen", ["store.error.already_open"]),
  ...codes("studio.runStatus.failureDataDamaged", ["store.error.unrecoverable"]),
  ...codes("studio.runStatus.failureDataNotOurs", ["store.error.not_our_database"]),
  ...codes("studio.runStatus.failureDataChangedElsewhere", ["store.error.conflict"]),
  ...codes("studio.runStatus.failureDataClosed", ["store.error.writer_gone"]),
  // The managed local engine and the local servers (`provider_routes/engine.rs`, `local_launch.rs`, `codex_budget.rs`).
  ...codes("studio.runStatus.failureProviderUnavailable", ["local_server_endpoint_unavailable", "local_server_unavailable"]),
  ...codes("studio.runStatus.failureLocalEngine", [
    "local_engine_model_load_failed", "local_engine_model_start_failed", "local_engine_upstream_failed", "local_engine_instance_changed", "claude_cli_local_engine_refused",
    "codevalanche_llama_server_executable_missing", "invalid_base_url",
  ]),
  ...codes("studio.runStatus.failureStoppedOrTimedOut", ["local_engine_model_wait_aborted", "local_engine_model_load_timeout", "local_server_timeout"]),
  ...codes("studio.runStatus.failureHarnessBusy", ["slot_queue_full"]),
  ...codes("studio.runStatus.failureContextWindow", ["local_engine_context_window_filled"]),
  ...codes("studio.runStatus.failureModelBinding", ["ambiguous_model", "local_harness_engine_only", "invalid_model_tag", "local_server_model_unavailable"]),
  ...codes("studio.runStatus.failureSignInRequired", ["local_server_authentication_required"]),
  ...codes("studio.runStatus.failureLocalServerAddress", ["local_server_endpoint_invalid"]),
  ...codes("studio.runStatus.failureLocalServerProtocol", [
    "local_server_responses_unsupported", "local_server_messages_unsupported", "local_server_responses_unconfirmed", "local_server_messages_unconfirmed",
  ]),
  // A Claude Code process the app could not start (`actors/claude.rs`). Before 1.1.46 the
  // run was filed as "interrupted by a restart" instead, so this code never reached a reader.
  ...codes("studio.runStatus.failureClaudeNotStarted", ["claude_spawn_failed"]),
  // Provider activation (`fn2_adapter.rs`, `local_launch.rs`).
  ...codes("studio.runStatus.failureProviderDisabled", ["provider_disabled"]),
  ...codes("studio.runStatus.failureProviderSettings", ["provider_settings_unavailable"]),
  // Account, key and session continuity (`provider_routes/managed.rs`, `claude-adapter`, `retained.rs`).
  ...codes("studio.runStatus.failureConnectionApiKeyRequired", ["codex_cli_api_key_required"]),
  ...codes("studio.runStatus.failureSessionUnconfirmed", ["claude_cli_session_id_mismatch"]),
  ...codes("studio.runStatus.failureSessionClosing", ["claude_cli_released_session_process_alive"]),
  ...codes("studio.runRefusal.answerNotNeeded", ["native_approval_not_delivered", "native_approval_expired"]),
  ...codes("studio.runStatus.failureWorkspacePreparation", [
    "codevalanche_agent_run_workspace_not_authorized", "zcode_native_task_scope_required", "zcode_native_workspace_mismatch",
    "zcode_native_execution_context_unsupported",
  ]),
  // ZCode (`zcode/admission.rs`, `actors/zcode.rs`).
  ...codes("studio.runStatus.failureStepLimit", ["error_max_turns", "error_max_tool_calls", "acp_turn_step_cap"]),
  ...codes("studio.runStatus.failureBudgetExhausted", ["error_max_budget"]),
  ...codes("studio.runStatus.failureHarnessStopped", ["error_during_execution", "zcode_native_admission_failed"]),
  ...codes("studio.runStatus.failureHarnessBusy", ["zcode_native_session_busy"]),
  ...codes("studio.runStatus.failureStoppedOrTimedOut", ["zcode_native_cancelled"]),
  ...codes("studio.runStatus.agentProcessNotConfirmedClosed", ["zcode_native_cleanup_unverified"]),
  ...codes("studio.runStatus.failureModelBinding", ["zcode_native_exact_binding_required", "zcode_native_model_unsupported", "zcode_native_parameter_unsupported"]),
  ...codes("studio.runStatus.failureNativePermissionInvalid", ["zcode_native_permission_invalid", "missions_access_changed"]),
  ...codes("studio.runStatus.failureConnectionUnavailable", ["zcode_native_unavailable"]),
  // The hosted text routes (`text_models/zai.rs`, `grok.rs`, `gemini/`).
  ...codes("studio.runStatus.failureConnectionApiKeyRequired", ["zai_api_key_missing", "grok_api_key_missing", "gemini_key_missing"]),
  ...codes("studio.runStatus.failureSignInRequired", ["zai_not_signed_in"]),
  ...codes("studio.runStatus.failureUsageLimit", ["zai_quota_unavailable"]),
  ...codes("studio.runStatus.failureContextWindow", ["zai_context_exceeded", "zai_request_too_large"]),
  ...codes("studio.runStatus.failureContentDeclined", ["zai_content_sensitive", "acp_turn_declined"]),
  ...codes("studio.runStatus.failureProviderUnavailable", [
    "zai_network_error", "zai_request_failed", "grok_network_error", "grok_http_error", "grok_stream_incomplete", "grok_timeout",
    "gemini_request_failed", "gemini_endpoint_invalid",
  ]),
  ...codes("studio.runStatus.failureStreamState", ["agent_stream_state_invalid"]),
  // A Claude Code answer and its telemetry the run journal did not take whole (`actors/claude.rs`).
  ...codes("studio.runStatus.failureRunRecord", ["claude_result_commit_incomplete"]),
  // A mission checker that must run read-only on Codex, started on another AI app (`runtime/native_plans.rs`).
  ...codes("studio.runStatus.failureVerifierReadOnly", ["verifier_read_only_unavailable"]),
  ...codes("studio.runStatus.failureResponseInvalid", ["grok_response_invalid"]),
  // The shared chat-completions family (DeepSeek, Moonshot, Meta, Z.ai; `text_models/chat_family_contract.rs`, `zai.rs`).
  ...codes("studio.runStatus.failureKeyRejected", ["auth_rejected"]),
  ...codes("studio.runStatus.failureNoCredit", ["insufficient_balance"]),
  ...codes("studio.runStatus.failureUsageLimit", ["rate_limited"]),
  ...codes("studio.runStatus.failureProviderUnavailable", ["service_unavailable", "http_error"]),
  ...codes("studio.runStatus.failureResponseInvalid", ["response_invalid", "malformed_json", "invalid_response", "reasoning_only_response"]),
  ...codes("studio.runStatus.failureModelBinding", [
    "grok_model_mismatch", "grok_terminal_model_mismatch", "grok_multipart_unsupported", "grok_option_unsupported",
    "grok_json_schema_unsupported", "grok_reasoning_unsupported",
  ]),
]

/** The sentence the engine's own words are matched by when the code is too generic for a table row (`write_failed`). */
export const CODEVALANCHE_RUST_RUN_FOLDER_SENTENCE = /^Codevalanche could not create the isolated (?:Claude config directory|Codex home) for this local run\b/u

/**
 * `local_engine_unavailable` is deliberately NOT a table row: the code also wraps an engine's own JSON refusal
 * (a context window, a load plan), and that exact reason is better copy than any class. Only the engine's own
 * "is not running / stopped answering / not reachable" sentences are matched by their words.
 */
export const CODEVALANCHE_RUST_ENGINE_GONE_SENTENCE =
  /^(?:The )?Codevalanche (?:Local AI Engine (?:is not running|stopped answering)|local engine is not reachable)\b/u
