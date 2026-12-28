import { isDeepStrictEqual } from "node:util"

// Select tests by full path so a renamed or dropped writer cannot disappear behind a count.
export const writerTests = [
  "http::metadata::attachments::read_contract::read_tests::attachment_get_members_and_legacy_refusals",
  "http::metadata::attachments::upload_contract::tests::attachment_post_counts_scalars_before_store_validation",
  "http::metadata::attachments::upload_contract::tests::attachment_post_writer_preserves_wire_and_refusals",
  "http::runs::action_reply::mutations::action_receipts_do_not_cross_routes",
  "http::runs::action_reply::mutations::integer_control::integer_writer_distinguishes_503_and_cache_variants",
  "http::runs::action_reply::mutations::rejects_mutations_in_live_action_writers",
  "http::runs::admission_receipt::tests::admission_receipt_writer_matches_the_export",
  "http::runs::admission_receipt::tests::retained_requests_and_lookups_keep_their_original_answers",
  "http::runs::approve::request_tests::renamed_request_field_breaks_parser_action_and_exported_schema",
  "http::runs::approve::request_tests::request_declaration_drives_wire_policy_and_required_projections",
  "http::runs::approve::request_tests::request_limits_and_units_enforce_utf16_versus_unicode_scalars",
  "http::runs::approve::request_tests::supplied_variants_stay_distinct_and_refusals_never_become_acceptances",
  "http::runs::approve::tests::approval_emission_samples_match_exported_branches_and_http_status",
  "http::runs::approve::tests::native_extension_keeps_old_refusals_distinct_from_confirmed_delivery",
  "http::runs::approve::tests::native_extension_preserves_owner_details_without_claiming_delivery",
  "http::runs::cancel::emitter_tests::cancel_emitter_refusal_preserves_queue_and_error",
  "http::runs::cancel::emitter_tests::cancel_emitter_success_preserves_exact_target_and_optional_fields",
  "http::runs::cancel::preflight_tests::cancel_preflight_edge_keeps_absent_and_non_object_distinct",
  "http::runs::cancel::preflight_tests::cancel_preflight_export_matches_the_writers_and_preserves_issue_shapes",
  "http::runs::cancel::preflight_tests::cancel_preflight_time_and_cursor_keep_request_identity_without_queue",
  "http::runs::cancel::request_consistency_tests::absent_and_null_rules_agree_between_schema_serde_and_cancel_press",
  "http::runs::cancel::request_consistency_tests::cancel_press_accepts_rejects_and_reads_every_field_type_consistently_with_exported_schema",
  "http::runs::cancel::request_consistency_tests::exported_request_projection_matches_schema_limits_studio_and_browser_converters",
  "http::runs::cancel::request_consistency_tests::legacy_admitted_requests_remain_accepted_without_sharing_new_client_strictness",
  "http::runs::cancel::request_consistency_tests::pressed_at_and_view_cursor_pairing_rules_and_precedence",
  "http::runs::cancel::request_consistency_tests::string_limits_measure_unicode_scalars_at_minus_one_exact_and_plus_one",
  "http::runs::cancel::request_consistency_tests::view_seq_bounds_and_normalized_integers_agree_across_schema_serde_and_cancel_press",
  "http::runs::cancel::request_cross_tests::client_and_companion_produced_payloads_decode_identically_in_cancel_press",
  "http::runs::cancel::request_cross_tests::raw_integral_float_json_normalizes_to_same_view_seq_as_js",
  "http::runs::cancel::request_cross_tests::shared_wire_matrix_matches_native_acceptance_and_refusals",
  "http::runs::controls::steer_reply::tests::steer_preserves_fallbacks_and_propagates_owner_errors",
  "http::runs::controls::steer_reply::tests::steer_writer_rejects_live_mutations",
  "http::runs::execution::run_contract::tests::direct_replies_match_export",
  "http::runs::execution::run_contract::tests::exact_legacy_state_survives_fragment_marker_collision",
  "http::runs::execution::stream_contract::emissions::preserves_legacy_final_bytes_and_falls_back_on_invalid_utf8",
  "http::runs::execution::stream_contract::emissions::rejects_live_and_execution_frame_mutations",
  "http::runs::execution::stream_contract::emissions::studio_reads_native_sse_writes_and_detects_member_faults",
  "http::runs::listing::history_contract::tests::exact_utf16_and_damaged_rows_reach_the_reader_in_order",
  "http::runs::listing::history_contract::tests::history_writer_matches_export_and_rejects_mutations",
  "http::runs::listing::history_contract::tests::scalar_boundaries_and_issue_limit_follow_the_edge",
  "http::runs::listing::running_contract::mutations::control_200_304_etag_headers_and_transport_mutations",
  "http::runs::listing::running_contract::mutations::operation_contract_derives_public_wire_schema_from_typed_replies",
  "http::runs::listing::running_contract::mutations::preserves_exact_key_order_shadow_strings_opaque_rows_and_observation",
  "http::runs::listing::running_contract::mutations::rejects_omit_rename_and_type_mutations_for_every_running_field",
  "http::runs::observation::contract::verify_observe",
  "http::runs::question::tests::question_form_details_require_both_emitted_strings_but_keep_the_legacy_reader",
  "http::runs::question::tests::question_form_refusal_preserves_unknown_details_without_promoting_them_to_known_issues",
  "http::runs::question::tests::typed_question_replies_match_emitted_bodies_and_export",
  "http::runs::question::wire::request_tests::choice_type_and_key_mutations_diverge_from_exported_schema",
  "http::runs::question::wire::request_tests::legacy_payloads_null_vs_absent_and_transport_isolation",
  "http::runs::question::wire::request_tests::malformed_request_shapes_are_rejected",
  "http::runs::question::wire::request_tests::question_identity_and_unicode_scalar_boundaries",
  "http::runs::question::wire::request_tests::request_field_type_and_bound_mutations_diverge_from_exported_schema",
  "http::runs::question::wire::request_tests::request_schema_is_produced_from_input_and_choice_types",
  "http::runs::question::wire::request_tests::valid_answer_and_elicitation_requests_match_exported_schema_and_reader",
  "http::runs::reads::detail_contract::emission::event_detail_budget_keeps_whole_base64_groups_and_exact_offsets",
  "http::runs::reads::detail_contract::emission::event_detail_mutates_live_receipts_and_preserves_wire_order",
  "http::runs::reads::events_tests::events_exact_budget_and_comma_overflow_defer_whole_rows",
  "http::runs::reads::events_tests::events_historical_control_keeps_unrecognized_data",
  "http::runs::reads::events_tests::events_keep_legacy_units_and_cached_page_framing",
  "http::runs::reads::events_tests::events_window_and_wire_agree_on_gap_and_cursor_boundaries",
  "http::runs::reads::events_tests::events_writers_match_export_and_reject_member_faults",
  "http::runs::recover::read::recovery_read_preserves_choice_order_and_distinguishes_common_refusals",
  "http::runs::recover::read::recovery_read_rejects_mutations_in_live_writers",
  "http::runs::service::event_envelope::tests::event_envelopes_keep_bytes_and_reject_writer_mutations",
  "http::runs::service::event_envelope::tests::unpaired_event_text_is_not_decoded_and_reencoded",
  "http::runs::service::input_contract::mutations::input_legacy_wire_and_correlations",
  "http::runs::service::input_contract::mutations::input_writes_projected_state_and_original_refusals",
  "http::runs::service::state_contract::tests::state_fragment_is_mandatory_even_for_a_legacy_reader",
  "http::runs::service::state_contract::tests::state_reader_keeps_legacy_strings_and_notice_compatibility",
  "http::runs::service::state_contract::tests::state_writer_preserves_http_bytes_and_rejects_mutations",
  "http::runs::start::reply_tests::start_preserves_earlier_receipts_without_inventing_delivery",
  "http::runs::start::reply_tests::start_projected_replies_mutate_the_writer_and_keep_the_export",
  "http::runs::start::reply_tests::start_refusals_keep_status_identity_and_cache",
  "http::runs::workspace_close::mutations::close_export_keeps_historical_projection_separate_from_writer_guarantees",
  "http::runs::workspace_close::mutations::close_writes_only_the_declared_fields_and_keeps_status_and_headers",
  "http::runs::workspace_close::workspace_close_contract"
]

export const replayTests = [
  "accepted_approval_replays_stored_receipt_and_rejects_id_reuse",
  "accepted_question_answer_replays_stored_receipt_and_rejects_id_reuse",
  "pending_stop_request_replays_and_stays_distinct_from_confirmed_stop",
  "confirmed_stop_replays_stored_receipt_without_terminal_refusal_or_second_effect",
  "question_refusal_receipt_and_command_header_compatibility"
]

// Use captured libtest output. Synthetic response samples stay inside Rust.
export function verifyWriterTests(output, tests) {
  const count = tests.length
  const lines = output.split(/\r?\n/u).map(row => row.trimEnd()).filter(Boolean)
  const header = lines.shift()
  const summary = /^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in \d+(?:\.\d+)?s$/u.exec(lines.pop() ?? "")
  if (!count || new Set(tests).size !== count || lines.length !== count ||
      header !== "running " + count + (count === 1 ? " test" : " tests") || summary?.[1] !== String(count)) {
    throw Error("incomplete native writer test output")
  }
  const expected = new Set(tests.map(name => "test " + name + " ... ok"))
  for (const line of lines) {
    if (!expected.delete(line)) throw Error("unknown, duplicate or unsuccessful native writer test")
  }
  return count
}

// An export must belong to its own exact test. Do not count the accompanying
// compatibility cases if they disappear or silently become ignored.
export function verifyExportTests(output, names, marker) {
  const title = "test " + names[0] + " ..."
  const rows = output.split(/\r?\n/u).map(row => row.trimEnd()).filter(Boolean)
  const start = rows.indexOf(title)
  const end = rows.indexOf("ok", start + 1)
  const records = rows.slice(start + 1, end)
  if (start < 1 || end <= start + 1 ||
      records.filter(row => row.startsWith(marker + " ")).length !== 1 ||
      !records.every(row => row.startsWith(marker + " ") ||
        (marker === "CV_CONVERSATION_REPLIES" && row.startsWith("CV_CONVERSATION_SAMPLE ")))) {
    throw Error("unconfirmed native writer export " + marker)
  }
  rows.splice(start, end - start + 1, title + " ok")
  return verifyWriterTests(rows.join("\n"), names)
}

// With --nocapture, libtest may print the first record on the test line.
// Validate each writer separately before sending the transcript to its generator.
export function verifyNativeBatch(output, plan) {
  const rows = output.split(/\r?\n/u).map(row => row.trimEnd()).filter(Boolean)
  const results = [rows.shift()]
  const summary = rows.pop()
  const fail = name => { throw Error("unconfirmed native export for " + name) }
  for (let i = 0; i < rows.length; i++) {
    const header = /^test (\S+) \.\.\.(?: (.*))?$/u.exec(rows[i])
    if (!header || !Object.hasOwn(plan, header[1])) fail("unknown test")
    const [, name, inline] = header
    const expected = new Map(Object.entries(plan[name]))
    let record = inline ?? rows[++i]
    while (record !== "ok") {
      const match = /^(CV_[A-Z0-9_]+) \S.*$/u.exec(record)
      const left = expected.get(match?.[1])
      if (!left) fail(name)
      expected.set(match[1], left - 1)
      record = rows[++i]
    }
    if ([...expected.values()].some(count => count !== 0)) fail(name)
    results.push("test " + name + " ... ok")
  }
  results.push(summary)
  return verifyWriterTests(results.join("\n"), Object.keys(plan))
}

export function verifyShellExport(output, names, expected) {
  const shape = "test commands::shell_reply::tests::shell_reply_export_matches_writers ..."
  const terminal = "test commands::authorities::pty::wire_tests::pty_wire_mutations ..."
  const rows = output.split(/\r?\n/u).map(row => row.trimEnd()).filter(Boolean)
  const seen = new Set()
  const receipts = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const title = [shape, terminal].find(prefix => row === prefix || row.startsWith(prefix + " "))
    if (!title) {
      receipts.push(row)
      continue
    }
    const record = row === title ? rows[++i] : row.slice(title.length + 1)
    if (rows[++i] !== "ok" || seen.has(title)) throw Error("unconfirmed shell test")
    if (title === shape) {
      if (!record.startsWith("SHELL_REPLIES=") ||
          !isDeepStrictEqual(JSON.parse(record.slice("SHELL_REPLIES=".length)), expected)) {
        throw Error("shell export differs from the checked-in reply shapes")
      }
    } else if (record !== "PTY member mutations rejected: 429") {
      throw Error("terminal mutation inventory changed")
    }
    seen.add(title)
    receipts.push(title + " ok")
  }
  if (seen.size !== 2) throw Error("missing terminal or shell evidence")
  return verifyWriterTests(receipts.join("\n"), names)
}
