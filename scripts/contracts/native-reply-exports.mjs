import { readFileSync } from "node:fs"
import { shellRepliesFile } from "./desktop-host-shell-replies.mjs"
import { verifyNativeBatch, verifyShellExport, verifyWriterTests } from "./native-writer-gate.mjs"

// Each generator reads the exact stream produced in this invocation. The
// native host and the Tauri shell use separate workspaces and lockfiles.
export function checkReplyExports(run, full) {
  const tests = {}
  const native = (owner, plan, target = ["--lib"]) => {
    const shell = owner === "desktop-shell"
    const args = ["test", "--offline", "--locked", "--manifest-path",
      shell ? "Cargo.toml" : "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-" + owner, ...target, "--", "--exact",
      "--test-threads=1", "--color", "never", "--format", "pretty"]
    const names = Array.isArray(plan) ? plan : Object.keys(plan)
    const log = run("cargo", [...args, "--nocapture", ...names], null, shell)
    let count
    if (!Array.isArray(plan)) count = verifyNativeBatch(log, plan)
    else if (target[0] === "--test") count = verifyWriterTests(log, names)
    else {
      const expected = JSON.parse(readFileSync(new URL("../../" + shellRepliesFile, import.meta.url), "utf8"))
      count = verifyShellExport(log, names, expected)
    }
    tests[owner] = (tests[owner] ?? 0) + count
    return log
  }
  const check = (generator, input, ...args) =>
    run(process.execPath, ["scripts/contracts/generate-" + generator + ".mjs", ...args, "--check"], input)

  const automations = native("automations-domain", {
    "request::tests::first_value_and_repeated_project_pairs_are_distinct": {},
    "request::tests::null_malformed_and_omitted_members_reach_the_original_validators": {},
    "reply::tests::export_automation_response_contract": { CV_AUTOMATION_RESPONSES: 1 },
    "reply::tests::verify_automation_reply_writers": {},
  })
  check("automation-reads", /CV_AUTOMATION_RESPONSES (.+)/u.exec(automations)[1], "--from-stdin")
  check("project-reads", native("projects", {
    "compare::replies::tests::export_compare_search_replies": { CV_COMPARE_SEARCH: 1 },
    "compare::replies::tests::comparison_writes": {},
    "compare::replies::tests::panel_writes": {},
    "compare::replies::tests::replacement_writes": {},
    "compare::replies::tests::routed_errors_keep_status_and_visibility": {},
    "compare::replies::tests::search_writes": {},
    "compare::replies::tests::selective_writes": {},
  }), "--compare-search-from-stdin")

  check("studio-configuration", [
    native("desktop-route-domains", {
      "feature_flags::reply::configuration_feature_flags": { CV_CONFIGURATION: 2 },
      "studio_app_ui_state::reply::configuration_app_state": { CV_CONFIGURATION: 2 },
    }),
    native("projects", { "studio::ui::reply::configuration_workspace_state": { CV_CONFIGURATION: 2 } }),
    native("settings-domain", { "store::reply::configuration_settings": { CV_CONFIGURATION: 3 } }),
  ].join("\n"))

  check("import-source-types", [
    native("conversations", {
      "imports::wire::probes::archive_import_wire": { CV_ARCHIVE_IMPORT: 1, CV_ARCHIVE_IMPORT_MUTATIONS: 1 },
      "imports::wire::probes::historical_bytes_and_nullable_fields": {},
    }),
    native("native-host", {
      "archive_conversations::wire::probes::catalog_wire": { CV_ARCHIVE_CATALOG: 1, CV_ARCHIVE_CATALOG_MUTATIONS: 1 },
    }),
  ].join("\n"), "--native-log", "-")

  check("page-owner-replies", native("projects", {
    "pages::replies::tests::export_page_owner_replies": { CV_PAGE_OWNER: 5 },
    "pages::replies::tests::absent_and_nullable_fields_match_the_historical_owners": {},
    "pages::tests::boards::board_moves_duplicate_restart_selection_and_one_frame_revision_keep_other_html_byte_identical": {},
    "pages::tests::durable_project_scoped_pages_use_the_run_copy_and_replay_the_original_receipt": {},
    "pages::threads::tests::send_reply_resolve_and_reopen_follow_the_person_and_the_agent": {},
  }), "--from-stdin")

  check("panel-reads", native("projects", {
    "notifications::panel::tests::export_panel_reads": { CV_PANEL_READS: 1 },
  }), "--from-stdin")
  check("transfer-replies", native("conversations", {
    "transfer::archive_reply::tests::export_studio_archive_contract": { CV_STUDIO_ARCHIVE: 1 },
  }), "--archive-from-stdin")
  check("local-server-reads", native("local-host-domain", {
    "local_servers::reply::tests::export_local_server_reply": { CV_LOCAL_SERVERS: 1 },
  }), "--from-stdin")
  check("preview-replies", [
    native("device-preview", { "preview_replies::tests::preview_reply_contract": { CV_PREVIEW_DEVICE: 1 } }),
    native("workspace-preview", { "preview_replies::tests::preview_reply_contract": { CV_PREVIEW_WEB: 1 } }),
  ].join("\n"))
  check("project-results", native("workspace-publishing", {
    "zod_lengths::publish_schemas_measure_strings_as_zod_does": { CV_PROJECT_PUBLISH: 1 },
  }))
  const reads = native("agent-runtime", {
    "http::review_reply::tests::export_review_replies": { CV_F30_LEDGER: 1 },
    "http::workspace_reads::export_workspace_read_schemas": { CV_WORKSPACE_READS: 1 },
  })
  check("review-replies", [
    reads, native("workspace-github", { "pr_reply::tests::export_pr_replies": { CV_F30_PR: 1 } }),
  ].join("\n"))
  check("workspace-reads", reads, "--from-stdin")
  check("composer-prediction", native("agent-runtime", {
    export_composer_prediction: { CV_COMPOSER_PREDICTION: 1 },
  }, ["--test", "prediction"]))
  check("harness-catalog", native("agent-runtime", {
    pinned_commands_preserve_delivery_limits: { CV_HARNESS_COMMANDS: 1 },
  }, ["--test", "desktop_metadata"]), "--wire-from-stdin")
  check("settings-reads", native("ai-connections", {
    screen_reads_keep_their_response_shape: { CV_PLUGIN_DISPLAY: 1 },
  }, ["--features", "connections", "--test", "screen_route_shapes"]), "--plugins-from-stdin")
  const hostApi = ["scripts/contracts/generate-host-api-contracts.mjs", "--check"]
  run(process.execPath, hostApi)
  run(process.execPath, [...hostApi, "--profile", "capabilities"])

  // The shell build script needs staged resources. Pre-build checks run
  // before staging, whereas the full verification runs before packaging.
  if (!full) return tests
  check("diagnostic-preview", native("desktop-shell", {
    "native_route_extensions::rust_domains::diagnostic_export::tests::export_diagnostic_replies": { CV_DIAGNOSTIC_REPLIES: 1 },
    "native_route_extensions::rust_domains::diagnostic_export::tests::the_row_declares_post_only": {},
  }), "--from-stdin")
  check("artifact-replies", native("desktop-shell", {
    "native_route_extensions::artifacts::replies::tests::export_workspace_artifact_replies": {
      CV_ARTIFACT_CONTRACT: 1, CV_ARTIFACT_SAMPLE: 10,
    },
    "native_route_extensions::artifact_versions::tests::a_version_goes_back_only_over_what_was_seen_and_can_be_undone": {},
    "native_route_extensions::artifacts::replies::tests::old_owner_values_and_absent_fields_keep_their_representation": {},
    "native_route_extensions::artifacts::tests::open_takes_only_the_strict_menu_command": {},
    "native_route_extensions::artifacts::tests::the_panel_lists_reads_and_serves_what_agents_recorded": {},
  }), "--from-stdin")

  const shell = native("desktop-shell", {
    "commands::appearance::tests::export_appearance_contract": { CV_APPEARANCE: 1 },
    "commands::selection_reply::tests::export_selection_replies": { CV_SELECTION_REPLIES: 1 },
    "commands::user_browser::tests::lifecycle_requests_are_exact_tab_scoped_values": { CV_TAB_REPLIES: 1 },
    "native_route_extensions::missions::owner_approvals::owner_approvals_match_the_generated_projection": { CV_OWNER_APPROVALS: 1 },
  })
  for (const name of ["appearance", "selection"]) {
    run(process.execPath, ["scripts/contracts/desktop-host-" + name + ".mjs", "--check"], shell)
  }
  check("tab-replies", shell)
  check("owner-approvals", shell, "--from-stdin")

  check("desktop-information", [
    native("desktop-host-domain", {
      "terminal_command::terminal_command_read": { CV_INFO_BODY: 1 },
      "terminal_command::terminal_command_write": { CV_INFO_BODY: 1 },
    }),
    native("native-host", {
      "terminal_shells::tests::detection_preserves_platform_and_login_order": { CV_INFO_BODY: 1 },
      "desktop_boot_timeline::tests::information_boot_get": { CV_INFO_BODY: 1 },
      "desktop_release_history::tests::information_history_body": { CV_INFO_BODY: 1 },
    }, ["--bin", "codevalanche-native-host"]),
    native("desktop-shell", {
      "native_route_fn7::ingress_tests::registration::information_terminal_commands": { CV_INFO_ROUTE: 2 },
      "native_route_extensions::fn8::tests::information_boot_post": { CV_INFO_ROUTE: 2 },
      "native_route_extensions::rust_domains::tests::rows_claim_only_their_paths_and_methods": { CV_INFO_ROUTE: 1 },
      "native_route_extensions::rust_domains::information_boot_read_route": {},
      "native_route_extensions::whats_new_online::tests::information_online": { CV_INFO_ROUTE: 1 },
      "proxy::http_ingress::domains::information_notices": { CV_INFO_ROUTE: 1 },
      "proxy::http_ingress::kernel_client::information_history_route": { CV_INFO_ROUTE: 1 },
    }),
  ].join("\n"))
  native("desktop-shell", ["desktop_pty_request_members", "desktop_pty_wire_export"], ["--test", "pty_wire"])
  native("desktop-shell", [
    "commands::authorities::power::status_tests::shell_reply_status_mutations",
    "commands::authorities::pty::wire_tests::pty_replay_statuses_use_the_same_serializer",
    "commands::authorities::pty::wire_tests::pty_wire_mutations",
    "commands::power::tests::shell_reply_power_ids_use_rust_whitespace_and_utf16",
    "commands::pty::tests::a_refusal_from_the_authority_is_forwarded_verbatim",
    "commands::pty::tests::a_refused_replay_may_not_carry_bytes",
    "commands::pty::tests::an_anonymous_or_half_forged_owner_never_reaches_the_renderer",
    "commands::pty::tests::an_unknown_path_is_refused_rather_than_forwarded",
    "commands::pty::tests::bounded_replay_keeps_the_existing_dispatch_path_and_bounds_the_optional_field",
    "commands::pty::tests::dispatch_delegates_a_valid_request_untouched",
    "commands::pty::tests::dispatch_delegates_the_studios_start_and_withdrawal_untouched",
    "commands::pty::tests::dispatch_refuses_before_the_authority_runs",
    "commands::pty::tests::plan_requests_are_refused_instead_of_clamped",
    "commands::pty::tests::session_scoped_methods_share_one_exact_request",
    "commands::pty::tests::start_accepts_the_studios_requests_and_refuses_malformed_ones",
    "commands::pty::tests::the_adapter_covers_every_pty_method",
    "commands::pty::tests::the_session_directory_may_not_smuggle_output",
    "commands::pty::tests::writes_are_bounded_and_report_the_right_refusal",
    "commands::pty::tests::zero_argument_methods_refuse_a_payload",
    "commands::shell_reply::tests::shell_reply_export_matches_writers",
    "commands::shell_reply::tests::shell_reply_mutations",
  ])
  return tests
}
