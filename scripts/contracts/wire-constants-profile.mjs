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

export const WIRE_CONSTANTS = Object.freeze([
  // Rust owners projected to TypeScript (and, where a crate cannot depend on the owner, to Rust).
  { family: "agent-api.run-steer", owner: "desktop/native/rust/codevalanche-agent-control/src/steer.rs:STEER_DEFINITE_REFUSALS", ts: "STEER_DEFINITE_REFUSALS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/pages_threads.rs:MAX_TEXT", ts: "PAGE_COMMENT_SCALARS" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/model.rs:AUTOMATION_NAME_SCALARS", ts: "AUTOMATION_NAME_SCALARS" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/model.rs:AUTOMATION_DESCRIPTION_SCALARS", ts: "AUTOMATION_DESCRIPTION_SCALARS" },
  { family: "desktop-api.other-routes", owner: "desktop/domains/automations/src/model.rs:AUTOMATION_STOP_CONDITION_SCALARS", ts: "AUTOMATION_STOP_CONDITION_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/registry_validation.rs:WORKSPACE_NAME_SCALARS", ts: "WORKSPACE_NAME_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-projects/src/files_validation.rs:WORKSPACE_FILE_TITLE_SCALARS", ts: "WORKSPACE_FILE_TITLE_SCALARS" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-workspace-github/src/boundary.rs:PR_TITLE_UTF16", ts: "PR_TITLE_UTF16" },
  { family: "workspace-routes.route-table", owner: "desktop/native/rust/codevalanche-workspace-github/src/boundary.rs:PR_BODY_UTF16", ts: "PR_BODY_UTF16" },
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
  { family: "desktop-api.other-routes", owner: "desktop/domains/settings/src/normalize.rs:SETTINGS_JSON_INVALID", ts: "SETTINGS_JSON_INVALID" },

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
