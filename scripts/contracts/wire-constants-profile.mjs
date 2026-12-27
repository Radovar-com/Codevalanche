/**
 * Selection only: which owner constants cross a language boundary, and where
 * scripts/contracts/generate-wire-constants.mjs projects them. No value is
 * written here -- every value is read from the owner named by `owner`
 * (`file:NAME`, a Rust or TypeScript source) by scripts/contracts/wire-constant-readers.mjs.
 *
 *   ts      the export name in lib/generated/contracts/wire-constants/wire-constants.ts
 *           (only for owners TypeScript cannot import: Rust).
 *   bridge  the export name in desktop/bridge/wireConstants.generated.mjs (the
 *           packaged bridge runtime imports only package-local modules).
 *   rust    Rust include files: `file` is the generated file, `includedBy` the
 *           module that `include!`s it, `name`/`type`/`visibility` the item it
 *           declares there (the consumer's spelling, the owner's value).
 *   route   true when the value is an /api/ path: the generator refuses it unless
 *           app<path>/route.ts exists, so the callers and the handler cannot part.
 *
 * An owner may also be a closed string list (a vocabulary: refusal codes, roles,
 * dialects). It is projected in the owner's order to `ts` (a readonly tuple) and to
 * `rust` with `type` `&[&str]` or `[&str; N]`, never to `bridge`.
 *
 * `family` is the docs/contracts/contract-registry.json row the constant belongs to.
 */

const TAURI_AUTHORITIES = "desktop/src-tauri/src/commands/authorities"
const ENGINE_CONTROL = "desktop/native/rust/engine-host/codevalanche-engine-control/src"
const CLI_UPDATE = "desktop/native/rust/codevalanche-cli-update/src"
const TAURI_COMMANDS = "desktop/src-tauri/src/commands"
const ENGINE_CONTROL_MAIN = { file: `${ENGINE_CONTROL}/main_wire_constants.generated.rs`, includedBy: `${ENGINE_CONTROL}/main.rs` }
const ENGINE_CONTROL_REGISTRY = { file: `${ENGINE_CONTROL}/registry_wire_constants.generated.rs`, includedBy: `${ENGINE_CONTROL}/registry.rs` }
const TAURI_UPDATE = { file: `${TAURI_COMMANDS}/update_wire_constants.generated.rs`, includedBy: `${TAURI_COMMANDS}/update.rs` }
const HOST_UPDATE_SCHEMAS = "lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts"

const CLAUDE_ACTIVITY = ["claude-adapter", "activities"]
const ACP_ACTIVITY = ["acp-client", "lib"]
const CODEX_ACTIVITY = ["codex-adapter", "projection"]

function activityLimit(name, ts, ...adapters) {
  return {
    family: "agent-api.running-work",
    owner: `desktop/native/rust/codevalanche-agent-runtime/src/http/runs/history_running.rs:${name}`,
    ts,
    rust: adapters.map(([crate, module]) => {
      const dir = `desktop/native/rust/codevalanche-${crate}/src`
      return { file: `${dir}/activity_wire_constants.generated.rs`, includedBy: `${dir}/${module}.rs`, name, type: "usize" }
    }),
  }
}

export const WIRE_CONSTANTS = Object.freeze([
  { family: "desktop-host.central", owner: "desktop/src-tauri/src/commands/mod.rs:RENDERER_BOOT_MILESTONES", ts: "RENDERER_BOOT_MILESTONES" },
  { family: "desktop-host.central", owner: "desktop/src-tauri/src/commands/mod.rs:BOOT_MILESTONE_MAX_DETAIL_KEYS", ts: "BOOT_MILESTONE_MAX_DETAIL_KEYS" },
  { family: "desktop-host.central", owner: "desktop/src-tauri/src/commands/mod.rs:BOOT_MILESTONE_MAX_DETAIL_STRING", ts: "BOOT_MILESTONE_MAX_DETAIL_STRING" },
  { family: "desktop-host.central", owner: "desktop/src-tauri/src/commands/mod.rs:BOOT_MILESTONE_RESERVED_DETAIL_KEYS", ts: "BOOT_MILESTONE_RESERVED_DETAIL_KEYS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_MAX_ROWS", ts: "STEP_MAX_ROWS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_OUTPUT_LINES", ts: "STEP_OUTPUT_LINES" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_LINE_CHARS", ts: "STEP_LINE_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_LABEL_CHARS", ts: "STEP_LABEL_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_SNAPSHOT_OUTPUT_CHARS", ts: "STEP_SNAPSHOT_OUTPUT_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_NARRATION_ITEMS", ts: "STEP_NARRATION_ITEMS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_NARRATION_CHARS", ts: "STEP_NARRATION_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_SNAPSHOT_NARRATION_CHARS", ts: "STEP_SNAPSHOT_NARRATION_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_SUBAGENT_TEXT_CHARS", ts: "STEP_SUBAGENT_TEXT_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/mod.rs:STEP_REVIEW_RATIONALE_CHARS", ts: "STEP_REVIEW_RATIONALE_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/state.rs:FORMAT", ts: "RUN_STEPS_FORMAT" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/state.rs:ANSWER_MARK_CHARS", ts: "RUN_ANSWER_MARK_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:FORMAT", ts: "SUBAGENT_TRANSCRIPT_FORMAT" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:CHILDREN", ts: "TRANSCRIPT_CHILDREN" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:LABEL_CHARS", ts: "TRANSCRIPT_LABEL_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:PROMPT_CHARS", ts: "TRANSCRIPT_PROMPT_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:REPORT_CHARS", ts: "TRANSCRIPT_REPORT_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:PROGRESS_CHARS", ts: "TRANSCRIPT_PROGRESS_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/transcripts.rs:MODEL_CHARS", ts: "TRANSCRIPT_MODEL_CHARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/steps/route.rs:SUBAGENT_ID_UTF16", ts: "SUBAGENT_ID_UTF16" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/actors/subagent.rs:CHILD_ID_SCALARS", ts: "CONTROL_CHILD_ID_SCALARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/actors/subagent.rs:MESSAGE_SCALARS", ts: "CONTROL_MESSAGE_SCALARS" },
  { family: "agent-api.run-steps", owner: "desktop/native/rust/codevalanche-agent-runtime/src/actors/subagent.rs:MESSAGE_ID_BYTES", ts: "CONTROL_MESSAGE_ID_BYTES" },
  // Rust owners projected to TypeScript (and, where a crate cannot depend on the owner, to Rust).
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/routes.rs:AUTOMATION_OWNERSHIP_PROJECTS", ts: "AUTOMATION_OWNERSHIP_PROJECTS" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/model.rs:AUTOMATION_NAME_SCALARS", ts: "AUTOMATION_NAME_SCALARS" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/model.rs:AUTOMATION_DESCRIPTION_SCALARS", ts: "AUTOMATION_DESCRIPTION_SCALARS" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/model.rs:AUTOMATION_STOP_CONDITION_SCALARS", ts: "AUTOMATION_STOP_CONDITION_SCALARS" },
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-agent-runtime/src/workspace/http.rs:BROWSER_TAB_HOLD", ts: "BROWSER_TAB_HOLD" },
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-agent-runtime/src/workspace/http.rs:BROWSER_TAB_RELEASE", ts: "BROWSER_TAB_RELEASE" },
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-native-host/src/terminal_shells.rs:WINDOWS_SHELLS", ts: "CODEVALANCHE_DESKTOP_WINDOWS_SHELLS" },
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-native-host/src/terminal_shells.rs:MACOS_SHELLS", ts: "CODEVALANCHE_DESKTOP_MACOS_SHELLS" },
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-native-host/src/terminal_shells.rs:LINUX_SHELLS", ts: "CODEVALANCHE_DESKTOP_LINUX_SHELLS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/studio_ui.rs:MAX_DRAFT_FILES", ts: "MAX_DRAFT_FILES" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/studio_ui.rs:DRAFT_FILE_ID_UTF16", ts: "DRAFT_FILE_ID_UTF16" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/studio_ui.rs:DRAFT_FILE_NAME_UTF16", ts: "DRAFT_FILE_NAME_UTF16" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-conversations/src/attachments/mod.rs:MAX_COUNT", ts: "CHAT_ATTACHMENT_MAX_COUNT" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-conversations/src/archive/http.rs:REMOVED_BATCH", ts: "ARCHIVE_REMOVED_BATCH" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-native-host/src/archive_conversations.rs:CATALOG_PAGE", ts: "ARCHIVE_CATALOG_PAGE" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-native-host/src/archive_conversations.rs:CATALOG_RESTART", ts: "ARCHIVE_CATALOG_RESTART" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-workspace-github/src/boundary.rs:PR_TITLE_UTF16", ts: "PR_TITLE_UTF16" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-workspace-github/src/boundary.rs:PR_BODY_UTF16", ts: "PR_BODY_UTF16" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/pages_threads.rs:MAX_TEXT", ts: "PAGE_COMMENT_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/registry_validation.rs:WORKSPACE_NAME_SCALARS", ts: "WORKSPACE_NAME_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/files.rs:WORKSPACE_FILE_TITLE_SCALARS", ts: "WORKSPACE_FILE_TITLE_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/folders.rs:FOLDER_LIST_LIMIT", ts: "FOLDER_LIST_LIMIT" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/folders.rs:FOLDER_PATH_KEY", ts: "FOLDER_PATH_KEY" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/folders.rs:FOLDER_PATH_SCALARS", ts: "FOLDER_PATH_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/folders.rs:FOLDER_GROUP_KINDS", ts: "FOLDER_GROUP_KINDS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/search_validation.rs:QUERY_LIMIT", ts: "SEARCH_QUERY_UTF16" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/search_validation.rs:PATTERN_LIMIT", ts: "SEARCH_PATTERN_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/search_validation.rs:PATTERN_COUNT_LIMIT", ts: "SEARCH_PATTERN_LIMIT" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/search_validation.rs:MATCH_LIMIT", ts: "SEARCH_MATCH_LIMIT" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/search_validation.rs:FILE_MATCH_LIMIT", ts: "SEARCH_FILE_MATCH_LIMIT" },
  { family: "workspace-routes.route-table", owner: "desktop/src-tauri/src/native_route_extensions/artifact_versions.rs:MAX_VERSIONS", ts: "WORKSPACE_RESULT_VERSION_LIMIT" },
  { family: "workspace-routes.route-table", owner: "desktop/src-tauri/src/native_route_extensions/artifact_versions.rs:VERSION_HEX_DIGITS", ts: "WORKSPACE_RESULT_VERSION_HEX_DIGITS" },
  { family: "workspace-routes.route-table", owner: "desktop/src-tauri/src/native_route_extensions/artifact_versions.rs:ASKED_MAX", ts: "WORKSPACE_RESULT_QUESTION_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_INVALID_IDS", ts: "SNAPSHOT_INVALID_IDS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_WARNINGS", ts: "SNAPSHOT_WARNINGS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_INVALID_ENTRIES", ts: "SNAPSHOT_INVALID_ENTRIES" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_CLEANUP_INCOMPLETE", ts: "SNAPSHOT_CLEANUP_INCOMPLETE" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_RESTORE_ACTION", ts: "SNAPSHOT_RESTORE_ACTION" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_RESTORE_OPERATION", ts: "SNAPSHOT_RESTORE_OPERATION" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_REVIEW_KIND", ts: "SNAPSHOT_REVIEW_KIND" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_REVIEW_STALE", ts: "SNAPSHOT_REVIEW_STALE" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/snapshots.rs:SNAPSHOT_REVIEW_REQUIRED", ts: "SNAPSHOT_REVIEW_REQUIRED" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/git/command.rs:GIT_COMMAND_TIMEOUT", ts: "GIT_COMMAND_MS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/git.rs:CONFIG_READ_TIMEOUT", ts: "GIT_CONFIG_READ_MS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-missions/src/merge.rs:HOOK_TIMEOUT", ts: "MERGE_HOOK_MS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-missions/src/remote.rs:FETCH_TIMEOUT", ts: "PLAN_FETCH_MS" },
  activityLimit("CHILD_ACTIVITY_DETAIL_UTF16", "CHILD_ACTIVITY_DETAIL_MAX", CLAUDE_ACTIVITY),
  activityLimit("CHILD_ACTIVITY_RESULT_PREVIEW_UTF16", "CHILD_ACTIVITY_RESULT_PREVIEW_MAX", CLAUDE_ACTIVITY),
  activityLimit("AGENT_PLAN_STEP_TITLE_UTF16", "AGENT_PLAN_STEP_TITLE_MAX", CLAUDE_ACTIVITY, CODEX_ACTIVITY, ACP_ACTIVITY),
  activityLimit("AGENT_PLAN_ACTIVITY_TARGET_UTF16", "AGENT_PLAN_ACTIVITY_TARGET_MAX", CLAUDE_ACTIVITY, CODEX_ACTIVITY),
  activityLimit("AGENT_PLAN_ACTIVITY_TOOL_NAME_UTF16", "AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX", CLAUDE_ACTIVITY, CODEX_ACTIVITY),
  activityLimit("AGENT_PLAN_MAX_STEPS", "AGENT_PLAN_MAX_STEPS", CLAUDE_ACTIVITY, CODEX_ACTIVITY, ACP_ACTIVITY),
  { family: "agent-api.run-steer", owner: "desktop/native/rust/codevalanche-agent-control/src/steer.rs:STEER_DEFINITE_REFUSALS", ts: "STEER_DEFINITE_REFUSALS" },
  { family: "native-host.session-handshake", owner: "desktop/native/rust/codevalanche-native-protocol/src/lib.rs:PROTOCOL_VERSION", ts: "NATIVE_PROTOCOL_VERSION" },
  { family: "native-host.session-handshake", owner: "desktop/native/rust/codevalanche-native-protocol/src/lib.rs:MAX_FRAME_BYTES", ts: "NATIVE_MAX_FRAME_BYTES" },
  { family: "native-host.bulk-transfer", owner: "desktop/native/rust/codevalanche-native-protocol/src/bulk.rs:BULK_PROTOCOL_VERSION", ts: "NATIVE_BULK_PROTOCOL_VERSION" },
  { family: "native-host.bulk-transfer", owner: "desktop/native/rust/codevalanche-native-protocol/src/bulk.rs:MAX_CHUNK_PAYLOAD_BYTES", ts: "NATIVE_BULK_MAX_CHUNK_PAYLOAD_BYTES" },
  { family: "native-host.bulk-transfer", owner: "desktop/native/rust/codevalanche-native-protocol/src/bulk.rs:DEFAULT_MAX_TRANSFER_BYTES", ts: "NATIVE_BULK_DEFAULT_MAX_TRANSFER_BYTES" },
  { family: "downloader.protocol", owner: "desktop/native/rust/downloader/codevalanche-download-protocol/src/lib.rs:DOWNLOAD_PROTOCOL_VERSION", ts: "DOWNLOAD_PROTOCOL_VERSION" },
  { family: "computer-use.host-protocol", owner: "desktop/native/rust/computer-use/codevalanche-computer-use-protocol/src/lib.rs:PROTOCOL_VERSION", ts: "COMPUTER_USE_PROTOCOL_VERSION" },
  { family: "automation-delivery.host-protocol", owner: "desktop/native/rust/codevalanche-automation-delivery/src/contract.rs:PROTOCOL_VERSION", ts: "AUTOMATION_DELIVERY_PROTOCOL_VERSION" },
  {
    family: "windows-power.host-protocol", owner: "desktop/native/rust/codevalanche-windows-power/src/lib.rs:POWER_PROTOCOL_VERSION", ts: "WINDOWS_POWER_PROTOCOL_VERSION",
    rust: [{ file: `${TAURI_AUTHORITIES}/power_wire_constants.generated.rs`, includedBy: `${TAURI_AUTHORITIES}/power.rs`, name: "PROTOCOL_VERSION", type: "i64" }],
  },
  {
    family: "windows-power.host-protocol", owner: "desktop/native/rust/codevalanche-windows-power/src/lib.rs:POWER_REQUEST_SCOPE", ts: "WINDOWS_POWER_REQUEST_SCOPE",
    rust: [
      { file: `${TAURI_AUTHORITIES}/power_wire_constants.generated.rs`, includedBy: `${TAURI_AUTHORITIES}/power.rs`, name: "SCOPE", type: "&str" },
      { file: `${TAURI_COMMANDS}/power_wire_constants.generated.rs`, includedBy: `${TAURI_COMMANDS}/power.rs`, name: "POWER_REQUEST_SCOPE", type: "&str" },
    ],
  },
  { family: "engine-host.identity-health-failure", owner: "desktop/native/rust/engine-host/codevalanche-engine-host/src/main/cancellation.rs:ENGINE_HOST_PROTOCOL_VERSION", ts: "ENGINE_HOST_PROTOCOL_VERSION" },
  { family: "engine-host.identity-health-failure", owner: "desktop/native/rust/engine-host/codevalanche-engine-host/src/main/policy.rs:ENGINE_HOST_MESSAGE_ROLES", ts: "ENGINE_HOST_MESSAGE_ROLES" },
  { family: "engine-host.identity-health-failure", owner: "desktop/native/rust/engine-host/codevalanche-engine-host/src/main/policy.rs:ENGINE_HOST_WIRE_DIALECTS", ts: "ENGINE_HOST_WIRE_DIALECTS" },
  { family: "process-supervisor.process-start-probe", owner: "desktop/native/rust/process-supervisor/src/main.rs:PROCESS_START_SCHEMA", ts: "PROCESS_START_SCHEMA" },
  {
    family: "cli-update.host-request-envelope", owner: `${CLI_UPDATE}/main.rs:REQUEST_SCHEMA`,
    rust: [{ file: `${TAURI_AUTHORITIES}/cli_update_wire_constants.generated.rs`, includedBy: `${TAURI_AUTHORITIES}/cli_update.rs`, name: "REQUEST_SCHEMA", type: "&str", visibility: "pub" }],
  },
  { family: "cli-update.operation-lease-file", owner: `${CLI_UPDATE}/operation_guard.rs:CLI_UPDATE_LEASE_SCHEMA`, ts: "CLI_UPDATE_LEASE_SCHEMA" },
  { family: "desktop-shell.boot-timeline-log", owner: "desktop/src-tauri/src/logging.rs:BOOT_TIMELINE_SCHEMA", ts: "DESKTOP_BOOT_TIMELINE_SCHEMA" },
  { family: "shell-sidecar.proxy-auth", owner: "desktop/src-tauri/src/proxy/policy.rs:LAUNCH_TOKEN_HEADER", ts: "DESKTOP_LAUNCH_TOKEN_HEADER", bridge: "DESKTOP_LAUNCH_TOKEN_HEADER" },
  { family: "shell-sidecar.proxy-auth", owner: "desktop/src-tauri/src/proxy/policy.rs:ADMISSION_HEADER", ts: "DESKTOP_ADMISSION_HEADER" },
  { family: "shell-sidecar.proxy-auth", owner: "desktop/src-tauri/src/proxy/policy.rs:SESSION_COOKIE_NAME", ts: "DESKTOP_SESSION_COOKIE_NAME", bridge: "DESKTOP_SESSION_COOKIE_NAME" },
  // Codes a screen picks its sentence, or its rows, by; the English text beside them is for the log.
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-projects/src/http.rs:FILE_WRITE_REFUSAL_CODES", ts: "PROJECT_FILE_WRITE_REFUSAL_CODES" },
  { family: "desktop-api.other-routes", owner: "desktop/native/rust/codevalanche-projects/src/studio_panels.rs:LEDGER_COORDINATION_CODES", ts: "PROJECT_LEDGER_COORDINATION_CODES" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/settings/src/lib.rs:SETTINGS_JSON_INVALID", ts: "SETTINGS_JSON_INVALID" },

  // TypeScript owners projected to the Rust readers that cannot import them.
  { family: "desktop-host.update", owner: `${HOST_UPDATE_SCHEMAS}:CODEVALANCHE_DESKTOP_UPDATE_RESTART_ACTIVITY_SCHEMA`, rust: [{ ...TAURI_UPDATE, name: "RESTART_ACTIVITY_SCHEMA", type: "&str", visibility: "pub(crate)" }] },
  { family: "desktop-host.update", owner: `${HOST_UPDATE_SCHEMAS}:MAX_ERROR_LENGTH`, rust: [{ ...TAURI_UPDATE, name: "MAX_ERROR", type: "usize" }] },
  { family: "desktop-host.update", owner: `${HOST_UPDATE_SCHEMAS}:MAX_DETAIL_LENGTH`, rust: [{ ...TAURI_UPDATE, name: "MAX_DETAIL", type: "usize" }] },
  { family: "desktop-host.update", owner: `${HOST_UPDATE_SCHEMAS}:MAX_PATH_LENGTH`, rust: [{ ...TAURI_UPDATE, name: "MAX_PATH", type: "usize" }] },
  { family: "engine-control.http-control-plane", owner: "lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts:CODEVALANCHE_MANAGED_ENGINE_NAME", rust: [{ ...ENGINE_CONTROL_MAIN, name: "ENGINE_NAME", type: "&str" }] },
  { family: "engine-control.http-control-plane", owner: "lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts:CODEVALANCHE_MANAGED_ENGINE_DEFAULT_PORT", rust: [{ ...ENGINE_CONTROL_MAIN, name: "DEFAULT_PORT", type: "u16" }] },
  { family: "engine-control.http-control-plane", owner: "lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts:CODEVALANCHE_MANAGED_ENGINE_TOKEN_HEADER", rust: [{ ...ENGINE_CONTROL_MAIN, name: "TOKEN_HEADER", type: "&str" }] },
  { family: "engine-control.model-installation-record", owner: "lib/desktop/codevalancheDesktopModelPackageV2.ts:CODEVALANCHE_MODEL_INSTALLATION_FORMAT", rust: [{ ...ENGINE_CONTROL_REGISTRY, name: "INSTALLATION_FORMAT", type: "&str", visibility: "pub" }] },
  { family: "engine-control.model-installation-record", owner: "lib/desktop/codevalancheDesktopModelPackageV2.ts:CODEVALANCHE_MODEL_REGISTRY_INSTALLATIONS_DIR", rust: [{ ...ENGINE_CONTROL_REGISTRY, name: "INSTALLATIONS_DIR", type: "&str", visibility: "pub" }] },
  { family: "engine-control.model-installation-record", owner: "lib/desktop/codevalancheDesktopModelPackageV2.ts:CODEVALANCHE_MODEL_REGISTRY_BLOBS_DIR", rust: [{ ...ENGINE_CONTROL_REGISTRY, name: "BLOBS_DIR", type: "&str", visibility: "pub" }] },
  { family: "engine-control.model-installation-record", owner: "lib/desktop/codevalancheDesktopModelPackageV2.ts:CODEVALANCHE_MODEL_INSTALLATION_LEGACY_FORMAT", rust: [{ ...ENGINE_CONTROL_REGISTRY, name: "LEGACY_INSTALLATION_FORMAT", type: "&str", visibility: "pub" }] },
  { family: "engine-control.model-installation-record", owner: "lib/desktop/codevalancheDesktopModelPackageV2.ts:CODEVALANCHE_MODEL_REGISTRY_BLOBS_ALGO_DIR", rust: [{ ...ENGINE_CONTROL_REGISTRY, name: "BLOBS_ALGO_DIR", type: "&str" }] },
  { family: "engine-control.model-installation-record", owner: "lib/desktop/codevalancheDesktopModelPackageV2.ts:CODEVALANCHE_MODEL_REGISTRY_STAGING_DIR", rust: [{ ...ENGINE_CONTROL_REGISTRY, name: "STAGING_DIR", type: "&str", visibility: "pub(crate)" }] },
  {
    family: "engine-control.local-ai-runtime-settings",
    owner: "desktop/native/rust/codevalanche-ai-connections/src/local_ai/settings.rs:FORMAT",
    ts: "LOCAL_AI_RUNTIME_SETTINGS_FORMAT",
    rust: [
      { ...ENGINE_CONTROL_MAIN, name: "RUNTIME_SETTINGS_FORMAT", type: "&str" },
      { file: `${ENGINE_CONTROL}/runtime_settings_wire_constants.generated.rs`, includedBy: `${ENGINE_CONTROL}/lib.rs`, name: "RUNTIME_SETTINGS_FORMAT", type: "&str" },
    ],
  },
  {
    family: "runtime-pack.activation-pointer", owner: "lib/ai/runtimePackPointers.ts:CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT",
    rust: [{ file: `${ENGINE_CONTROL}/runtime_pack_lease_wire_constants.generated.rs`, includedBy: `${ENGINE_CONTROL}/runtime_pack_lease.rs`, name: "RUNTIME_PACK_ACTIVATION_FORMAT", type: "&str" }],
  },
  {
    family: "desktop-api.other-routes", owner: "lib/desktop/codevalancheDesktopUpdateUiContract.ts:CODEVALANCHE_DESKTOP_UPDATE_ENDPOINT", route: true,
    rust: [{ file: `${TAURI_AUTHORITIES}/update_wire_constants.generated.rs`, includedBy: `${TAURI_AUTHORITIES}/update.rs`, name: "DOWNLOAD_ROUTE", type: "&str", visibility: "pub" }],
  },
])
