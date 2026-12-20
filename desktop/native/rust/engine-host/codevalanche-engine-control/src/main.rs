//! codevalanche-engine-control — R1-C1 of WO-RUST-LOCAL-ENGINE-R1.
//!
//! The managed local engine CONTROL PLANE, read side, in Rust: the loopback
//! surface the TypeScript engine clients speak. It is the sole selected
//! lifecycle authority; its ACTUAL wire output is accepted
//! by the REAL TypeScript readers in
//! `tests/codevalanche-rust-engine-control-conformance.test.mts`:
//!
//!   - `isCodevalancheManagedLocalEngineEndpointTrusted` must ADOPT it (lock file,
//!     port match, unauthenticated 401 pre-flight, token'd identity cross-check);
//!   - `readCodevalancheLocalEngineModelsFromHttp` must list the same models the TS
//!     store lister reads from the same fixture;
//!   - an UNAUTHENTICATED `/api/health` must answer 401 with the typed
//!     `engine_unauthorized` refusal — the same constant the trust probe's
//!     pre-flight requires before it ever offers the token.
//!
//! Contract compatibility is LITERAL, mirrored from:
//!   - `lib/desktop/codevalancheDesktopManagedLocalEngineConfig.ts`   (paths, port)
//!   - `lib/desktop/codevalancheDesktopManagedLocalEngineTrust.ts`    (gate, lock)
//!   - this crate's `write_engine_descriptor`                    (engine.json)
//!   - `lib/desktop/codevalancheDesktopManagedLocalEngineModelStore.ts` (receipts)
//!
//! `engineName` is spelled "node-llama-cpp" because that is the CONTRACT'S
//! identity constant (`CODEVALANCHE_MANAGED_ENGINE_NAME`) which
//! `isCodevalancheManagedLocalEngineHealthIdentityMatch` compares verbatim between
//! engine.lock and /api/health — it names the engine family the store serves,
//! not the implementation language of this process.
//!
//! Fail-closed, per the trust module it mirrors:
//!   - Host must be a loopback IP LITERAL (127.0.0.1 / [::1]); anything else is
//!     403 `engine_forbidden_host` — DNS rebinding needs a NAME to survive.
//!   - Any Origin header at all is 403 `engine_forbidden_origin` — this surface
//!     has no browser client, so a page calling is exactly the drive-by class.
//!   - Missing/mismatched `x-codevalanche-engine-token` is 401 `engine_unauthorized`,
//!     compared in constant time.
//!   - A receipt the store rules cannot validate stays OUT of /api/tags;
//!     nothing is invented.

mod advertised_context;
mod catalog;
mod discovery;
mod engine_proof;
use discovery::parse_pull_artifact;
#[cfg(test)]
use discovery::MAX_ARTIFACT_SIZE_BYTES;
mod chat_template_launch;
mod facade_anthropic;
mod facade_log;
mod facade_responses;
mod generation_progress;
mod hardware;
mod local_response_guard;
mod orphans;
#[allow(dead_code)]
mod prompt_cache;
mod prompt_prefix;
mod registry;
mod runtime;
mod runtime_settings;
mod round_rpc;
pub(crate) use runtime_settings::{saved_model_runtime_setting, saved_model_runtime_settings,
    saved_load_guardrail_mode, saved_load_guardrail_mode_checked};
mod instance_binding;
mod stream_sse;
mod transfer;
mod store;
use store::{list_store_runtime_entries,list_store_models};
#[cfg(test)]
use store::{read_store_entry,read_store_receipt_entry};

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use catalog::{find_by_tag, load_catalog, CatalogEntry};
use runtime::{
    proxy_chat_buffered, proxy_chat_stream, proxy_openai_chat_buffered, proxy_openai_chat_stream,
    RuntimeSupervisor,
};
use transfer::{run_transfer, DiskShortfall, TransferControl, TransferOutcome, TransferRequest};

// Contract constants projected from their owners by scripts/contracts/generate-wire-constants.mjs.
include!("main_wire_constants.generated.rs");
const UNAUTHORIZED_CODE: &str = "engine_unauthorized";
const FORBIDDEN_HOST_CODE: &str = "engine_forbidden_host";
const FORBIDDEN_ORIGIN_CODE: &str = "engine_forbidden_origin";
/// The one credential-free route: the reachability probe an Anthropic-shaped
/// client makes before it will present a credential (`HEAD /api/hello`).
pub(crate) const REACHABILITY_PROBE_ROUTE: &str = "/api/hello";
/// F-5: the typed name for a prompt that does not fit the loaded window. It
/// describes the REQUEST, so it is deterministic and every facade answers it
/// 400 with `x-should-retry: false` rather than as an anonymous upstream 502.
pub(crate) const CONTEXT_WINDOW_EXCEEDED_CODE: &str = "context_window_exceeded";

fn main() -> ExitCode {
    // F4 (WO-LOCAL-RUNTIME-BUS): one-shot registry mode. The product's
    // TypeScript is a registry READER by law — mutations must be performed by
    // this binary — and the shipped default engine is still the node sidecar,
    // which has no registry routes. The one-shot mode gives TS a writer to
    // SPAWN, exactly the custody pattern the downloader satellite established:
    // one JSON document on stdout, one typed refusal on stderr, exit code says
    // which. The long-running HTTP surface keeps the same operations for the
    // day engine-control is the resident control plane.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(index) = args.iter().position(|arg| arg == "--registry") {
        return run_registry_one_shot(&args, index);
    }
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(refusal) => {
            // Startup refusals are LOUD and typed; a control plane that starts
            // half-configured is the sidecar failure class this crate replaces.
            eprintln!("[codevalanche-engine-control] refused: {refusal}");
            ExitCode::FAILURE
        }
    }
}

/// `--registry <list|adopt|import|remove|orphans-list|orphans-reclaim>
/// [--json <payload>]`, store root from the same environment contract the
/// server mode reads. Output is a single JSON document on stdout; refusals
/// are `{"error":{code,message}}` on stderr with a failure exit code — no
/// partial output shapes exist.
fn run_registry_one_shot(args: &[String], flag_index: usize) -> ExitCode {
    let operation = match args.get(flag_index + 1) {
        Some(op) => op.as_str(),
        None => {
            eprintln!("{}", json!({"error": {"code": "registry_operation_missing", "message": "--registry requires an operation: list | adopt | import | remove | orphans-list | orphans-reclaim"}}));
            return ExitCode::FAILURE;
        }
    };
    let payload: Value = match args.iter().position(|arg| arg == "--json") {
        Some(json_index) => match args.get(json_index + 1).map(|raw| serde_json::from_str(raw)) {
            Some(Ok(parsed)) => parsed,
            Some(Err(error)) => {
                eprintln!("{}", json!({"error": {"code": "registry_payload_malformed", "message": format!("--json payload did not parse: {error}")}}));
                return ExitCode::FAILURE;
            }
            None => {
                eprintln!("{}", json!({"error": {"code": "registry_payload_missing", "message": "--json requires a value"}}));
                return ExitCode::FAILURE;
            }
        },
        None => json!({}),
    };
    let config = match load_config() {
        Ok(config) => config,
        Err(refusal) => {
            eprintln!("{}", json!({"error": {"code": "registry_config_refused", "message": refusal}}));
            return ExitCode::FAILURE;
        }
    };
    let store_root = config.model_store_root.as_path();
    match operation {
        "list" => {
            let records: Vec<Value> = registry::registry_list(store_root).iter().map(|record| record.to_json()).collect();
            println!("{}", json!({"installations": records}));
            ExitCode::SUCCESS
        }
        "adopt" => {
            let outcome = registry::registry_adopt(store_root);
            println!("{}", json!({"adopted": outcome.adopted, "skipped": outcome.skipped}));
            ExitCode::SUCCESS
        }
        "import" => {
            let source_path = payload.get("sourcePath").and_then(Value::as_str).unwrap_or("");
            if source_path.trim().is_empty() {
                eprintln!("{}", json!({"error": {"code": "registry_import_source_missing", "message": "import requires a sourcePath"}}));
                return ExitCode::FAILURE;
            }
            let label = payload.get("label").and_then(Value::as_str);
            let tag = payload.get("tag").and_then(Value::as_str);
            match registry::registry_import_file(store_root, Path::new(source_path.trim()), label, tag) {
                Ok(record) => {
                    println!("{}", record.to_json());
                    ExitCode::SUCCESS
                }
                Err(refusal) => {
                    eprintln!("{}", json!({"error": {"code": refusal.code, "message": refusal.message}}));
                    ExitCode::FAILURE
                }
            }
        }
        "remove" => {
            let installation_id = payload.get("installationId").and_then(Value::as_str).unwrap_or("");
            match registry::registry_remove(store_root, installation_id) {
                Ok(record) => {
                    println!("{}", json!({"removed": record.tag}));
                    ExitCode::SUCCESS
                }
                Err(refusal) => {
                    eprintln!("{}", json!({"error": {"code": refusal.code, "message": refusal.message}}));
                    ExitCode::FAILURE
                }
            }
        }
        // ------------------------------------------- orphan custody (Rust-writer law)
        // The unclaimed-directory list and its destructive reclaim, mirrored
        // from the TS store's orphan functions. The claimed set (compiled
        // catalog ids) is TypeScript's knowledge and ARRIVES AS INPUT — this
        // binary must not embed the catalog and drift from the one the product
        // actually compiled.
        "orphans-list" => {
            let known_ids = match known_ids_from_payload(&payload) {
                Ok(ids) => ids,
                Err(message) => {
                    eprintln!("{}", json!({"error": {"code": "orphans_known_ids_invalid", "message": message}}));
                    return ExitCode::FAILURE;
                }
            };
            let listed: Vec<Value> = orphans::orphans_list(store_root, &known_ids)
                .iter()
                .map(|orphan| orphan.to_json())
                .collect();
            println!("{}", json!({"orphans": listed}));
            ExitCode::SUCCESS
        }
        "orphans-reclaim" => {
            let known_ids = match known_ids_from_payload(&payload) {
                Ok(ids) => ids,
                Err(message) => {
                    eprintln!("{}", json!({"error": {"code": "orphans_known_ids_invalid", "message": message}}));
                    return ExitCode::FAILURE;
                }
            };
            let directory_name = payload.get("directoryName").and_then(Value::as_str).unwrap_or("");
            if directory_name.trim().is_empty() {
                eprintln!("{}", json!({"error": {"code": "orphans_directory_name_missing", "message": "orphans-reclaim requires a directoryName"}}));
                return ExitCode::FAILURE;
            }
            match orphans::orphans_reclaim(store_root, &known_ids, directory_name) {
                Ok(reclaimed_bytes) => {
                    println!("{}", json!({"directoryName": directory_name.trim(), "reclaimedBytes": reclaimed_bytes}));
                    ExitCode::SUCCESS
                }
                Err(refusal) => {
                    eprintln!("{}", json!({"error": {"code": refusal.code, "message": refusal.message}}));
                    ExitCode::FAILURE
                }
            }
        }
        unknown => {
            eprintln!("{}", json!({"error": {"code": "registry_operation_unknown", "message": format!("unknown registry operation {unknown:?}; known: list | adopt | import | remove | orphans-list | orphans-reclaim")}}));
            ExitCode::FAILURE
        }
    }
}

/// The claimed set for the orphan operations. Fail-closed on a missing or
/// malformed `knownIds`: defaulting an absent claim set to empty would list
/// EVERY installed model directory as an orphan, and reclaim is destructive —
/// a caller that does not supply the catalog's ids is not speaking the
/// contract.
fn known_ids_from_payload(payload: &Value) -> Result<Vec<String>, String> {
    let Some(entries) = payload.get("knownIds").and_then(Value::as_array) else {
        return Err("knownIds must be an array of the compiled catalog's model ids".to_string());
    };
    let mut ids = Vec::with_capacity(entries.len());
    for entry in entries {
        match entry.as_str() {
            Some(id) => ids.push(id.to_string()),
            None => return Err("every knownIds entry must be a string".to_string()),
        }
    }
    Ok(ids)
}

struct Config {
    port: u16,
    engine_root: PathBuf,
    model_store_root: PathBuf,
}

/// Mirrors `resolveCodevalancheManagedLocalEnginePaths` + `resolveCodevalancheManagedLocalEnginePort`:
/// CODEVALANCHE_DESKTOP_USER_DATA_DIR is the root; engine/codevalanche-models hang off it;
/// CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE overrides the store; an unparsable port
/// falls back to the contract default exactly as the TS reader does.
fn load_config() -> Result<Config, String> {
    let user_data_root = std::env::var("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            // The TS resolver falls back to %APPDATA%\Codevalanche Desktop — the
            // SHARED root. This binary refuses instead: R1-C1 runs only under
            // an explicit root, so a misconfigured spawn can never adopt or
            // poison a real installation's lock (the 2026-08-11 incident class).
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR is required (this slice never guesses the shared root)".to_string()
        })?;
    let user_data_root = PathBuf::from(user_data_root);
    let port = match std::env::var("CODEVALANCHE_MANAGED_ENGINE_PORT") {
        Ok(raw) => match raw.trim().parse::<u32>() {
            Ok(parsed) if (1..=65535).contains(&parsed) => parsed as u16,
            _ => DEFAULT_PORT,
        },
        Err(_) => DEFAULT_PORT,
    };
    let model_store_root = std::env::var("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_data_root.join("codevalanche-models"));
    Ok(Config {
        port,
        engine_root: user_data_root.join("codevalanche-engine"),
        model_store_root,
    })
}

/// Everything a request handler thread needs, shared behind one Arc. The
/// transfers map is the pause/cancel switchboard: /api/pull registers its
/// control there, /api/pull/control flips it, and completion unregisters.
struct AppState {
    config: Config,
    token: String,
    identity: ProcessIdentity,
    catalog: Vec<CatalogEntry>,
    transfers: Mutex<HashMap<String, Arc<TransferControl>>>,
    runtime: RuntimeSupervisor,
    round_claims: Mutex<round_rpc::Registry<runtime::RoundLease>>,
    shutdown: AtomicBool,
    /// For unblocking the accept loop from the /shutdown handler thread.
    server: Arc<tiny_http::Server>,
}

fn run() -> Result<(), String> {
    // Before any child exists: the proof key is this process's alone.
    engine_proof::install_from_env();
    let config = load_config()?;
    let token = random_token()?;
    let started_at_ms = now_ms()?;
    let generation = next_generation(&config.engine_root);
    let catalog = load_catalog()?;

    fs::create_dir_all(&config.engine_root)
        .map_err(|error| format!("engine_root_unwritable: {error}"))?;
    fs::create_dir_all(&config.model_store_root)
        .map_err(|error| format!("model_store_unwritable: {error}"))?;

    let server = tiny_http::Server::http(("127.0.0.1", config.port))
        .map_err(|error| format!("bind_failed: 127.0.0.1:{}: {error}", config.port))?;

    let identity = ProcessIdentity::capture(started_at_ms, generation)?;
    write_engine_json(&config)?;
    write_engine_lock(&config, &token, &identity)?;

    // The startup line is the only place the token is published — the same
    // observable-readiness idiom as codevalanche-engine-host: printed AFTER the
    // socket is bound, so a reader that sees it can immediately connect.
    println!(
        "{}",
        json!({
            "event": "codevalanche-engine-control-ready",
            "baseUrl": format!("http://127.0.0.1:{}", config.port),
            "pid": identity.pid,
        })
    );

    let server = Arc::new(server);
    let state = Arc::new(AppState {
        config,
        token,
        identity,
        catalog,
        transfers: Mutex::new(HashMap::new()),
        runtime: RuntimeSupervisor::new(),
        round_claims: Mutex::new(round_rpc::Registry::default()),
        shutdown: AtomicBool::new(false),
        server: Arc::clone(&server),
    });

    // Idle-TTL eviction (LM Studio parity: `jitModelTTL`). Armed only when the
    // parent names a TTL in the environment; unset or 0 keeps today's
    // stay-resident behavior. The floor of 60s means a pathological setting
    // cannot unload a model between two keystrokes.
    {
        let ticker_state = Arc::clone(&state);
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(30));
            if ticker_state.shutdown.load(Ordering::SeqCst) {
                break;
            }
            // V4-02: a round claim whose owner process exited stops holding
            // the model (the engine outlives the app process that took it).
            let reclaimed = round_rpc::reclaim_dead_owners(&ticker_state.round_claims, round_rpc::owner_liveness);
            if reclaimed > 0 {
                eprintln!("round-rpc: reclaimed {reclaimed} round claim(s) of an exited owner process");
            }
            let Some(ttl) = idle_ttl_from_env() else { continue };
            if ticker_state.runtime.stop_if_idle(ttl) {
                eprintln!(
                    "idle-ttl: unloaded the local model after {}s without a request",
                    ttl.as_secs()
                );
            }
        });
    }

    // One thread per request: a streamed multi-GB pull must not block the
    // status polls and pause/cancel controls arriving beside it. Loopback-only
    // and token-gated, so the concurrency exposure is the product's own calls.
    while !state.shutdown.load(Ordering::SeqCst) {
        let request = match server.recv() {
            Ok(request) => request,
            Err(_) => break,
        };
        let handler_state = Arc::clone(&state);
        std::thread::spawn(move || handle_request(request, &handler_state));
    }

    // The supervised engine host (and through it its backing engine) is
    // reaped before exit; a control plane must not orphan its children.
    state.runtime.stop();
    // Best-effort lock cleanup, mirroring the TS server's close handler. The
    // trust protocol tolerates a stale lock (identity cross-check fails), so a
    // hard kill that skips this line degrades honestly.
    //
    // W3-F6: what is left behind carries the generation forward. Deleting the
    // file outright made every replacement start at 1 again — measured on a
    // real engine-control taken out of the installer payload: an authenticated
    // /shutdown followed by a respawn produced a NEW pid, a new token, and
    // `generation: 1` both times, so a consumer watching `generation` to
    // notice the swap could not see it. The marker is the same shape the
    // product's own stale-lock reclaim writes, and it grants nothing: it has no
    // pid, port, token or identity, so every reader treats it as "no lock" —
    // exactly what deletion meant.
    let _ = write_engine_lock_release_marker(&state.config, &state.identity);
    Ok(())
}

// ---------------------------------------------------------------- trust gate

/// One request through the shared gate order: Host first, then Origin, then
/// the token — the credential is the LAST thing consulted.
///
/// `accept_x_api_key` widens the credential VOCABULARY (not the credential)
/// for the Anthropic-facade routes only: Claude Code presents the same engine
/// token under `x-api-key`, the Messages API's header. The gate's duplicate
/// and ambiguity refusals apply to the synonym exactly as to the native name.
///
/// `expected_token: None` is the ONE credential-free shape: the reachability
/// probe below. Host and Origin are still enforced — only the credential is
/// waived, and only for a route that answers no data.
fn authorize(
    request: &tiny_http::Request,
    expected_token: Option<&str>,
    accept_x_api_key: bool,
) -> Result<(), (u16, &'static str)> {
    codevalanche_loopback_http::authorize_iter(
        request.headers().iter().map(|header| codevalanche_loopback_http::Header {
            name: header.field.as_str().as_str(),
            value: header.value.as_str(),
        }),
        codevalanche_loopback_http::GatePolicy {
            expected_token,
            native_token_header: Some(TOKEN_HEADER),
            extra_native_token_header: accept_x_api_key.then_some("x-api-key"),
            allow_bearer: true,
        },
    )
    .map_err(|refusal| match refusal {
        codevalanche_loopback_http::Refusal::HostForbidden => (403, FORBIDDEN_HOST_CODE),
        codevalanche_loopback_http::Refusal::OriginForbidden => (403, FORBIDDEN_ORIGIN_CODE),
        codevalanche_loopback_http::Refusal::CredentialMissing
        | codevalanche_loopback_http::Refusal::CredentialMismatch => (401, UNAUTHORIZED_CODE),
    })
}

// ------------------------------------------------------------------- routes

fn handle_request(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let method = request.method().as_str().to_string();
    let full_url = request.url().to_string();
    let mut url_parts = full_url.splitn(2, '?');
    let url = url_parts.next().unwrap_or("").to_string();
    let raw_query = url_parts.next().map(str::to_string);

    // The Messages facade's routes accept the engine token under `x-api-key`
    // as well (Claude Code's header); every other route keeps the exact
    // pre-facade vocabulary.
    let anthropic_route = url == "/v1/messages" || url == "/v1/messages/count_tokens";
    // F-3: the FIRST request an Anthropic-compatible client makes to
    // `ANTHROPIC_BASE_URL` is an uncredentialed reachability probe —
    // Claude Code sends `HEAD /api/hello` carrying no credential at all, and
    // refuses to go further until it gets a 2xx. Gating that probe made every
    // local Claude run fail on `engine_unauthorized` before a single token was
    // generated. The probe carries and answers NO data, so waiving the
    // credential leaks nothing; Host and Origin are still enforced, so it is
    // still unreachable from a page or from off-box. Every other route keeps
    // its token gate exactly as before.
    let reachability_probe = url == REACHABILITY_PROBE_ROUTE
        && matches!(method.as_str(), "GET" | "HEAD");
    let expected_token = if reachability_probe { None } else { Some(state.token.as_str()) };
    if let Err((status, code)) = authorize(&request, expected_token, anthropic_route) {
        // A rejected credential or a forbidden host never becomes acceptable by
        // being asked again. The one thing a refusal of the health read adds is
        // the identity proof for a client's challenge: it holds no secret, and
        // a client that gets none must not send this engine its token.
        let proof = (status == 401 && method == "GET" && url == "/api/health").then(|| {
            let headers: Vec<(String, String)> =
                request.headers().iter().map(|h| (h.field.as_str().as_str().to_owned(), h.value.as_str().to_owned())).collect();
            engine_proof::answer(&headers)
        });
        respond_json_error_with(request, status, code, &json!({ "code": code, "error": code }), proof.flatten());
        return;
    }

    if runtime::raw_round_authority::should_handle(&request) {runtime::raw_round_authority::handle(request,state);return;}
    if round_rpc::request_authority::unsupported_inference_route(&request) {
        respond_json_error(request,501,"round_protocol_route_unavailable",&json!({"error":{"code":"round_protocol_route_unavailable",
            "message":"This inference route has no round request authority adapter yet."}}));return;
    }
    match (method.as_str(), url.as_str()) {
        ("POST", "/api/runtime/round/acquire") => round_rpc::handle_acquire(request,state),
        ("POST", "/api/runtime/round/release") => round_rpc::handle_release(request,state),
        // F-3: the credential-free reachability probe. It states only that a
        // Codevalanche engine answers on this origin — no model, no lifecycle,
        // no identity — because a client that has not yet been trusted must
        // learn nothing from it beyond "there is something here".
        ("GET", REACHABILITY_PROBE_ROUTE) | ("HEAD", REACHABILITY_PROBE_ROUTE) => {
            respond_json(request, 200, &json!({ "ok": true }));
        }
        ("GET", "/api/health") => {
            respond_json(request, 200, &state.identity.health_document());
        }
        ("GET", "/api/tags") => {
            let models = list_store_models(&state.config.model_store_root);
            respond_json(
                request,
                200,
                &json!({
                    "models": models,
                    "lifecycle": state.runtime.snapshot(state.identity.generation),
                }),
            );
        }
        ("GET", "/api/runtime/status") => {
            respond_json(
                request,
                200,
                &json!({
                    "ok": true,
                    "readyOnlyPrediction": true,
                    "engine": {
                        "alive": true,
                        "pid": state.identity.pid,
                        "port": state.config.port,
                    },
                    "runtime": runtime_status_snapshot(state),
                }),
            );
        }
        // `"replan": true` is sent ONLY by the desktop's agent-run preparation,
        // before the run binds an instance: it lets a changed Default context
        // reach a model that is already loaded (`start_replanning`). Every
        // other caller — the Settings Start press, the mobile bridge, a bound
        // request's reload — keeps the held model exactly as before.
        ("POST", "/api/runtime/start") => {
            let body = read_json_body(&mut request);
            let tag = string_field(&body, "model");
            let Some(entry) = resolve_startable_entry(state, &tag) else {
                respond_json_error(request, 400, "codevalanche_managed_model_unknown", &json!({
                    "code": "codevalanche_managed_model_unknown",
                    "error": "Choose an installed local model first.",
                    "runtime": state.runtime.snapshot(state.identity.generation),
                }));
                return;
            };
            let replan = body.get("replan").and_then(Value::as_bool) == Some(true);
            // Ok(true): the held model is busy and kept its window for now.
            let started = start_runtime_with_settings(state, &entry, replan);
            match started {
                Ok(replan_deferred) => respond_json(request, 200, &json!({
                    "ok": true,
                    "replanDeferred": replan_deferred,
                    "runtime": runtime_status_snapshot(state),
                })),
                Err(refusal) => respond_json_error(request, refusal.http_status, refusal.code, &json!({
                    "code": refusal.code,
                    "error": refusal.message,
                    "runtime": state.runtime.snapshot(state.identity.generation),
                })),
            }
        }
        ("POST", "/api/runtime/stop") => {
            let body = read_json_body(&mut request);
            let tag = string_field(&body, "model");
            if tag.trim().is_empty() {
                respond_json_error(request, 400, "codevalanche_engine_stop_model_required", &json!({
                    "code": "codevalanche_engine_stop_model_required",
                    "error": "Choose the model to stop.",
                    "runtime": state.runtime.snapshot(state.identity.generation),
                }));
                return;
            }
            match state.runtime.stop_model(&tag) {
                Ok(()) => respond_json(request, 200, &json!({
                    "ok": true,
                    "runtime": state.runtime.snapshot(state.identity.generation),
                })),
                Err(refusal) => respond_json_error(request, refusal.http_status, refusal.code, &json!({
                    "code": refusal.code,
                    "error": refusal.message,
                    "runtime": state.runtime.snapshot(state.identity.generation),
                })),
            }
        }
        ("POST", "/api/runtime/recover") => {
            state.runtime.recover();
            respond_json(request, 200, &json!({
                "ok": true,
                "runtime": state.runtime.snapshot(state.identity.generation),
            }));
        }
        // --- OpenAI-compatible surface, for EXTERNAL harnesses (North Star
        // plan, Phase 4). Same trust gate, same catalog, same runtime; only
        // the wire dialect differs. Consumers: the grok-build adapter and
        // scripts/grok-build-qualification.mjs.
        ("GET", "/v1/models") => {
            // TRUTH RULE: advertised == startable, exactly. The chat doors
            // admit a model through `resolve_startable_entry` — the baked
            // catalog plus the store's own verified receipts — so this list is
            // that same set and nothing else. (The pre-LM-Studio-parity stub
            // listed registry imports the chat doors then refused; today both
            // sides consult the ONE funnel, so receipts belong here.)
            //
            // D6 (round 2): a held model reports the window its execution
            // receipt OBSERVED; any other model reports what the same
            // preparation a start runs would plan right now
            // (`advertised_context`). Nothing is advertised when a start would
            // refuse. The catalog carries no reasoning-channel field, so none
            // is invented here (`emitsReasoningChannel` stays absent until a
            // real source exists).
            let inventory = store::ModelInventory::capture(&state.config.model_store_root);
            let store_entries = inventory.runtime_entries();
            let entries = advertised_context::listing(&state.catalog, &store_entries);
            let windows = advertised_context::advertised_all(&state.runtime, &entries, &inventory);
            let data: Vec<Value> = entries
                .iter()
                .zip(windows)
                .map(|(entry, window)| {
                    let mut model = json!({
                        "id": entry.tag,
                        "label": entry.label,
                        "object": "model",
                        "created": 0,
                        "owned_by": "creator-local",
                    });
                    if let Some((context_window, kv_cache_type)) = window {
                        model["codevalanche"] = json!({
                            "contextWindowTokens": context_window,
                            "kvCacheType": kv_cache_type,
                        });
                    }
                    model
                })
                .collect();
            respond_json(request, 200, &json!({ "object": "list", "data": data }));
        }
        ("POST", "/v1/chat/completions") => handle_openai_chat(request, state),
        // --- Protocol facades (owner-approved): the Anthropic Messages wire
        // for Claude Code and the OpenAI Responses wire for Codex. BOTH
        // translate onto the ONE canonical executor behind
        // `handle_openai_chat` — same catalog gate, same start-on-demand, same
        // loopback upstream — and neither owns an agent loop or a second
        // executor.
        ("POST", "/v1/messages") => facade_anthropic::handle_messages(request, state),
        ("POST", "/v1/messages/count_tokens") => {
            facade_anthropic::handle_count_tokens(request, state)
        }
        ("GET", "/generation-progress") => respond_json(request, 200, &generation_progress::read(raw_query.as_deref())),
        ("POST", "/v1/responses") => facade_responses::handle_responses(request, state),
        ("POST", "/api/chat") => handle_chat(request, state),
        ("POST", "/api/pull") => handle_pull(request, state),
        ("POST", "/api/pull/control") | ("POST", "/api/pull/pause") | ("POST", "/api/pull/cancel") => {
            let body = read_json_body(&mut request);
            let tag = string_field(&body, "model");
            let op = match url.as_str() {
                "/api/pull/pause" => "pause".to_string(),
                "/api/pull/cancel" => "cancel".to_string(),
                _ => string_field(&body, "op"),
            };
            let transfers = state.transfers.lock().expect("transfers lock");
            let control = transfers.get(&tag).cloned();
            drop(transfers);
            match (op.as_str(), control) {
                ("pause", Some(control)) => {
                    control.pause.store(true, Ordering::SeqCst);
                    respond_json(request, 200, &json!({ "status": "paused" }));
                }
                ("pause", None) => respond_json(request, 200, &json!({ "status": "not_running" })),
                ("cancel", Some(control)) => {
                    control.cancel.store(true, Ordering::SeqCst);
                    respond_json(request, 200, &json!({ "status": "canceling" }));
                }
                ("cancel", None) => respond_json(request, 200, &json!({ "status": "not_running" })),
                _ => respond_json(request, 400, &json!({ "error": "unsupported_control_op" })),
            }
        }
        ("DELETE", "/api/delete") => {
            let body = read_json_body(&mut request);
            let tag = string_field(&body, "model");
            let Some(entry) = resolve_startable_entry(state, &tag) else {
                respond_json(request, 500, &json!({ "ok": false, "error": "Unknown Codevalanche local model." }));
                return;
            };
            // A model whose bytes are mid-download must not be deleted from
            // under its own transfer; the download owns the staging tree.
            if state.transfers.lock().expect("transfers lock").contains_key(&tag) {
                respond_json(request, 409, &json!({ "ok": false, "error": "codevalanche_managed_model_lifecycle_busy" }));
                return;
            }
            // A loaded model's files must not be changed under the runtime:
            // the engine, not the UI, is the authority that refuses.
            if state.runtime.holds(&tag) {
                respond_json(request, 409, &json!({
                    "ok": false,
                    "error": "Unload this model before changing its files.",
                }));
                return;
            }
            if let Some(record) = runtime_registry_record(&state.config.model_store_root, &entry) {
                match registry::registry_remove(&state.config.model_store_root, &record.installation_id) {
                    Ok(_) => respond_json(request, 200, &json!({ "status": "deleted" })),
                    Err(refusal) => respond_json(request, refusal.http_status, &json!({
                        "ok": false, "error": refusal.message, "code": refusal.code,
                    })),
                }
                return;
            }
            let model_dir = transfer::final_model_dir(&state.config.model_store_root, &entry);
            match fs::remove_dir_all(&model_dir) {
                Ok(()) => respond_json(request, 200, &json!({ "status": "deleted" })),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    respond_json(request, 200, &json!({ "status": "deleted" }));
                }
                Err(error) => respond_json(
                    request,
                    500,
                    &json!({ "ok": false, "error": format!("delete failed: {error}") }),
                ),
            }
        }
        // ------------------------------------------------ F1 registry surface
        // The installation registry (WO-LOCAL-RUNTIME-BUS F1): Rust writes the
        // records TypeScript reads. Same trust gate as every other route; the
        // typed refusal envelope is {"error": {code, message}}.
        ("GET", "/api/registry") => {
            let installations: Vec<Value> = registry::registry_list(&state.config.model_store_root)
                .iter()
                .map(|record| record.to_json())
                .collect();
            respond_json(request, 200, &json!({ "installations": installations }));
        }
        ("POST", "/api/registry/adopt") => {
            let outcome = registry::registry_adopt(&state.config.model_store_root);
            respond_json(
                request,
                200,
                &json!({ "adopted": outcome.adopted, "skipped": outcome.skipped }),
            );
        }
        ("POST", "/api/registry/import") => {
            let body = read_json_body(&mut request);
            let source_path = string_field(&body, "sourcePath").trim().to_string();
            if source_path.is_empty() {
                respond_json(request, 400, &json!({
                    "error": { "code": "registry_source_missing", "message": "sourcePath is required." },
                }));
                return;
            }
            let label = body.get("label").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty());
            let tag = body.get("tag").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty());
            match registry::registry_import_file(
                &state.config.model_store_root,
                Path::new(&source_path),
                label,
                tag,
            ) {
                Ok(record) => respond_json(request, 200, &record.to_json()),
                Err(refusal) => respond_json(request, refusal.http_status, &json!({
                    "error": { "code": refusal.code, "message": refusal.message },
                })),
            }
        }
        ("DELETE", "/api/registry") => {
            // Param idiom of DELETE /api/delete (JSON body), plus the query
            // form the route is documented with: ?id= wins when present.
            let query_id = raw_query
                .as_deref()
                .and_then(|query| {
                    query
                        .split('&')
                        .find_map(|pair| pair.strip_prefix("id="))
                        .map(|value| value.trim().to_string())
                })
                .filter(|value| !value.is_empty());
            let id = match query_id {
                Some(id) => id,
                None => {
                    let body = read_json_body(&mut request);
                    string_field(&body, "id")
                }
            };
            match registry::registry_remove(&state.config.model_store_root, &id) {
                Ok(record) => respond_json(request, 200, &json!({ "removed": record.tag })),
                Err(refusal) => respond_json(request, refusal.http_status, &json!({
                    "error": { "code": refusal.code, "message": refusal.message },
                })),
            }
        }
        ("POST", "/shutdown") => {
            // The acknowledgement is a lifecycle receipt: by the time the
            // parent may remove engine state, the supervised host and its
            // backing process tree have already been stopped and reaped.
            state.runtime.stop();
            state.shutdown.store(true, Ordering::SeqCst);
            respond_json(request, 200, &json!({ "ok": true }));
            state.server.unblock();
        }
        _ => {
            respond_json_error(
                request,
                404,
                "engine_route_not_found",
                &json!({ "code": "engine_route_not_found", "error": "engine_route_not_found" }),
            );
        }
    }
}

// ------------------------------------------------------------------- chat

/// POST /api/chat — the sidecar's prompt door: an unloaded model is started on
/// demand (exactly promptModel's behavior), then the prompt is proxied to the
/// supervised engine host's codevalanche-native `/api/chat` with tokens relayed as
/// flushed chunks.
fn handle_chat(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let mut body = read_json_body(&mut request);
    let tag = string_field(&body, "model");
    let Some(entry) = resolve_startable_entry(state, &tag) else {
        respond_json_error(request, 400, "codevalanche_managed_model_unknown", &json!({
            "code": "codevalanche_managed_model_unknown",
            "error": "Unknown Codevalanche local model.",
        }));
        return;
    };
    let already_holds = state
        .runtime
        .chat_target()
        .map(|(_, _, held)| held == entry.tag)
        .unwrap_or(false);
    if !already_holds {
        if let Err(refusal) = start_runtime_with_settings(state, &entry, false) {
            respond_json_error(
                request,
                refusal.http_status,
                refusal.code,
                &json!({ "code": refusal.code, "error": refusal.message }),
            );
            return;
        }
    }
    // F-02: the lease is taken HERE and dropped only when this function
    // returns - after the last streamed byte, not when the upstream call
    // returns. While it lives the model cannot be evicted or switched away.
    let Some((host_port, token, _, _lease)) = state.runtime.chat_lease(&entry.tag) else {
        respond_json_error(
            request,
            503,
            "codevalanche_local_engine_runtime_unavailable",
            &json!({
                "code": "codevalanche_local_engine_runtime_unavailable",
                "error": "codevalanche_local_engine_runtime_unavailable",
            }),
        );
        return;
    };
    if let Err(refusal) = local_response_guard::prepare_request(&state.runtime, &entry, &mut body) {
        respond_json_error(request, refusal.http_status, refusal.code, &json!({"code":refusal.code,"error":refusal.message}));
        return;
    }
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(true);
    if !stream {
        match proxy_chat_buffered(&state.runtime, host_port, &token, &tag, body) {
            Ok(translated) => respond_json(request, 200, &translated),
            Err(failure) => {
                if let Some(overflow) = runtime::read_context_window_exceeded(&failure) {
                    respond_json(request, 400, &json!({
                        "error": "context_window_exceeded", "requestedTokens": overflow.requested_tokens,
                        "effectiveContextTokens": overflow.effective_tokens,
                    }));
                } else {
                    respond_json(request, 502, &json!({ "error": failure.detail }));
                }
            }
        }
        return;
    }
    let mut client = request.into_writer();
    if write_flushed(
        client.as_mut(),
        b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n",
    )
    .is_err()
    {
        return;
    }
    if let Err(failure) = proxy_chat_stream(&state.runtime, client.as_mut(), host_port, &token, &tag, body) {
        // Headers are already on the wire; the failure is reported as a
        // terminal frame instead of a silent truncation.
        let terminal = if let Some(overflow) = runtime::read_context_window_exceeded(&failure) {
            json!({ "error": "context_window_exceeded", "done": true,
                "requestedTokens": overflow.requested_tokens, "effectiveContextTokens": overflow.effective_tokens })
        } else { json!({ "error": failure.detail, "done": true }) };
        let _ = write_ndjson_chunk(client.as_mut(), &terminal);
        let _ = write_flushed(client.as_mut(), b"0\r\n\r\n");
    }
}

/// POST /v1/chat/completions — the OpenAI-compatible prompt door. Start-on-
/// demand and refusal shapes mirror /api/chat; the response is whatever the
/// upstream engine host answers, because BOTH backing modes already answer in
/// the OpenAI dialect — only the REQUEST needs per-mode translation
/// (`openai_chat_upstream`). Streaming relays the upstream's SSE bytes
/// verbatim, chunk-framed and flushed.
fn handle_openai_chat(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let mut body = read_json_body(&mut request);
    let ready_only = body.as_object_mut().and_then(|fields| fields.remove("codevalanche_ready_only"))
        .and_then(|value| value.as_bool()).unwrap_or(false);
    let tag = string_field(&body, "model");
    let Some(entry) = resolve_startable_entry(state, &tag) else {
        respond_json_error(
            request,
            404,
            "model_not_found",
            &json!({ "error": {
                "message": format!("model not found: {tag}"),
                "type": "invalid_request_error",
                "code": "model_not_found",
            } }),
        );
        return;
    };
    let already_holds = state
        .runtime
        .chat_target()
        .map(|(_, _, held)| held == entry.tag)
        .unwrap_or(false);
    if ready_only && !already_holds {
        respond_json_error(request, 503, "prediction_model_not_ready", &json!({ "error": {
            "message": "The local model is no longer ready.",
            "type": "engine_error", "code": "prediction_model_not_ready",
        } }));
        return;
    }
    if !already_holds {
        if let Err(refusal) = start_runtime_with_settings(state, &entry, false) {
            respond_json_error(
                request,
                refusal.http_status,
                refusal.code,
                &json!({ "error": {
                    "message": refusal.message,
                    "type": "engine_error",
                    "code": refusal.code,
                } }),
            );
            return;
        }
    }
    // F-02: held for the whole request, streamed or buffered.
    let target = if ready_only { state.runtime.prediction_lease(&entry.tag) } else { state.runtime.chat_lease(&entry.tag) };
    let Some((host_port, token, _, _lease)) = target else {
        respond_json_error(
            request,
            503,
            "codevalanche_local_engine_runtime_unavailable",
            &json!({ "error": {
                "message": "codevalanche_local_engine_runtime_unavailable",
                "type": "engine_error",
                "code": "codevalanche_local_engine_runtime_unavailable",
            } }),
        );
        return;
    };
    // OpenAI convention: no `stream` field means buffered.
    if let Err(refusal) = local_response_guard::prepare_request(&state.runtime, &entry, &mut body) {
        respond_json_error(request, refusal.http_status, refusal.code, &json!({"error":{
            "code":refusal.code,"message":refusal.message,"type":"invalid_request_error"}}));
        return;
    }
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    if !stream {
        match proxy_openai_chat_buffered(&state.runtime, host_port, &token, body) {
            Ok(translated) => respond_json(request, 200, &translated),
            // F-5: the same typed context refusal the two protocol facades
            // answer, in this door's own error shape.
            Err(failure) => match runtime::read_context_window_exceeded(&failure) {
                Some(overflow) => respond_json_error(
                    request,
                    400,
                    CONTEXT_WINDOW_EXCEEDED_CODE,
                    &json!({ "error": {
                        "message": overflow.message(),
                        "type": "invalid_request_error",
                        "code": CONTEXT_WINDOW_EXCEEDED_CODE,
                        "effectiveContextTokens": overflow.effective_tokens,
                        "requestedTokens": overflow.requested_tokens,
                    } }),
                ),
                None => respond_json_error(
                    request,
                    502,
                    "upstream_error",
                    &json!({ "error": { "message": failure.detail, "type": "upstream_error", "code": "upstream_error" } }),
                ),
            },
        }
        return;
    }
    let mut client = request.into_writer();
    if write_flushed(
        client.as_mut(),
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n",
    )
    .is_err()
    {
        return;
    }
    if let Err(failure) = proxy_openai_chat_stream(&state.runtime, client.as_mut(), host_port, &token, body) {
        // Headers are already on the wire; report as a terminal SSE event
        // instead of a silent truncation. F-5 travels here too: the frame
        // names the typed code so a reader of the stream learns the same
        // thing a buffered caller would.
        let terminal = match runtime::read_context_window_exceeded(&failure) {
            Some(overflow) => json!({ "error": {
                "message": overflow.message(),
                "type": "invalid_request_error",
                "code": CONTEXT_WINDOW_EXCEEDED_CODE,
                "effectiveContextTokens": overflow.effective_tokens,
                "requestedTokens": overflow.requested_tokens,
            } }),
            None => json!({ "error": { "message": failure.detail, "type": "upstream_error", "code": "upstream_error" } }),
        };
        let _ = write_sse_data_chunk(client.as_mut(), &terminal.to_string());
        let _ = write_flushed(client.as_mut(), b"0\r\n\r\n");
    }
}

// ------------------------------------------------------------------- pull

/// POST /api/pull — the sidecar's exact envelope:
///   stream:true  -> 200 x-ndjson progress lines then a terminal line
///                   ({status:"success"|"paused"|"canceled"|"error"});
///   stream:false -> one JSON body after the transfer settles.
/// Busy and not-downloadable are refused BEFORE any header is written, so the
/// caller always gets a typed status for them.
fn handle_pull(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let body = read_json_body(&mut request);
    let tag = string_field(&body, "model");
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(true);

    // Catalog entries first; otherwise a discovery pull may carry its own
    // fully-specified, validated artifact (LM Studio parity, 20260829).
    let resolved = match find_by_tag(&state.catalog, &tag).cloned() {
        Some(entry) => Some((entry, None)),
        None => match parse_pull_artifact(
            &state.catalog,
            &state.config.model_store_root,
            &tag,
            &body,
        ) {
            Ok(Some((entry, extras))) => Some((entry, Some(extras))),
            Ok(None) => None,
            Err((status, code)) => {
                respond_json(request, status, &json!({ "error": code }));
                return;
            }
        },
    };
    let Some((entry, receipt_extras)) = resolved else {
        respond_json(
            request,
            400,
            &json!({ "error": "This model is not available as a Codevalanche-managed GGUF download." }),
        );
        return;
    };

    // Replacing files the runtime is running from is refused with the same
    // actionable message as a remove.
    if state.runtime.holds(&tag) {
        respond_json(request, 409, &json!({ "error": "Unload this model before changing its files." }));
        return;
    }

    // One transfer per model: a second press while bytes are moving is the
    // lifecycle-busy refusal, exactly as the TypeScript store answers it.
    let control = {
        let mut transfers = state.transfers.lock().expect("transfers lock");
        if transfers.contains_key(&tag) {
            drop(transfers);
            respond_json(request, 409, &json!({ "error": "codevalanche_managed_model_lifecycle_busy" }));
            return;
        }
        let control = TransferControl::new();
        transfers.insert(tag.clone(), Arc::clone(&control));
        control
    };

    let outcome_state = Arc::clone(state);
    let unregister = |state: &Arc<AppState>, tag: &str| {
        state.transfers.lock().expect("transfers lock").remove(tag);
    };

    if !stream {
        let transfer_request = TransferRequest {
            entry: &entry,
            model_store_root: &outcome_state.config.model_store_root,
            control,
            receipt_extras: receipt_extras.clone(),
        };
        let outcome = run_transfer(&transfer_request, |_, _| {});
        unregister(state, &tag);
        match outcome {
            TransferOutcome::Published { sha256 } => {
                respond_json(request, 200, &json!({ "status": "success", "digest": sha256 }));
            }
            TransferOutcome::Paused => respond_json(request, 200, &json!({ "status": "paused" })),
            TransferOutcome::Canceled => respond_json(request, 200, &json!({ "status": "canceled" })),
            TransferOutcome::Refused { code, detail, disk } => {
                respond_json(request, 502, &transfer_refusal_body(code, &detail, disk));
            }
        }
        return;
    }

    // Streaming mode over the RAW writer, the engine-host's own idiom:
    // tiny_http's chunked encoder accumulates up to 8KiB before emitting
    // anything, so a Response-based stream held the headers AND the progress
    // lines hostage until the transfer ended (measured: the client's fetch
    // resolved only at body completion on a 1MB fixture). Hand-written chunked
    // framing with a flush per line puts the head on the wire immediately and
    // every progress line after it as it happens — exactly what the TS
    // sidecar's writeHead(200) + response.write() gave its callers.
    let mut client = request.into_writer();
    let head_ok = write_flushed(
        client.as_mut(),
        b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n",
    )
    .is_ok();
    let mut client_alive = head_ok;
    let mut last_emitted: u64 = 0;
    let mut emitted_any = false;
    let transfer_request = TransferRequest {
        entry: &entry,
        model_store_root: &state.config.model_store_root,
        control,
        receipt_extras,
    };
    let outcome = run_transfer(&transfer_request, |completed, total| {
        if !emitted_any || completed == total || completed >= last_emitted + 1024 * 1024 {
            emitted_any = true;
            last_emitted = completed;
            if client_alive {
                let line = json!({ "status": "Downloading GGUF", "completed": completed, "total": total });
                // A client that went away must not kill the install: the TS
                // sidecar's response.write on a closed socket is a no-op and
                // the download continues — same posture here.
                client_alive = write_ndjson_chunk(client.as_mut(), &line).is_ok();
            }
        }
    });
    let terminal = match &outcome {
        TransferOutcome::Published { .. } => {
            json!({ "status": "success", "completed": entry.size_bytes, "total": entry.size_bytes })
        }
        TransferOutcome::Paused => json!({ "status": "paused" }),
        TransferOutcome::Canceled => json!({ "status": "canceled" }),
        TransferOutcome::Refused { code, detail, disk } => {
            let mut line = transfer_refusal_body(code, detail, *disk);
            line["status"] = json!("error");
            line
        }
    };
    if client_alive {
        let _ = write_ndjson_chunk(client.as_mut(), &terminal);
        let _ = write_flushed(client.as_mut(), b"0\r\n\r\n");
    }
    unregister(state, &tag);
}

/// One transfer refusal on the wire. `error` keeps the exact
/// `code: detail` string the shipped TypeScript readers already parse; `code`
/// is added beside it so a reader can switch on the STABLE class instead of
/// a localized OS sentence, and `needed`/`free` carry the measured bytes when
/// the disk-full class could measure them (F-05).
fn transfer_refusal_body(code: &str, detail: &str, disk: Option<DiskShortfall>) -> Value {
    let mut body = json!({
        "code": code,
        "error": format!("{code}: {detail}"),
    });
    if let Some(shortfall) = disk {
        if let Some(needed) = shortfall.needed_bytes {
            body["needed"] = json!(needed);
        }
        if let Some(free) = shortfall.free_bytes {
            body["free"] = json!(free);
        }
    }
    body
}

/// Raw bytes out to the client, flushed immediately. The flush IS the feature:
/// without it the bytes wait in a buffer while the caller's progress bar and
/// fetch resolution starve (the engine-host's documented lesson).
fn write_flushed(client: &mut dyn std::io::Write, bytes: &[u8]) -> std::io::Result<()> {
    client.write_all(bytes)?;
    client.flush()
}

/// One NDJSON line as a single HTTP chunk, flushed. Never called with an empty
/// payload — a zero-length chunk is the chunked-encoding TERMINATOR.
fn write_ndjson_chunk(client: &mut dyn std::io::Write, line: &Value) -> std::io::Result<()> {
    let payload = format!("{line}\n");
    write_flushed(client, format!("{:x}\r\n", payload.len()).as_bytes())?;
    write_flushed(client, payload.as_bytes())?;
    write_flushed(client, b"\r\n")
}

/// One SSE `data:` event as a single HTTP chunk, flushed. Same non-empty rule
/// as `write_ndjson_chunk`.
fn write_sse_data_chunk(client: &mut dyn std::io::Write, payload: &str) -> std::io::Result<()> {
    let event = format!("data: {payload}\n\n");
    write_flushed(client, format!("{:x}\r\n", event.len()).as_bytes())?;
    write_flushed(client, event.as_bytes())?;
    write_flushed(client, b"\r\n")
}

/// One NAMED SSE event (`event: <name>\ndata: <payload>\n\n`) as a single
/// HTTP chunk, flushed. The Anthropic Messages stream and the OpenAI
/// Responses stream are both NAMED-event protocols — a `data:`-only stream is
/// not a conforming answer on either wire, which is why this writer exists
/// beside `write_sse_data_chunk` instead of replacing it.
fn write_sse_event_chunk(
    client: &mut dyn std::io::Write,
    event_name: &str,
    payload: &Value,
) -> std::io::Result<()> {
    let event = format!("event: {event_name}\ndata: {payload}\n\n");
    write_flushed(client, format!("{:x}\r\n", event.len()).as_bytes())?;
    write_flushed(client, event.as_bytes())?;
    write_flushed(client, b"\r\n")
}

fn read_json_body(request: &mut tiny_http::Request) -> Value {
    let mut raw = String::new();
    let _ = request.as_reader().take(8 * 1024 * 1024).read_to_string(&mut raw);
    serde_json::from_str(&raw).unwrap_or(Value::Null)
}

/// Why a request body was NOT a usable JSON document. The legacy
/// `read_json_body` collapses both cases into `Value::Null`; the protocol
/// facades owe their callers the distinction (an 8MiB overflow and a typo are
/// different bugs on the caller's side).
enum BodyRefusal {
    TooLarge,
    Malformed,
}

const MAX_BODY_BYTES: u64 = 8 * 1024 * 1024;

/// The facade body reader: same 8MiB cap as `read_json_body`, but typed. Reads
/// one byte past the cap so an exactly-at-limit body still parses while an
/// over-limit body is REPORTED as oversized instead of being silently
/// truncated into a parse error.
fn read_json_body_checked(request: &mut tiny_http::Request) -> Result<(Value, usize), BodyRefusal> {
    let mut raw = Vec::new();
    request
        .as_reader()
        .take(MAX_BODY_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| BodyRefusal::Malformed)?;
    if raw.len() as u64 > MAX_BODY_BYTES {
        return Err(BodyRefusal::TooLarge);
    }
    // The RECEIVED byte count travels with the parsed document. A facade that
    // re-serialises the value in order to measure it reports its own
    // formatting rather than what the harness actually sent — and the size of
    // the harness prompt is the number H07 is about, so it is taken from the
    // socket and carried, once.
    let received_bytes = raw.len();
    serde_json::from_slice(&raw)
        .map(|body| (body, received_bytes))
        .map_err(|_| BodyRefusal::Malformed)
}

/// A fresh wire identifier: `<prefix>_<32 hex chars>` from the OS CSPRNG (the
/// same entropy door as the auth token — no uuid dependency needed for ids
/// whose only jobs are uniqueness and unguessability).
fn mint_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    if os_random_bytes(&mut bytes).is_err() {
        // Entropy exhaustion mid-request is practically unreachable; a
        // process-unique fallback keeps the id usable without inventing
        // randomness that was not there.
        return format!("{prefix}_{}_{}", std::process::id(), now_ms().unwrap_or(0));
    }
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{prefix}_{hex}")
}

/// Start-on-demand + target resolution, the exact sequence `handle_openai_chat`
/// performs, shared so both protocol facades ride the SAME canonical executor
/// path (catalog admission happens in the caller — each facade speaks its own
/// unknown-model refusal shape).
/// F-02: the LEASE travels with the target, so a facade cannot proxy a request
/// without holding a claim on the model it is proxying to. Callers bind it to a
/// local that lives for the whole request.
fn start_and_target(
    state: &Arc<AppState>,
    entry: &CatalogEntry,
) -> Result<(u16, String, runtime::RequestLease), runtime::RuntimeRefusal> {
    let already_holds = state
        .runtime
        .chat_target()
        .map(|(_, _, held)| held == entry.tag)
        .unwrap_or(false);
    if !already_holds {
        start_runtime_with_settings(state, entry, false)?;
    }
    match state.runtime.chat_lease(&entry.tag) {
        Some((host_port, token, _, lease)) => Ok((host_port, token, lease)),
        None => Err(runtime::RuntimeRefusal {
            http_status: 503,
            code: "codevalanche_local_engine_runtime_unavailable",
            message: "the runtime reported no chat target after a successful start".to_string(),
        }),
    }
}

/// The lifecycle snapshot the status and start doors answer with, plus
/// `planInputsCurrent` for a ready model: whether it was planned from the
/// Default context the user asks for NOW. `false` is what tells the desktop's
/// agent-run preparation to send its `"replan": true` start; any other value
/// (true, or absent because nothing is ready or the load stated no inputs)
/// keeps the warm path at zero extra requests. Computed here rather than in
/// `RuntimeSupervisor::snapshot`, which every bound request reads, so only
/// these two doors pay for reading the settings file.
fn runtime_status_snapshot(state: &AppState) -> Value {
    let mut snapshot = state.runtime.snapshot(state.identity.generation);
    snapshot["loadGuardrailsMode"] = json!(saved_load_guardrail_mode());
    if snapshot["loadGuardrailsMode"]=="unavailable" {
        if let Err(error)=saved_load_guardrail_mode_checked() {
            snapshot["runtimeSettingsError"]=json!({"code":error.code,"message":error.message});
        }
    }
    if let Some(entry) = snapshot["tag"].as_str().and_then(|tag| resolve_startable_entry(state, tag)) {
        snapshot["modelSettings"] = saved_model_runtime_settings(&entry);
        snapshot["requestedContextTokens"] = json!(saved_model_runtime_setting(&entry, "contextTokens"));
    }
    let held = (snapshot["modelReady"] == json!(true))
        .then(|| snapshot["tag"].as_str().map(str::to_owned))
        .flatten();
    if let Some(current) = held
        .and_then(|tag| resolve_startable_entry(state, &tag))
        .and_then(|entry| state.runtime.planning_inputs_current(&entry))
    {
        snapshot["planInputsCurrent"] = json!(current);
    }
    snapshot
}

/// L3's paired runtime adapter owns saved policy for direct AND bound loads,
/// before effects, and reuses the same observed resources for physical planning.
fn start_runtime_with_settings(state: &AppState, entry: &CatalogEntry, replan: bool) -> Result<bool, runtime::RuntimeRefusal> {
    start_runtime_with_captured_settings(entry, replan, |captured, replan| {
        state.runtime.start_with_settings(entry, &state.config.model_store_root, &state.config.engine_root, replan, captured)
            .map(|result| result == runtime::StartResult::ReplanDeferred)
    })
}

/// The normal command boundary produces the capture, before any executor runs.
/// Preserve a capture error as input: L3 may keep an already held warm instance,
/// but a new preparation must refuse it rather than reread a different document.
fn start_runtime_with_captured_settings<T>(entry: &CatalogEntry, replan: bool,
    execute: impl FnOnce(Result<runtime_settings::RuntimeSettingsSnapshot, runtime::RuntimeRefusal>, bool)
        -> Result<T, runtime::RuntimeRefusal>,
) -> Result<T, runtime::RuntimeRefusal> {
    let captured = runtime_settings::capture_runtime_settings(entry);
    execute(captured, replan)
}

fn string_field(body: &Value, key: &str) -> String {
    body.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// The idle-unload TTL in force, in precedence order: the operator's explicit
/// environment value, then the user's saved setting, then THE DEFAULT THE
/// PARENT DECLARED.
///
/// H10, 2026-09-13: the last arm did not exist. A profile that had never
/// written `codevalanche-local-ai-runtime-settings.json` gave this function
/// nothing, it armed no ticker, and a 27B model sat resident through six idle
/// hours — while Settings › Local AI stated, and the voice engine's idle sweep
/// repeated, a default of 3600 s. An advertised default that is not applied is
/// not a default; it is a sentence.
///
/// The number still is not invented here: it arrives under
/// `CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_SECONDS` from the ONE module
/// that declares it, so there is exactly one place to change it. An unparented
/// control plane gets no such variable and keeps today's behaviour — evicting
/// nothing — because tuning nobody chose is still tuning nobody chose.
fn idle_ttl_from_env() -> Option<std::time::Duration> {
    let explicit = std::env::var("CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS").ok();
    let declared = std::env::var("CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_SECONDS").ok();
    resolve_idle_ttl(
        explicit.as_deref(),
        saved_runtime_setting("idleUnloadSeconds"),
        declared.as_deref(),
    )
}

/// The precedence itself, as a pure function so it is testable without an
/// environment: explicit > saved > declared default > nothing. `0` is the
/// user's "never unload" at EVERY level and stops the search there — it is an
/// answer, not an absence.
fn resolve_idle_ttl(
    explicit: Option<&str>,
    saved: Option<u64>,
    declared_default: Option<&str>,
) -> Option<std::time::Duration> {
    let raw = explicit
        .map(str::to_string)
        .or_else(|| saved.map(|seconds| seconds.to_string()))
        .or_else(|| declared_default.map(str::to_string))?;
    parse_idle_ttl(&raw)
}

/// The same persisted preferences the Studio settings route owns. Read again
/// for each new load/tick so a long-lived control plane cannot freeze them.
pub(crate) fn saved_runtime_setting(key: &str) -> Option<u64> {
    let document = runtime_settings::read_document().ok()?;
    match key {
        "idleUnloadSeconds" => document
            .get("settings")?
            .get(key)?
            .as_u64()
            .filter(|seconds| *seconds <= 604_800),
        "defaultContextTokens" => runtime_settings::saved_default_context_tokens(&document),
        _ => None,
    }
}
fn parse_idle_ttl(raw: &str) -> Option<std::time::Duration> {
    let seconds = raw.trim().parse::<u64>().ok()?;
    if seconds == 0 {
        return None;
    }
    Some(std::time::Duration::from_secs(seconds.max(60)))
}

/// RC-4: the header Claude Code and Codex read before deciding to retry.
/// Without it a DETERMINISTIC 503 (the llama-server executable is not
/// installed) was retried ten times over three minutes, so a permanent
/// condition looked like a hang instead of an answer.
pub(crate) const SHOULD_RETRY_HEADER: &str = "x-should-retry";

/// Is this refusal DETERMINISTIC -- will the same request be refused the same
/// way until a human changes something?
///
/// Every 4xx is, by the meaning of 4xx: the request, the credential or the
/// named model is wrong. Above that, only the named lifecycle refusals are: a
/// missing executable, a model that is not installed, a load plan that does not
/// parse, an environment that names no host. Everything else (an upstream read
/// that failed, a runtime mid-start) stays retryable, because those genuinely
/// do change on their own.
pub(crate) fn is_permanent_refusal(status: u16, code: &str) -> bool {
    // M8.3b: 429 is the one 4xx that is NOT a statement about the request. It
    // says the engine is busy at this instant, and the whole meaning of the
    // status is that the identical request succeeds once it is not. This
    // control plane produces exactly one of them — the engine host's
    // `slot_queue_full`, which travels with the delay the host measured — and
    // answering it `x-should-retry: false` told Codex and Claude Code to give
    // up on a condition that clears by itself.
    if status == 429 {
        return false;
    }
    if (400..500).contains(&status) {
        return true;
    }
    matches!(
        code,
        "codevalanche_llama_server_executable_missing"
            | "codevalanche_rust_engine_host_unavailable"
            | "codevalanche_managed_model_not_installed"
            | "codevalanche_managed_model_unknown"
            | "codevalanche_engine_host_uncontained"
            | "codevalanche_engine_plan_template_invalid"
            | "codevalanche_engine_plan_unwritable"
            | "codevalanche_engine_plan_secret_unavailable"
            | "codevalanche_engine_autotune_invalid"
            | "codevalanche_engine_autotune_unreadable"
    )
}

/// One typed refusal on the wire: the JSON body the door already speaks, plus
/// `x-should-retry` stating whether retrying can possibly help. The header is
/// emitted on EVERY error answer -- a client left to guess is the condition
/// this closes.
pub(crate) fn respond_json_error(
    request: tiny_http::Request,
    status: u16,
    code: &str,
    body: &Value,
) {
    respond_json_error_with(request, status, code, body, None);
}

fn respond_json_error_with(
    request: tiny_http::Request,
    status: u16,
    code: &str,
    body: &Value,
    extra: Option<tiny_http::Header>,
) {
    let retry = if is_permanent_refusal(status, code) { "false" } else { "true" };
    let payload = body.to_string();
    let response = tiny_http::Response::from_string(payload)
        .with_status_code(status)
        .with_header(
            tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .expect("static header"),
        )
        .with_header(
            tiny_http::Header::from_bytes(SHOULD_RETRY_HEADER.as_bytes(), retry.as_bytes())
                .expect("static header"),
        );
    let response = match extra {
        Some(header) => response.with_header(header),
        None => response,
    };
    let _ = request.respond(response);
}

fn respond_json(request: tiny_http::Request, status: u16, body: &Value) {
    let payload = body.to_string();
    let response = tiny_http::Response::from_string(payload)
        .with_status_code(status)
        .with_header(
            tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .expect("static header"),
        );
    let _ = request.respond(response);
}

// ------------------------------------------------------------- model store

/// One /api/tags entry from one receipt directory, or None when the store's
/// rules cannot vouch for it. Mirrors the reader the TS lister uses:
///   - `model.json` parses and carries every metadata field with its type
///     (tag, modelId, label, repo, file, quant, sizeBytes, downloadedAt, sha256);
///   - the directory contains EXACTLY the receipt and the artifact it names
///     (`readValidCodevalancheManagedLocalEngineFinal`'s two-entry rule);
///   - nothing is invented for missing fields.
fn runtime_registry_record(store_root: &Path, entry: &CatalogEntry) -> Option<registry::InstallationRecord> {
    if !entry.id.starts_with("registry-") {
        return None;
    }
    registry::registry_list(store_root).into_iter().find(|record| {
        entry.id == format!("registry-{}", record.installation_id)
            && entry.tag == record.tag
            && entry.sha256 == record.sha256
            && entry.size_bytes == record.size_bytes
    })
}

pub(crate) fn runtime_artifact_path(store_root: &Path, entry: &CatalogEntry) -> PathBuf {
    runtime_registry_record(store_root, entry)
        .map(|record| record.artifact_path(store_root))
        .unwrap_or_else(|| transfer::final_model_dir(store_root, entry).join(&entry.file))
}

/// The one admission funnel for the runtime doors (start, chat, facades,
/// delete): the baked catalog first, then store receipts and registry imports. What this
/// returns is exactly what `RuntimeSupervisor::start` can launch — /v1/models
/// advertises the same set, so advertised == startable holds across both
/// sources.
fn resolve_startable_entry(state: &AppState, tag: &str) -> Option<CatalogEntry> {
    resolve_startable_entry_from(&state.catalog, &state.config.model_store_root, tag)
}

fn resolve_startable_entry_from(
    catalog: &[CatalogEntry],
    model_store_root: &Path,
    tag: &str,
) -> Option<CatalogEntry> {
    if let Some(entry) = find_by_tag(catalog, tag) {
        return Some(entry.clone());
    }
    list_store_runtime_entries(model_store_root)
        .into_iter()
        .find(|entry| entry.tag == tag)
}

// --------------------------------------------------- discovery pull artifact

/// CV-025 (security audit, 17 Oct 2026): a real cap on a discovery artifact's
/// DECLARED size, refused at parse time, before any socket opens. 1 TiB: far
/// above any local model a desktop can hold (the largest GGUFs are a few hundred
/// GB), far below the old `Number.MAX_SAFE_INTEGER` (~8 PiB) that let remote
/// metadata ask for any disk. The free-space preflight still runs on top.
// -------------------------------------------------------- identity and lock

struct ProcessIdentity {
    pid: u32,
    generation: u64,
    process_started_at_ms: u64,
    started_at_iso: String,
    executable: String,
    executable_identity: String,
}

impl ProcessIdentity {
    /// Captured ONCE per process: the adoption cross-check requires the lock
    /// and /api/health to agree, and a recomputed field would drift into noise.
    fn capture(started_at_ms: u64, generation: u64) -> Result<Self, String> {
        let executable_path =
            std::env::current_exe().map_err(|error| format!("current_exe_unreadable: {error}"))?;
        let executable = executable_path.to_string_lossy().to_string();
        let executable_identity = match fs::metadata(&executable_path) {
            Ok(metadata) => {
                let mtime_ms = metadata
                    .modified()
                    .ok()
                    .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                    .map(|value| value.as_millis().min(u128::from(u64::MAX)) as u64);
                match mtime_ms {
                    Some(mtime_ms) => format!("{}:{}", metadata.len(), mtime_ms),
                    None => "unavailable".to_string(),
                }
            }
            Err(_) => "unavailable".to_string(),
        };
        Ok(Self {
            pid: std::process::id(),
            generation,
            process_started_at_ms: started_at_ms,
            started_at_iso: iso8601_utc_ms(started_at_ms),
            executable,
            executable_identity,
        })
    }

    fn health_document(&self) -> Value {
        json!({
            "ok": true,
            "engineName": ENGINE_NAME,
            "pid": self.pid,
            "generation": self.generation,
            "processStartedAtMs": self.process_started_at_ms,
            "executable": self.executable,
            "executableIdentity": self.executable_identity,
        })
    }
}

/// What replaces engine.lock when this process ends on purpose — W3-F6.
///
/// A tombstone, never a lock: it carries the generation this process held, the
/// reason and the moment, and NOTHING that could be read as a grant. The
/// product's strict reader requires pid, port, token, startedAt, engineName,
/// script, processStartedAtMs, executable and executableIdentity, all of which
/// are absent here, so the file reads as "no lock" — the same answer deletion
/// gave — while `next_generation` can still advance past it.
fn write_engine_lock_release_marker(
    config: &Config,
    identity: &ProcessIdentity,
) -> Result<(), String> {
    let marker = json!({
        "reclaimed": true,
        "reason": "engine_control_shutdown",
        "reclaimedAt": iso8601_utc_ms(now_ms().unwrap_or_default()),
        "generation": identity.generation,
    });
    write_text_durable(
        &config.engine_root.join("engine.lock"),
        &format!("{marker:#}"),
    )
}

/// Staleness marker only: previous lock's generation + 1 when readable, 1
/// otherwise. This native control plane is the sole product lock writer.
fn next_generation(engine_root: &Path) -> u64 {
    let previous = fs::read_to_string(engine_root.join("engine.lock"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.get("generation")?.as_u64());
    previous.map(|value| value.saturating_add(1)).unwrap_or(1)
}

fn write_engine_lock(
    config: &Config,
    token: &str,
    identity: &ProcessIdentity,
) -> Result<(), String> {
    // Every field `readCodevalancheManagedLocalEngineLock` requires, with its type;
    // a lock missing one grants nothing on the TS side.
    let lock = json!({
        "pid": identity.pid,
        "port": config.port,
        "token": token,
        "startedAt": identity.started_at_iso,
        "engineName": ENGINE_NAME,
        "script": identity.executable,
        "generation": identity.generation,
        "processStartedAtMs": identity.process_started_at_ms,
        "executable": identity.executable,
        "executableIdentity": identity.executable_identity,
    });
    // The lock carries the engine's bearer token: owner-only on macOS/Linux
    // (security review 1.1.17). On Windows the engine folder sits in the
    // user's own profile, whose inherited ACL already admits only the user,
    // SYSTEM and administrators.
    write_private_text_durable(&config.engine_root.join("engine.lock"), &format!("{lock:#}"))
}

fn write_private_text_durable(path: &Path, content: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        // The canonical private door stages at 0600 and publishes at 0600, so
        // an older lock created with the default mode does not keep it.
        codevalanche_fs_journal::atomic::replace_private_file(path, content.as_bytes())
            .map_err(|error| format!("write_failed: {}: {error}", path.display()))
    }
    #[cfg(not(unix))]
    {
        write_text_durable(path, content)
    }
}

fn write_engine_json(config: &Config) -> Result<(), String> {
    let document = json!({
        "name": ENGINE_NAME,
        "version": env!("CARGO_PKG_VERSION"),
        "baseUrl": format!("http://127.0.0.1:{}", config.port),
        "modelStoreRoot": config.model_store_root.to_string_lossy(),
        "managedBy": "Codevalanche",
        "externalProgramsInstalled": [],
        "updatedAt": iso8601_utc_ms(now_ms()?),
    });
    write_text_durable(&config.engine_root.join("engine.json"), &format!("{document:#}\n"))
}

fn write_text_durable(path: &Path, content: &str) -> Result<(), String> {
    codevalanche_fs_journal::atomic::replace_file(path, content.as_bytes())
        .map_err(|error| format!("write_failed: {}: {error}", path.display()))
}

// -------------------------------------------------------------------- time

fn now_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis().min(u128::from(u64::MAX)) as u64)
        .map_err(|_| "clock_before_epoch".to_string())
}

/// Minimal ISO-8601 UTC with milliseconds ("2026-08-11T18:52:55.313Z"),
/// std-only. Days-from-epoch to civil date via the classic Howard Hinnant
/// algorithm, which is exact over the whole u64 range used here.
fn iso8601_utc_ms(epoch_ms: u64) -> String {
    let total_seconds = epoch_ms / 1000;
    let millis = epoch_ms % 1000;
    let days = (total_seconds / 86_400) as i64;
    let seconds_of_day = total_seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days_from_epoch: i64) -> (i64, u32, u32) {
    let z = days_from_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

// ------------------------------------------------------------------ entropy

/// Fill `buffer` from the OS CSPRNG — the same direct `BCryptGenRandom` FFI as
/// codevalanche-engine-host, for the same reason: the dependency list of a trust
/// component is trust surface, and bcrypt.dll is already in every Windows
/// process's trust base. Fail-closed: an entropy error refuses startup — a
/// control plane with a guessable token is worse than none.
#[cfg(windows)]
fn os_random_bytes(buffer: &mut [u8]) -> Result<(), String> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut core::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let length = u32::try_from(buffer.len())
        .map_err(|_| "auth_token_entropy_request_too_large".to_string())?;
    // SAFETY: pointer/length describe the caller's live mutable buffer; the
    // algorithm handle must be null with the system-preferred-RNG flag; the
    // call writes at most `length` bytes.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buffer.as_mut_ptr(),
            length,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(format!(
            "auth_token_entropy_unavailable: BCryptGenRandom NTSTATUS 0x{status:08x}"
        ))
    }
}

#[cfg(not(windows))]
fn os_random_bytes(buffer: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    let mut file = fs::File::open("/dev/urandom")
        .map_err(|error| format!("auth_token_entropy_unavailable: {error}"))?;
    file.read_exact(buffer)
        .map_err(|error| format!("auth_token_entropy_unavailable: {error}"))?;
    Ok(())
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    os_random_bytes(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

// -------------------------------------------------------------------- tests

#[cfg(test)]
#[path = "main_tests.rs"]
mod tests;

