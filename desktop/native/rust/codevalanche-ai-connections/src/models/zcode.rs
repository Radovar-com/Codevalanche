//! Existing official vendor JavaScript CLI metadata, owned by the native
//! supervisor. This launches the vendor, never the application's Node API.
use crate::accounts::{claude, profiles};
use crate::{storage, Context};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::mpsc,
    time::{Duration, Instant},
};
const ID: &str = "zai-plan";

pub mod shared;

pub use crate::accounts::zcode::installation;
pub fn observe(ctx: &Context) -> Value {
    observe_inner(ctx, Scope::Inventory, &mut Found::default())
}

// Only a successful current probe can expose the two configured choices.
// observe_inner verifies both native IDs in the session before returning ready.
pub(super) fn verified_builtin_rows() -> Vec<Value> {
    shared::MODELS.iter().map(|(native, window, _, _)| json!({
        "providerId":ID,
        "id":format!("{ID}:{}", native.to_ascii_lowercase()),
        "label":format!("{native} (Coding Plan)"),
        "requiresApiKey":false,
        "isLocalOfflineCapable":false,
        "isStaticPlaceholder":false,
        "declaredWindowTokens":window,
    })).collect()
}

/// The state, the models the session confirmed, and whether they are the whole
/// list (ZCode's own) or stand beside the two of [`verified_builtin_rows`].
pub(super) fn observe_catalog(ctx: &Context) -> (Value, Vec<shared::ConfirmedModel>, bool) {
    let mut found = Found::default();
    let runtime = observe_inner(ctx, Scope::Catalog, &mut found);
    (runtime, found.models, found.listed)
}

/// What one probe read. `names`: the models that make the plan usable.
#[derive(Default)]
struct Found {
    names: Vec<String>,
    models: Vec<shared::ConfirmedModel>,
    listed: bool,
}

/// The list inside the installed ZCode: `resources/config/provider/zcode-builtin.json`.
pub fn bundled_list(ctx: &Context, bundle: &Path) -> Option<PathBuf> {
    ctx.env("CODEVALANCHE_ZCODE_BUILTIN_PROVIDER_CONFIG_PATH")
        .map(crate::trim_ecma).filter(|s| !s.is_empty()).map(PathBuf::from)
        .or_else(|| bundle.parent()?.parent().map(|p| p.join("config").join("provider").join("zcode-builtin.json")))
}

/// The newest list this computer has. ZCode's app asks Z.ai for a newer one while
/// it is open and keeps it under `<its folder>/runtime/provider/<platform>/<version>/endpoint-*/`;
/// as in ZCode, the highest revision wins, and a copy in another format is left alone.
pub fn newest_list(ctx: &Context, bundle: &Path, config: &Path) -> Option<PathBuf> {
    const MOST: usize = 64;
    let bundled = bundled_list(ctx, bundle)?;
    let read = |path: &Path| -> Option<(u64, u64)> {
        let small = fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() <= 10_000_000);
        let list = (small && profiles::plain_path(path)).then(|| storage::read_json(path).ok().flatten()).flatten()?;
        let complete = list["config"]["providerConfigRules"].is_object() && list["config"]["modelConfigRules"].is_object();
        complete.then_some((list["schemaVersion"].as_u64()?, list["revision"].as_u64()?))
    };
    let Some((format, revision)) = read(&bundled) else { return Some(bundled) };
    let inside = |folders: Vec<PathBuf>| -> Vec<PathBuf> {
        folders.iter().filter_map(|folder| fs::read_dir(folder).ok())
            .flat_map(|entries| entries.flatten().take(MOST).map(|entry| entry.path())).collect()
    };
    let root = config.parent()?.join("runtime").join("provider");
    let newer = inside(inside(inside(vec![root]))).into_iter()
        .map(|folder| folder.join("zcode-builtin.json"))
        .filter_map(|path| read(&path).map(|(kind, number)| (kind, number, path)))
        .filter(|(kind, number, _)| *kind == format && *number > revision)
        .max_by_key(|(_, number, _)| *number);
    Some(newer.map_or(bundled, |(_, _, path)| path))
}

/// The models last confirmed from ZCode's own list, each time for exactly these files.
static LISTED: std::sync::Mutex<Vec<(Vec<String>, Vec<shared::ConfirmedModel>)>> = std::sync::Mutex::new(Vec::new());
const LISTED_MOST: usize = 8;

/// What the list was read from: any change of these asks ZCode again.
fn listed_from(ctx: &Context, runtime: &Runtime, bundle: &Path, config: &Path) -> Option<Vec<String>> {
    let list = newest_list(ctx, bundle, config)?;
    [runtime.executable.as_path(), bundle, config, &list].into_iter()
        .map(|file| Some(format!("{}={}", file.display(), claude::fingerprint(file)?))).collect()
}

/// Replays the local handshake against the exact installation chosen by admission. A model
/// just read from ZCode's own list, with every file unchanged, needs no second start of
/// ZCode: the run compares the list its own session gives before it sends anything.
pub fn confirmed_extra(
    ctx: &Context, runtime: &Runtime, bundle: &Path, config: &Path, model_id: &str,
) -> Option<shared::ConfirmedModel> {
    if model_id.is_empty() || model_id != model_id.to_ascii_lowercase()
        || !model_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
        || shared::MODELS.iter().any(|m| m.0.eq_ignore_ascii_case(model_id))
    {
        return None;
    }
    let chosen = installation(ctx);
    let same = chosen["ready"] == true && chosen["bundlePath"].as_str().map(Path::new) == Some(bundle)
        && chosen["providerConfigPath"].as_str().map(Path::new) == Some(config) && ctx.secret_authority_current();
    if same {
        if let Some(from) = listed_from(ctx, runtime, bundle, config) {
            let known = LISTED.lock().unwrap_or_else(|e| e.into_inner());
            let model = known.iter().find(|(files, _)| *files == from)
                .and_then(|(_, models)| models.iter().find(|m| m.model_id == model_id));
            if model.is_some() {
                return model.cloned();
            }
        }
    }
    let mut found = Found::default();
    let scope = Scope::Admission { runtime, bundle, config, model_id };
    observe_inner(ctx, scope, &mut found);
    found.models.into_iter().find(|m| m.model_id == model_id)
}

#[derive(Clone, Copy)]
enum Scope<'a> {
    Inventory,
    Catalog,
    Admission { runtime: &'a Runtime, bundle: &'a Path, config: &'a Path, model_id: &'a str },
}

fn observe_inner(ctx: &Context, scope: Scope<'_>, confirmed: &mut Found) -> Value {
    let installation = installation(ctx);
    if installation["ready"] != true {
        return refusal(
            installation["reason"]
                .as_str()
                .unwrap_or("installation_unavailable"),
        );
    }
    let Some(bundle) = installation["bundlePath"].as_str().map(PathBuf::from) else {
        return refusal("bundle_missing");
    };
    let Some(config) = installation["providerConfigPath"]
        .as_str()
        .map(PathBuf::from)
    else {
        return refusal("provider_config_missing");
    };
    if let Scope::Admission { bundle: expected_bundle, config: expected_config, .. } = scope {
        if expected_bundle != bundle.as_path() || expected_config != config.as_path() {
            return refusal("protocol_probe_failed");
        }
    }
    let Some(initial_seal) = claude::fingerprint(&config) else {
        return refusal("provider_config_unreadable");
    };
    let document = match storage::read_json(&config) {
        Ok(Some(value)) => value,
        Ok(None) => return refusal("provider_config_missing"),
        Err(_) => return refusal("provider_config_unreadable"),
    };
    let Some(key) = crate::accounts::zcode::coding_plan_key(&document) else {
        return refusal("provider_config_invalid");
    };
    let runtimes = runtimes(ctx, &bundle);
    if runtimes.is_empty() {
        return refusal("protocol_probe_failed");
    }
    // As in run admission, only try another runtime if the version was unreadable.
    let mut answer = Err(String::from("protocol_probe_failed"));
    let mut from = None;
    for runtime in &runtimes {
        if !ctx.secret_authority_current() || claude::fingerprint(&config).as_ref() != Some(&initial_seal) {
            return refusal("protocol_probe_failed");
        }
        from = listed_from(ctx, runtime, &bundle, &config);
        answer = probe(ctx, runtime, &bundle, &config, &key, scope, &initial_seal);
        if !matches!(&answer, Err(reason) if reason == "version_unreadable") {
            break;
        }
    }
    match answer {
        Ok(found) if (found.listed && !found.names.is_empty())
            || shared::MODELS.iter().all(|m| found.names.iter().any(|id| id == m.0)) => {
            if !ctx.secret_authority_current() || claude::fingerprint(&config).as_ref() != Some(&initial_seal) {
                return refusal("protocol_probe_failed");
            }
            let names = match found.listed {
                true => found.names.join(", "),
                false => shared::MODELS.iter().map(|m| m.0).collect::<Vec<_>>().join(", "),
            };
            if let (true, false, Some(from)) = (found.listed, found.models.is_empty(), from) {
                let mut known = LISTED.lock().unwrap_or_else(|e| e.into_inner());
                // The whole list replaces what was known; one model admitted alone joins it.
                let before = known.iter().position(|(files, _)| *files == from).map(|at| known.remove(at).1);
                let mut models = before.filter(|_| matches!(scope, Scope::Admission { .. })).unwrap_or_default();
                models.retain(|m| !found.models.iter().any(|new| new.model_id == m.model_id));
                models.extend(found.models.iter().cloned());
                known.push((from, models));
                if known.len() > LISTED_MOST {
                    known.remove(0);
                }
            }
            *confirmed = found;
            let message = format!("ZCode Coding Plan subscription is connected ({names}).");
            json!({"providerId":ID,"status":"ready","message":message,"authMode":"unknown","capabilities":{"textChat":true,"externalAgent":true},"connection":{"kind":"runnable","providerId":ID,"authMode":"unknown","capabilities":{"textChat":true,"externalAgent":true},"detail":message}})
        }
        Ok(_) => refusal("model_catalog_mismatch"),
        Err(_) => refusal("protocol_probe_failed"),
    }
}
/// What runs ZCode's `zcode.cjs`: never a Node the desktop ships or
/// downloads. ZCode's own Electron executable beside its resources (as Node,
/// `ELECTRON_RUN_AS_NODE=1`), else the person's own `node` on `PATH`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Runtime {
    pub executable: PathBuf,
    pub electron: bool,
}
pub fn runtimes(ctx: &Context, bundle: &Path) -> Vec<Runtime> {
    let usable = |p: &Path| p.is_absolute() && profiles::plain_path(p) && p.is_file();
    let mut found = Vec::new();
    // <app>/resources/glm/zcode.cjs (Windows, Linux) or
    // ZCode.app/Contents/Resources/glm/zcode.cjs (macOS).
    if let Some(resources) = bundle.parent().and_then(Path::parent) {
        if let Some(app) = resources.parent() {
            let candidates: Vec<PathBuf> = if cfg!(windows) {
                vec![app.join("ZCode.exe")]
            } else if cfg!(target_os = "macos") {
                vec![app.join("MacOS").join("ZCode")]
            } else {
                vec![app.join("zcode"), app.join("ZCode")]
            };
            if let Some(executable) = candidates.into_iter().find(|p| usable(p)) {
                found.push(Runtime { executable, electron: true });
            }
        }
    }
    let name = codevalanche_platform::executable!("node");
    if let Some(executable) = ctx
        .env("PATH")
        .or_else(|| ctx.env("Path"))
        .into_iter()
        .flat_map(|path| std::env::split_paths(std::ffi::OsStr::new(path)).collect::<Vec<_>>())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| usable(p))
    {
        found.push(Runtime { executable, electron: false });
    }
    found
}
fn refusal(reason: &str) -> Value {
    let message=match reason{"bundle_missing"=>"Install ZCode to use the Z.ai Coding Plan subscription.","provider_config_missing"=>"Sign in to Z.ai Coding Plan in ZCode before using this provider.","provider_config_unreadable"=>"Codevalanche could not read the ZCode Coding Plan configuration just now. It will check again shortly.","provider_config_invalid"=>"ZCode is installed but its configuration carries no usable Z.ai Coding Plan credential. Connect the Coding Plan inside ZCode, then refresh status.","model_catalog_mismatch"=>"This Z.ai Coding Plan subscription does not entitle the models Codevalanche requested. Upgrade or adjust the plan with Z.ai, then refresh status.",_=>"ZCode did not answer when Codevalanche asked which models the Coding Plan covers. Check that ZCode runs on this machine, then refresh status."};
    let connection = match reason {
        "bundle_missing" => json!({"kind":"not-installed","providerId":ID,"installHint":message}),
        "provider_config_missing" => {
            json!({"kind":"needs-auth","providerId":ID,"authMode":null,"remediation":message})
        }
        "provider_config_unreadable" => {
            json!({"kind":"checking","providerId":ID,"reason":"probe-in-flight"})
        }
        "model_catalog_mismatch" => {
            json!({"kind":"needs-scope","providerId":ID,"authMode":null,"missingScopes":[],"remediation":message,"plan":{"state":"absent","reason":"The provider published no plan for this account."}})
        }
        _ => {
            json!({"kind":"unavailable","providerId":ID,"error":{"code":reason,"message":message}})
        }
    };
    json!({"providerId":ID,"status":if connection["kind"]=="checking"||connection["kind"]=="unavailable"{"unavailable"}else{"not_signed_in"},"message":message,"authMode":null,"capabilities":{"textChat":false,"externalAgent":false},"connection":connection})
}
struct Workspace(PathBuf);
impl Drop for Workspace {
    fn drop(&mut self) {
        if profiles::directory(&self.0) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}
enum Event {
    Data(bool, Vec<u8>),
    Closed,
    Error,
}
fn unique_rows(rows: &[Value]) -> std::collections::BTreeMap<String, Option<&Value>> {
    let mut unique = std::collections::BTreeMap::new();
    for row in rows {
        if row["ref"]["providerId"] != shared::NATIVE_PROVIDER_ID {
            continue;
        }
        if let Some(id) = row["ref"]["modelId"].as_str() {
            unique.entry(id.to_ascii_lowercase()).and_modify(|slot| *slot = None).or_insert(Some(row));
        }
    }
    unique
}

fn session_id(snapshot: &Value, model: &str, level: &str) -> Option<String> {
    let session = &snapshot["session"];
    let thought = &snapshot["settings"]["thoughtLevel"];
    let current = if thought["current"].is_null() { &thought["defaultLevel"] } else { &thought["current"] };
    if current != level || session["model"]["providerId"] != shared::NATIVE_PROVIDER_ID
        || session["model"]["modelId"] != model
    {
        return None;
    }
    let id = session["sessionId"].as_str()?;
    let suffix = id.strip_prefix("sess_")?;
    ((8..=100).contains(&suffix.len()) && suffix.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
        .then(|| id.to_owned())
}

/// The one row this answer gives the model, with the same limits and levels.
fn offers(snapshot: &Value, model: &shared::ConfirmedModel) -> bool {
    let Some(rows) = snapshot["settings"]["model"]["available"].as_array() else { return false };
    unique_rows(rows).remove(&model.model_id).flatten().and_then(shared::confirmed_from_row).as_ref() == Some(model)
}

/// A create response may just echo its request. Read back only by session id,
/// without resending the candidate or its limits. Never send a user turn.
fn check_candidate(
    model: &shared::ConfirmedModel, efforts: &[String], listed: bool, workspace: &Value, initial: &str,
    ask: &mut impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<bool, String> {
    for effort in efforts {
        let Some(level) = model.reasoning_level(effort) else { return Ok(false) };
        let created = ask("session/create", json!({
            "workspace":workspace, "thoughtLevel":level, "persistence":"immediate",
            "model":{"providerId":shared::NATIVE_PROVIDER_ID,"modelId":model.native_id,"options":{"reasoningLevel":level}}
        }))?;
        let Some(id) = session_id(&created, &model.native_id, level) else { return Ok(false) };
        if id == initial {
            return Ok(false);
        }
        let read = ask("session/read", json!({"sessionId":id}))?;
        if session_id(&read, &model.native_id, level).as_deref() != Some(id.as_str())
            // ZCode 0.18 says the level only under `settings.thoughtLevel`, read above.
            || read["session"]["model"]["options"].get("reasoningLevel").is_some_and(|said| said != level)
        {
            return Ok(false);
        }
        // ZCode 0.18 gives its list when a session opens. What it reads back afterwards is a
        // summary for its screen: the one model, with a stand-in window of 200,000.
        if !offers(if listed { &created } else { &read }, model) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn probe(
    ctx: &Context,
    runtime: &Runtime,
    bundle: &Path,
    config: &Path,
    key: &str,
    scope: Scope<'_>,
    initial_seal: &str,
) -> Result<Found, String> {
    use codevalanche_platform::bounded_exchange::OwnedProcess;
    let node = runtime.executable.as_path();
    let seal = claude::fingerprint(config).ok_or("provider_config_unreadable")?;
    if seal != initial_seal {
        return Err("provider_config_changed".into());
    }
    let node_seal = claude::fingerprint(node).ok_or("vendor_runtime_unavailable")?;
    let bundle_seal = claude::fingerprint(bundle).ok_or("vendor_runtime_unavailable")?;
    let root = ctx
        .user_data
        .join(".native-zcode-metadata")
        .join(uuid::Uuid::new_v4().to_string());
    if !profiles::plain_path(&root) {
        return Err("request_isolation_failed".into());
    }
    crate::configured::fsx::ensure_private_directory(&root).map_err(|_| "request_isolation_failed")?;
    let workspace = Workspace(root);
    let identity = format!("codevalanche-zcode-{}", uuid::Uuid::new_v4());
    let project = workspace.0.join("project");
    let home = workspace.0.join("home");
    for dir in [&project, &home] {
        crate::configured::fsx::ensure_private_directory(dir).map_err(|_| "request_isolation_failed")?;
    }
    let mut builtin = bundled_list(ctx, bundle).ok_or("vendor_runtime_unavailable")?;
    if !builtin.is_file() || !ctx.secret_authority_current() {
        return Err("vendor_runtime_unavailable".into());
    }
    let mut builtin_seal = claude::fingerprint(&builtin).ok_or("vendor_runtime_unavailable")?;
    let personal = shared::personal_provider_config_path(&home);
    let model = shared::MODELS[0].0;
    let project_ref = json!({"workspacePath":project,"workspaceIdentity":identity,"workspaceKey":identity});
    let command_for = |action: &str| {
        let mut command = Command::new(node);
        command.arg(bundle).arg(action).current_dir(&project).env_clear();
        command
    };
    let mut command = command_for("app-server");
    for key in [
        "PATH",
        "SystemRoot",
        "SYSTEMROOT",
        "WINDIR",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = ctx.env(key) {
            command.env(key, value);
        }
    }
    if runtime.electron {
        command.env("ELECTRON_RUN_AS_NODE", "1");
    }
    #[cfg(test)]
    for (key, value) in &ctx.env {
        if key.starts_with("FN2_") {
            command.env(key, value);
        }
    }
    if claude::fingerprint(node).as_deref() != Some(&node_seal)
        || claude::fingerprint(bundle).as_deref() != Some(&bundle_seal)
        || !ctx.secret_authority_current()
    {
        return Err("vendor_runtime_changed".into());
    }
    // The metadata session never sends a user turn. Its home and database
    // are separate from both the installation and the person's conversations.
    command.env("HOME", &home).env("USERPROFILE", &home)
        .env("APPDATA", &home).env("LOCALAPPDATA", &home)
        .env("ZCODE_STORAGE_DIR", &home)
        .env("ZCODE_SESSION_DB_PATH", home.join("db.sqlite"))
        .env("ZCODE_DATA_BASE_DIR", &home)
        .env("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", &builtin)
        .env("ZCODE_PERSONAL_PROVIDER_CONFIG_FILE", &personal);
    let mut version = command_for("version");
    version.envs(command.get_envs().filter_map(|(name, value)| Some((name, value?))));
    let output = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut version, b"", Duration::from_secs(10), 1 << 20, &std::sync::atomic::AtomicBool::new(false),
    ).map_err(|_| "version_unreadable")?;
    let version: String = String::from_utf8_lossy(&output.stdout).chars().take(256).collect();
    let line = version.trim().lines().next().unwrap_or_default().trim();
    if !output.success || shared::parse_version(line).is_none() {
        return Err("version_unreadable".into());
    }
    if !shared::version_supported(line) {
        return Err("protocol_probe_failed".into());
    }
    let listed = shared::lists_models(line);
    if listed {
        builtin = newest_list(ctx, bundle, config).ok_or("vendor_runtime_unavailable")?;
        builtin_seal = claude::fingerprint(&builtin).ok_or("vendor_runtime_unavailable")?;
        command.env("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", &builtin);
    }
    if matches!(scope, Scope::Admission { runtime: expected, .. } if expected != runtime) {
        return Err("vendor_runtime_changed".into());
    }
    if !ctx.secret_authority_current() || claude::fingerprint(config).as_deref() != Some(&seal)
        || claude::fingerprint(node).as_deref() != Some(&node_seal)
        || claude::fingerprint(bundle).as_deref() != Some(&bundle_seal)
        || claude::fingerprint(&builtin).as_deref() != Some(&builtin_seal)
    {
        return Err("vendor_runtime_changed".into());
    }
    crate::configured::fsx::ensure_private_directory(personal.parent().ok_or("request_isolation_failed")?)
        .map_err(|_| "request_isolation_failed")?;
    let provider = if listed { shared::listed_provider_config(key) } else { shared::personal_provider_config(key) };
    let mut data = provider.to_string().into_bytes();
    drop(provider);
    let written = crate::configured::fsx::write_exclusive(&personal, &data);
    data.fill(0);
    written.map_err(|_| "request_isolation_failed")?;
    let mut process =
        OwnedProcess::spawn(&mut command).map_err(|_| "vendor_metadata_spawn_failed")?;
    let mut stdin = process.take_stdin().ok_or("vendor_metadata_pipe_failed")?;
    let stdout = process.take_stdout().ok_or("vendor_metadata_pipe_failed")?;
    let stderr = process.take_stderr().ok_or("vendor_metadata_pipe_failed")?;
    let (tx, rx) = mpsc::sync_channel(8);
    let (requests, outgoing) = mpsc::sync_channel::<Vec<u8>>(8);
    let writer = std::thread::spawn(move || {
        while let Ok(mut bytes) = outgoing.recv() {
            let written = stdin.write_all(&bytes).and_then(|_| stdin.flush());
            bytes.fill(0);
            if written.is_err() {
                break;
            }
        }
    });
    fn reader<R: Read + Send + 'static>(
        mut stream: R,
        stderr: bool,
        tx: mpsc::SyncSender<Event>,
    ) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            let mut buffer = [0; 4096];
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) => {
                        let _ = tx.send(Event::Closed);
                        break;
                    }
                    Ok(n) => {
                        if tx.send(Event::Data(stderr, buffer[..n].to_vec())).is_err() {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = tx.send(Event::Error);
                        break;
                    }
                }
            }
        })
    }
    let out = reader(stdout, false, tx.clone());
    let err = reader(stderr, true, tx);
    let started = Instant::now();
    let mut buffer = Vec::new();
    let current = || ctx.secret_authority_current()
        && claude::fingerprint(config).as_deref() == Some(&seal)
        && claude::fingerprint(node).as_deref() == Some(&node_seal)
        && claude::fingerprint(bundle).as_deref() == Some(&bundle_seal)
        && claude::fingerprint(&builtin).as_deref() == Some(&builtin_seal);
    let mut counter = 0u64;
    let mut ask = |method: &str, params: Value| -> Result<Value, String> {
        if !current() || started.elapsed() > Duration::from_secs(30) {
            return Err("vendor_runtime_changed".into());
        }
        counter += 1;
        let id = counter.to_string();
        let mut bytes = serde_json::to_vec(&json!({"id":id,"method":method,"params":params}))
            .map_err(|_| "vendor_registry_invalid")?;
        bytes.push(b'\n');
        requests.try_send(bytes).map_err(|_| "vendor_metadata_pipe_failed")?;
        loop {
            if started.elapsed() > Duration::from_secs(30) {
                return Err("vendor_metadata_timeout".into());
            }
            if !ctx.secret_authority_current() || claude::fingerprint(config).as_deref() != Some(&seal)
            {
                return Err("provider_config_changed".into());
            }
            while let Some(at) = buffer.iter().position(|b| *b == b'\n') {
                let line = buffer.drain(..=at).collect::<Vec<_>>();
                let value: Value =
                    crate::json_compat::from_slice(&line).map_err(|_| "vendor_metadata_invalid")?;
                if value.get("method").is_some() {
                    // ZCode 0.18 opens no session until its own questions (the app's preferences,
                    // sign-in for its extras) are answered: none is served here, and it goes on without.
                    if let Some(question) = value.get("id").filter(|id| !id.is_null()) {
                        let mut bytes = serde_json::to_vec(&json!({"id":question,"error":{"code":-32601,"message":"Not available"}}))
                            .map_err(|_| "vendor_registry_invalid")?;
                        bytes.push(b'\n');
                        requests.try_send(bytes).map_err(|_| "vendor_metadata_pipe_failed")?;
                    }
                    continue;
                }
                if value["id"] != id.as_str() {
                    continue;
                }
                if value.get("error").is_some() {
                    return Err("protocol_probe_failed".into());
                }
                return value.get("result").cloned().ok_or_else(|| "vendor_metadata_invalid".into());
            }
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(Event::Data(false, bytes)) => {
                    if buffer.len() + bytes.len() > 8 * 1024 * 1024 {
                        return Err("vendor_metadata_output_too_large".into());
                    }
                    buffer.extend(bytes);
                }
                Ok(Event::Data(true, _)) => {}
                Ok(Event::Closed) => {
                    if process.try_wait().ok().flatten().is_some() {
                        return Err("vendor_metadata_closed".into());
                    }
                }
                Ok(Event::Error) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("vendor_metadata_closed".into())
                }
                Err(_) => {}
            }
        }
    };
    let result = (|| -> Result<Found, String> {
        if listed {
            // Nothing is named first: ZCode opens the session on its own default.
            let snapshot = ask("session/create", json!({"workspace":project_ref,"persistence":"immediate"}))?;
            let initial = snapshot["session"]["sessionId"].as_str().ok_or("vendor_metadata_invalid")?.to_owned();
            let rows = snapshot["settings"]["model"]["available"].as_array().ok_or("vendor_metadata_invalid")?;
            // In ZCode's order, one row for each model.
            let unique = unique_rows(rows);
            let offered: Vec<_> = rows.iter()
                .filter(|row| unique.values().flatten().any(|kept| std::ptr::eq(*kept, *row)))
                .filter_map(shared::confirmed_from_row).collect();
            let mut found = Found { names: offered.iter().map(|m| m.native_id.clone()).collect(), models: Vec::new(), listed };
            for candidate in offered {
                if matches!(scope, Scope::Inventory)
                    || matches!(scope, Scope::Admission { model_id, .. } if model_id != candidate.model_id)
                {
                    continue;
                }
                // One level each: the run checks its own model and level again before the words go out.
                let level = candidate.default_reasoning_effort.clone().or_else(|| candidate.reasoning_efforts.last().cloned());
                match check_candidate(&candidate, level.as_slice(), listed, &project_ref, &initial, &mut ask) {
                    Ok(true) => found.models.push(candidate),
                    Ok(false) => {}
                    Err(reason) if reason == "protocol_probe_failed" => {}
                    Err(reason) => return Err(reason),
                }
            }
            return if current() { Ok(found) } else { Err("vendor_runtime_changed".into()) };
        }
        let snapshot = ask("session/create", json!({
            "workspace":project_ref,
            "model":{"providerId":shared::NATIVE_PROVIDER_ID,"modelId":model,"options":{"reasoningLevel":"high"}},
            "thoughtLevel":"high","persistence":"immediate"
        }))?;
        let initial = session_id(&snapshot, model, "high").ok_or("vendor_metadata_invalid")?;
        let rows = snapshot["settings"]["model"]["available"].as_array().ok_or("vendor_metadata_invalid")?;
        let mut ids = Vec::new();
        for row in rows {
            if row["ref"]["providerId"] != shared::NATIVE_PROVIDER_ID {
                continue;
            }
            let id = row["ref"]["modelId"].as_str().ok_or("vendor_metadata_invalid")?;
            if shared::context_window(id).is_none() {
                continue;
            }
            if !row["contextWindow"].as_u64().is_some_and(|window| (1..=9_007_199_254_740_991).contains(&window))
                || ids.iter().any(|seen: &String| seen == id)
                || row.get("reasoning").is_some_and(|r| !r["levels"].as_array().is_some_and(|levels|
                    levels.iter().all(|level| level["value"].is_string()) && levels.iter().any(|level| level["value"] == "high")))
            {
                return Err("vendor_metadata_invalid".into());
            }
            ids.push(id.to_owned());
        }
        let mut extra = Vec::new();
        if !matches!(scope, Scope::Inventory) && shared::MODELS.iter().all(|m| ids.iter().any(|id| id == m.0)) {
            for row in unique_rows(rows).into_values().flatten() {
                let Some(candidate) = shared::confirmed_from_row(row) else { continue };
                if matches!(scope, Scope::Admission { model_id, .. } if model_id != candidate.model_id) {
                    continue;
                }
                match check_candidate(&candidate, &candidate.reasoning_efforts, listed, &project_ref, &initial, &mut ask) {
                    Ok(true) => extra.push(candidate),
                    Ok(false) => {}
                    Err(reason) if reason == "protocol_probe_failed" => {}
                    Err(_) => break,
                }
            }
        }
        if !current() {
            return Err("vendor_runtime_changed".into());
        }
        Ok(Found { names: ids, models: extra, listed })
    })();
    process.terminate();
    drop(requests);
    drop(rx);
    let _ = writer.join();
    let _ = out.join();
    let _ = err.join();
    buffer.fill(0);
    fs::remove_file(&personal).map_err(|_| "request_isolation_failed")?;
    result
}

#[cfg(test)]
mod runtime_tests {
    use super::*;
    use std::{collections::BTreeMap, sync::Arc};
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
    struct NoCustody;
    impl crate::SecretCustody for NoCustody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err(String::new())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err(String::new())
        }
    }
    fn context(root: &Path, env: BTreeMap<String, String>) -> Context {
        let transport = crate::transport::NativeTransport::from_environment(&env).unwrap();
        Context::new(root.join("profile"), env, 0, Arc::new(transport), Arc::new(NoCustody)).unwrap()
    }

    #[test]
    fn zcode_runs_on_its_own_runtime_or_the_persons_node_never_a_shipped_one() {
        let temp = tempfile::tempdir().unwrap();
        let root = app_folder(temp.path());
        let app = if cfg!(target_os = "macos") { root.join("ZCode.app/Contents") } else { root.join("ZCode") };
        let resources = app.join(if cfg!(target_os = "macos") { "Resources" } else { "resources" });
        std::fs::create_dir_all(resources.join("glm")).unwrap();
        let bundle = resources.join("glm/zcode.cjs");
        std::fs::write(&bundle, b"// zcode").unwrap();
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let node = bin.join(if cfg!(windows) { "node.exe" } else { "node" });
        std::fs::write(&node, b"node").unwrap();
        let bundled = root.join("bundled-node");
        std::fs::write(&bundled, b"node").unwrap();
        let env = BTreeMap::from([
            ("PATH".to_owned(), bin.to_string_lossy().into_owned()),
            ("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE".to_owned(), bundled.to_string_lossy().into_owned()),
        ]);
        // No ZCode executable: only the person's node; the desktop's is never named.
        assert_eq!(runtimes(&context(&root, env.clone()), &bundle), vec![Runtime { executable: node.clone(), electron: false }]);
        let electron = if cfg!(windows) {
            app.join("ZCode.exe")
        } else if cfg!(target_os = "macos") {
            std::fs::create_dir_all(app.join("MacOS")).unwrap();
            app.join("MacOS/ZCode")
        } else {
            app.join("zcode")
        };
        std::fs::write(&electron, b"electron").unwrap();
        assert_eq!(
            runtimes(&context(&root, env), &bundle),
            vec![Runtime { executable: electron.clone(), electron: true }, Runtime { executable: node, electron: false }]
        );
        // Neither: nothing to run (the observation refuses `protocol_probe_failed`).
        std::fs::remove_file(&electron).unwrap();
        let none = BTreeMap::from([("PATH".to_owned(), root.join("empty").to_string_lossy().into_owned())]);
        assert!(runtimes(&context(&root, none), &bundle).is_empty());
    }

    fn plan_observation(scenario: &str) -> Value {
        let temp = tempfile::tempdir().unwrap();
        let root = app_folder(temp.path());
        let bundle = root.join("fixture/resources/glm/zcode.cjs");
        let config = root.join("fixture-provider.json");
        let home = root.join("isolated");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(root.join("profile")).unwrap();
        fs::create_dir_all(bundle.parent().unwrap()).unwrap();
        let builtin = root.join("fixture/resources/config/provider/zcode-builtin.json");
        fs::create_dir_all(builtin.parent().unwrap()).unwrap();
        fs::write(builtin, "{}").unwrap();
        fs::write(&config, json!({"provider":{"builtin:zai-coding-plan":{
            "enabled":true, "kind":"anthropic", "source":"custom", "options":{
                "baseURL":"https://api.z.ai/api/anthropic", "apiKeyRequired":true,
                "apiKey":"synthetic-placeholder"
            }
        }}}).to_string()).unwrap();
        fs::write(&bundle, r#"
const mode = process.env.FN2_CATALOG
const mark = step => require('node:fs').appendFileSync(process.env.FN2_TRACE, step + '\n')
mark(process.argv[2] === 'version' ? 'version' : 'server')
if (process.argv[2] === 'version' && mode === 'future') { console.log('0.17.0'); process.exit(0) }
if (process.argv[2] === 'version') { console.log(mode === 'old' ? '0.15.2' : '0.16.9'); process.exit(0) }
const providerId = 'codevalanche-zai-coding-plan'
const names = ['GLM-5.2', 'GLM-5-Turbo']
if (mode === 'extra') names.unshift('fixture-unlisted')
if (mode === 'incomplete') names.pop()
const available = names.map(modelId => ({
  ref: { providerId, modelId }, reasoning: { levels: [{ value: 'high' }] },
  contextWindow: modelId === 'GLM-5.2' ? 1000000 : 200000, maxOutputTokens: 64000
}))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line)
  mark(method === 'session/create' ? 'session' : 'registry')
  let reply = {id, error:{code:-32601, message:'Method not found'}}
  if (method === 'workspace/updateProviderRegistry' && ['exact','extra','old','future'].includes(mode)) {
    reply = {id, result:{workspaceState:{modelCatalog:{available}}}}
  }
  if (method === 'session/create' && mode !== 'missing' && typeof id === 'string' && !line.includes('synthetic-placeholder')) {
    const config = JSON.parse(require('node:fs').readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'utf8'))
    if (config.config.providerOrder[0] !== providerId || process.cwd() === process.env.HOME) process.exit(1)
    if (mode === 'empty-window') available[1].contextWindow = 0
    if (mode === 'wrong-level') available[1].reasoning.levels = [{ value: 'low' }]
    if (mode === 'no-matching-provider') available.forEach(item => { item.ref.providerId = 'other' })
    if (mode === 'wrong-model') params.model.modelId = 'unlisted'
    if (mode === 'badlevel') params.thoughtLevel = 'disabled'
    if (mode === 'duplicate') available.push(available[0])
    if (mode === 'foreign') available[0].ref.providerId = 'another'
    reply = {id, result:{session:{sessionId:'sess_fixture123',model:params.model,mode:params.mode},
      settings:{model:{available},thoughtLevel:{current:params.thoughtLevel}},messages:[]}}
  }
  mark(reply.error ? 'refused' : 'answered')
  console.log(JSON.stringify(reply))
})
"#).unwrap();
        let env = BTreeMap::from([
            ("PATH".into(), std::env::var("PATH").unwrap()),
            ("FN2_CATALOG".into(), scenario.into()),
            ("FN2_TRACE".into(), root.join("fixture-steps").display().to_string()),
            #[cfg(windows)]
            ("SystemRoot".into(), std::env::var("SystemRoot").unwrap()),
            ("HOME".into(), home.display().to_string()),
            ("USERPROFILE".into(), home.display().to_string()),
            ("CODEVALANCHE_ZCODE_CLI_PATH".into(), bundle.display().to_string()),
            ("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH".into(), config.display().to_string()),
        ]);
        let ctx = context(&root, env);
        let found = runtimes(&ctx, &bundle);
        assert!(!found.is_empty(), "fixture requires Node on PATH");
        assert!(!found[0].electron);
        if let Some(expected) = std::env::var_os("FN2_FIXTURE_NODE") {
            assert_eq!(app_folder(&found[0].executable), app_folder(expected));
        }
        let result = observe(&ctx);
        if matches!(scenario, "exact" | "extra" | "session") {
            let steps = fs::read_to_string(root.join("fixture-steps")).unwrap_or_default();
            assert!(steps.ends_with("answered\n") || (scenario == "session" && steps == "server\nregistry\nrefused\n"),
                "{scenario} stages {steps:?}");
        }
        let isolated = ctx.user_data.join(".native-zcode-metadata");
        assert!(isolated.read_dir().unwrap().next().is_none());
        result
    }

    #[test]
    fn supported_registry_models_survive_additional_entries() {
        assert_eq!(plan_observation("exact")["connection"]["kind"], "runnable");
        let result = plan_observation("extra");
        assert_eq!(result["connection"]["kind"], "runnable");
        assert!(!result["message"].as_str().unwrap().contains("fixture-unlisted"));
    }

    #[test]
    fn missing_registry_method_is_not_subscription_evidence() {
        let result = plan_observation("missing");
        assert_eq!(result["connection"]["kind"], "unavailable");
        assert_eq!(result["capabilities"]["externalAgent"], false);
    }

    #[test]
    fn only_a_complete_supported_provider_catalog_can_run() {
        for scenario in ["old", "foreign", "incomplete", "badlevel", "duplicate"] {
            assert_ne!(plan_observation(scenario)["connection"]["kind"], "runnable", "{scenario}");
        }
    }

    #[test]
    fn catalog_does_not_expand_version_or_model_admission() {
        for scenario in ["future", "empty-window", "wrong-level", "no-matching-provider", "wrong-model"] {
            let result = plan_observation(scenario);
            assert_ne!(result["connection"]["kind"], "runnable", "{scenario}");
            assert_eq!(result["capabilities"]["externalAgent"], false, "{scenario}");
        }
    }

    #[test]
    fn a_supported_session_catalog_is_visible_without_the_registry_method() {
        let result = plan_observation("session");
        assert_eq!(result["connection"]["kind"], "runnable");
        let message = result["message"].as_str().unwrap();
        assert!(message.contains("GLM-5.2") && message.contains("GLM-5-Turbo"));
        assert!(!message.contains("0.15.2") && !message.contains("synthetic-placeholder"));
        assert_eq!(result["capabilities"]["externalAgent"], true);
    }
}
