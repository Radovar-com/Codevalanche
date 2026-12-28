//! The run side of the plugin registry (`codevalanche/plugins`): what a native
//! Claude Code or Codex run is launched with from the plan FN-2 projects
//! (`codevalanche_ai_connections::services::Services::launch_plan`), byte for
//! byte as the incumbent's `prepareCodevalancheDesktopPluginLaunchArgs`
//! (`lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts`).
//!
//! - Claude Code: `--plugin-dir`, `--settings` for its own plugins switched
//!   off here, `--strict-mcp-config` and `--mcp-config <file>`, the file being
//!   the per-run `mcp.json` in the profile's private directory
//!   (`codevalanche-plugins-<pid>-<uuid>/`, with its `owner.json` commit marker
//!   written first), removed when the run ends. A directory a dead process
//!   left behind is collected once per private root (`cleanupCodevalancheDesktopOrphanPluginRunFiles`).
//! - Codex: the definitions travel as thread config, the app-server only
//!   takes `-c plugins.<key>.enabled=false`; a server carrying a secret is
//!   routed through a private broker config (N1, `codevalancheHarnessMcpPrivateLaunch.ts`),
//!   so the value reaches only that server, never argv or the harness
//!   environment. The broker is the shipped Rust bridge (`--codevalanche-mcp-private-broker`),
//!   not Node.
//! - The startup problems the CLI reports for the servers this launch passed,
//!   said once on the run's timeline in the incumbent's words.
//!
//! Replayed against `tests/fixtures/fn3-agent-runtime/plugin-launch-node.json`.
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashSet},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

/// What a plugin launch leaves on disk for one run: removed when this drops
/// (the run ended, whatever the outcome), so a secret never outlives its run.
pub struct PluginRun {
    /// The MCP server names this launch handed the harness.
    pub server_names: Vec<String>,
    /// What a retained Claude session compares (`claude_reuse_summary`).
    pub reuse: Value,
    pub(crate) claude_http: Option<ClaudeHttpReuse>,
    codex_projection: Option<CodexProjection>,
    cleanup: Option<Box<dyn FnOnce() + Send>>,
    /// A code the person is told once the harness has started, when this
    /// launch had to leave something out ([`CONNECTORS_UNAVAILABLE`]).
    /// The words live in the interface's 17 languages, never here.
    pub notice: Option<&'static str>,
}
/// The launch could not write its private settings (the owner-only folder or
/// its `mcp.json`), so the harness starts without the person's servers or
/// their sign-ins. The run goes on; the conversation says so once.
pub const CONNECTORS_UNAVAILABLE: &str = "connectors_unavailable";
/// Private equality only. Never format or serialize a credential-derived identity.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct CodexPluginReuse([u8; 32]);
/// Memory-only equality for the HTTP configuration passed to Claude.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ClaudeHttpReuse([u8; 32]);
struct CodexProjection {
    identity: CodexPluginReuse,
    fields: Vec<(String, Option<Value>)>,
}
impl PluginRun {
    pub fn new(server_names: Vec<String>, cleanup: Option<Box<dyn FnOnce() + Send>>) -> Self {
        Self { server_names, reuse: Value::Null, claude_http: None, codex_projection: None, cleanup, notice: None }
    }
    pub fn with_notice(mut self, notice: Option<&'static str>) -> Self {
        if notice.is_some() {
            self.notice = notice;
        }
        self
    }
    pub fn with_reuse(mut self, reuse: Value) -> Self {
        self.reuse = reuse;
        self
    }
    /// Normalize only the exact private broker projection captured by this
    /// producer. Validate every field and required absence before changing any.
    pub(crate) fn codex_reuse_key(&self, config: &mut Map<String, Value>) -> Option<CodexPluginReuse> {
        let projection = self.codex_projection.as_ref()?;
        if projection.fields.iter().any(|(key, expected)| config.get(key) != expected.as_ref()) {
            return None;
        }
        for (key, expected) in &projection.fields {
            if expected.is_some() { config.remove(key); }
        }
        Some(projection.identity.clone())
    }
    /// Removes what the launch wrote now (idempotent).
    pub fn cleanup(&mut self) {
        if let Some(cleanup) = self.cleanup.take() {
            cleanup()
        }
    }
}
impl Drop for PluginRun {
    fn drop(&mut self) {
        self.cleanup()
    }
}
impl std::fmt::Debug for PluginRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PluginRun").field("server_names", &self.server_names).finish()
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn object_len(v: &Value) -> usize {
    v.as_object().map_or(0, Map::len)
}

/// A JavaScript object's own-key order: canonical array indices first, in
/// ascending order, then every other key in insertion order.
fn js_key_order(keys: Vec<String>) -> Vec<String> {
    let index = |k: &str| -> Option<u64> {
        let canonical = !k.is_empty() && k.bytes().all(|b| b.is_ascii_digit()) && (k == "0" || !k.starts_with('0'));
        canonical.then(|| k.parse::<u64>().ok()).flatten().filter(|n| *n < 4_294_967_295)
    };
    let mut indices: Vec<(u64, String)> = keys.iter().filter_map(|k| index(k).map(|n| (n, k.clone()))).collect();
    indices.sort();
    let mut out: Vec<String> = indices.into_iter().map(|(_, k)| k).collect();
    out.extend(keys.into_iter().filter(|k| index(k).is_none()));
    out
}

/// FN-2's plan in the incumbent's key order: `mcpServers` as the rows were
/// inserted (`mcpServerOrder`, then JavaScript's own-key rule) and the thread
/// config in the order its overrides were emitted. Values are untouched.
pub fn node_order(plan: &Value) -> Value {
    let mut plan = plan.clone();
    let Some(object) = plan.as_object_mut() else { return plan };
    let order: Vec<String> = object
        .remove("mcpServerOrder")
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    if let Some(Value::Object(servers)) = object.get("mcpServers").cloned() {
        let mut keys: Vec<String> = order.into_iter().filter(|k| servers.contains_key(k)).collect();
        keys.extend(servers.keys().filter(|k| !keys.contains(k)).cloned().collect::<Vec<_>>());
        // Each server in the shape the incumbent builds it: `{ type, url, headers? }`
        // or `{ command, args, env? }`.
        let shape = |server: &Value| -> Value {
            let fields: &[&str] = if server.get("url").is_some() { &["type", "url", "headers"] } else { &["command", "args", "env"] };
            let Some(map) = server.as_object() else { return server.clone() };
            let mut out: Map<String, Value> = fields.iter().filter_map(|f| map.get(*f).map(|v| ((*f).to_owned(), v.clone()))).collect();
            out.extend(map.iter().filter(|(k, _)| !fields.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())));
            Value::Object(out)
        };
        let ordered: Map<String, Value> = js_key_order(keys).into_iter().map(|k| (k.clone(), shape(&servers[&k]))).collect();
        object.insert("mcpServers".into(), Value::Object(ordered));
    }
    if let Some(Value::Object(config)) = object.get("codexThreadConfig").cloned() {
        let mut keys: Vec<String> = Vec::new();
        for value in object.get("codexConfigOverrides").and_then(Value::as_array).into_iter().flatten() {
            if let Some((key, _)) = text(value).split_once('=') {
                if config.contains_key(key) && !keys.iter().any(|k| k == key) {
                    keys.push(key.into())
                }
            }
        }
        keys.extend(config.keys().filter(|k| !keys.contains(k)).cloned().collect::<Vec<_>>());
        let ordered: Map<String, Value> = keys.into_iter().map(|k| (k.clone(), config[&k].clone())).collect();
        object.insert("codexThreadConfig".into(), Value::Object(ordered));
    }
    plan
}

/// `listCodevalancheDesktopPluginLaunchServerNames`: the keys of the Claude
/// `mcp.json`, or the servers Codex was told to enable.
pub fn server_names(plan: &Value) -> Vec<String> {
    if plan["harness"] == "codex" {
        let mut names: Vec<String> = Vec::new();
        for value in plan["codexConfigOverrides"].as_array().into_iter().flatten() {
            let s = text(value);
            if let Some(name) = s.strip_prefix("mcp_servers.").and_then(|rest| rest.strip_suffix(".enabled=true")) {
                if !name.is_empty() && !names.iter().any(|n| n == name) {
                    names.push(name.into())
                }
            }
        }
        return names;
    }
    plan["mcpServers"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default()
}

// Keep canonical/verbatim paths for native filesystem custody. The official
// Claude CLI's path arguments use ordinary Windows drive/share spellings.
fn claude_cli_path(path: &str) -> String {
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{share}");
    }
    if let Some(drive) = path.strip_prefix(r"\\?\") {
        let bytes = drive.as_bytes();
        if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/') {
            return drive.to_owned();
        }
    }
    path.to_owned()
}

/// `buildCodevalancheDesktopPluginClaudeCliArgs`.
pub fn claude_args(plan: &Value, mcp_config_path: Option<&str>) -> Vec<String> {
    let mut args = Vec::new();
    for dir in plan["pluginDirs"].as_array().into_iter().flatten() {
        args.extend(["--plugin-dir".to_owned(), claude_cli_path(text(dir))]);
    }
    let disabled = plan["claudeDisabledPluginKeys"].as_array().cloned().unwrap_or_default();
    if !disabled.is_empty() {
        let mut map = Map::new();
        for key in &disabled {
            map.insert(text(key).into(), Value::Bool(false));
        }
        args.extend(["--settings".to_owned(), json!({"enabledPlugins":map}).to_string()]);
    }
    if plan["strictMcp"] == true {
        args.push("--strict-mcp-config".into())
    }
    if let Some(path) = mcp_config_path.filter(|_| object_len(&plan["mcpServers"]) > 0) {
        args.extend(["--mcp-config".to_owned(), claude_cli_path(path)]);
    }
    args
}

/// `buildCodevalancheDesktopPluginClaudeMcpConfigDocument`:
/// `JSON.stringify({ mcpServers }, null, 2)`.
pub fn claude_mcp_document(plan: &Value) -> String {
    let servers = plan.get("mcpServers").cloned().unwrap_or_else(|| json!({}));
    serde_json::to_string_pretty(&json!({"mcpServers":servers})).expect("serializable")
}

/// `buildCodevalancheDesktopPluginCodexAppServerArgs`: only the native plugin
/// toggles (`^plugins\.[^.=\r\n]+\.enabled=false$`); no MCP data on argv.
pub fn codex_app_server_args(plan: &Value) -> Vec<String> {
    let mut args = Vec::new();
    for value in plan["codexConfigOverrides"].as_array().into_iter().flatten() {
        let s = text(value);
        let key = s.strip_prefix("plugins.").and_then(|rest| rest.strip_suffix(".enabled=false"));
        if key.is_some_and(|k| !k.is_empty() && !k.chars().any(|c| ".=\r\n".contains(c))) {
            args.extend(["-c".to_owned(), s.to_owned()]);
        }
    }
    args
}

/// `buildCodevalancheDesktopPluginCodexThreadConfig`.
pub fn codex_thread_config(plan: &Value) -> Value {
    plan.get("codexThreadConfig").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({}))
}

fn random_uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

fn write_private(path: &Path, bytes: &[u8], create_new: bool) -> std::io::Result<()> {
    let mut file = codevalanche_fs_journal::atomic::open_with_options(path, |options| {
        options.write(true);
        if create_new {
            options.create_new(true);
        } else {
            options.create(true).truncate(true);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
    })?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// `ensureCodevalancheDesktopPrivateDirectory`: created owner-only, never a
/// link, hardened (POSIX 0700, protected owner DACL on Windows).
fn ensure_private_directory(directory: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(directory)?;
    let before = std::fs::symlink_metadata(directory)?;
    if !before.is_dir() || before.file_type().is_symlink() {
        return Err(std::io::Error::other("private_directory_indirection"));
    }
    let canonical = std::fs::canonicalize(directory)?;
    codevalanche_claude_permission_bridge::harden_private_directory(&canonical)?;
    Ok(canonical)
}

/// Every private root gets one orphan sweep per process.
fn sweeps() -> &'static Mutex<HashSet<PathBuf>> {
    static SWEEPS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    SWEEPS.get_or_init(Default::default)
}

/// `cleanupCodevalancheDesktopOrphanPluginRunFiles`: only an identified dead
/// owner is collectible; age never expires a live run. Answers how many
/// directories were removed.
pub fn cleanup_orphan_run_files(private_root: &Path) -> usize {
    let mut removed = 0;
    let Ok(entries) = std::fs::read_dir(private_root) else { return 0 };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((pid, id)) = name.strip_prefix("codevalanche-plugins-").and_then(|rest| rest.split_once('-')) else {
            continue;
        };
        let pid_ok = !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()) && !pid.starts_with('0');
        let id_ok = id.len() == 36 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-');
        if !pid_ok || !id_ok {
            continue;
        }
        let Ok(pid_number) = pid.parse::<u64>() else { continue };
        // `Number.isSafeInteger`.
        if pid_number > 9_007_199_254_740_991 || pid_number == u64::from(std::process::id()) {
            continue;
        }
        let directory = private_root.join(&name);
        let Ok(before) = std::fs::symlink_metadata(&directory) else { continue };
        if !before.is_dir() || before.file_type().is_symlink() {
            continue;
        }
        let owner_path = directory.join("owner.json");
        let Ok(owner_info) = std::fs::symlink_metadata(&owner_path) else { continue };
        if !owner_info.is_file() || owner_info.file_type().is_symlink() || owner_info.len() > 1024 {
            continue;
        }
        let Some(owner) = std::fs::read(&owner_path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
            continue;
        };
        if owner["v"] != 1 || owner["pid"].as_u64() != Some(pid_number) || owner["pid"].is_f64() || owner["id"] != id {
            continue;
        }
        // Access denied or an unknown answer proves no owner death.
        let Ok(pid32) = u32::try_from(pid_number) else { continue };
        if codevalanche_projects::recovery::process_alive(pid32) != Some(false) {
            continue;
        }
        let Ok(after) = std::fs::symlink_metadata(&directory) else { continue };
        if !after.is_dir() || after.file_type().is_symlink() || !same_file(&before, &after) {
            continue;
        }
        if std::fs::remove_dir_all(&directory).is_ok() {
            removed += 1
        }
    }
    removed
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}
#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.created().ok() == b.created().ok() && a.is_dir() == b.is_dir()
}

/// `prepareCodevalancheDesktopPluginRunDirectory`: the per-run directory with
/// its `owner.json` commit marker, which precedes every plaintext write.
pub fn prepare_run_directory(private_root: &Path) -> std::io::Result<PathBuf> {
    let root = ensure_private_directory(private_root)?;
    let first = sweeps().lock().unwrap_or_else(|p| p.into_inner()).insert(root.clone());
    if first {
        // Not on the run's critical path: one scan per private root and process.
        let sweep_root = root.clone();
        std::thread::spawn(move || {
            cleanup_orphan_run_files(&sweep_root);
        });
    }
    let id = random_uuid();
    let pid = std::process::id();
    let directory = ensure_private_directory(&root.join(format!("codevalanche-plugins-{pid}-{id}")))?;
    let owner = json!({"v":1,"pid":pid,"id":id}).to_string();
    if let Err(error) = write_private(&directory.join("owner.json"), owner.as_bytes(), true) {
        let _ = std::fs::remove_dir_all(&directory);
        return Err(error);
    }
    Ok(directory)
}

/// A Claude Code launch: the extra arguments and what removes its files.
pub struct ClaudeLaunch {
    pub extra_args: Vec<String>,
    pub run: PluginRun,
}

/// The Claude Code half of `prepareCodevalancheDesktopPluginLaunchArgs`: the
/// per-run `mcp.json` (owner-only) when servers are enabled, in `private_root`
/// (the profile's `harness-private`) or, without one, a private directory
/// under the temporary folder. A write that fails leaves the launch without
/// `--mcp-config`, never without its other arguments, and carries
/// [`CONNECTORS_UNAVAILABLE`] so the person learns why the servers are missing.
pub fn prepare_claude(plan: &Value, private_root: Option<&Path>) -> ClaudeLaunch {
    let mut run_dir: Option<PathBuf> = None;
    let mut config: Option<String> = None;
    let wanted = object_len(&plan["mcpServers"]) > 0;
    if wanted {
        let root = private_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| std::env::temp_dir().join("codevalanche-plugin-private"));
        if let Ok(directory) = prepare_run_directory(&root) {
            let file = directory.join("mcp.json");
            run_dir = Some(directory);
            if write_private(&file, claude_mcp_document(plan).as_bytes(), false).is_ok() {
                config = Some(file.to_string_lossy().into_owned());
            }
        }
    }
    let cleanup = run_dir.map(|directory| {
        Box::new(move || {
            let _ = std::fs::remove_dir_all(&directory);
        }) as Box<dyn FnOnce() + Send>
    });
    let notice = (wanted && config.is_none()).then_some(CONNECTORS_UNAVAILABLE);
    let mut run = PluginRun::new(server_names(plan), cleanup)
        .with_reuse(claude_reuse_summary(plan))
        .with_notice(notice);
    if config.is_some() {
        // Compare the HTTP entries Claude actually received, independent of
        // object order and per-run file names. Keep the public summary unchanged.
        let mut http = plan["mcpServers"].clone();
        if let Some(servers) = http.as_object_mut() {
            servers.retain(|_, server| server.get("url").is_some());
            if !servers.is_empty() {
                http.sort_all_objects();
                run.claude_http = Some(ClaudeHttpReuse(Sha256::digest(http.to_string().as_bytes()).into()));
            }
        }
    }
    ClaudeLaunch {
        extra_args: claude_args(plan, config.as_deref()),
        run,
    }
}

/// The program a Codex secret row's MCP server is started through.
#[derive(Clone, Debug)]
pub struct BrokerCommand {
    pub command: String,
    /// Arguments placed before the per-server config file.
    pub args: Vec<String>,
}
/// The flag that puts the shipped bridge in broker mode.
pub const BROKER_FLAG: &str = "--codevalanche-mcp-private-broker";

const PRIVATE_FIELDS: [&str; 7] = ["command", "args", "url", "env_vars", "env_http_headers", "http_headers", "bearer_token_env_var"];

fn codex_original_identity(plan: &Value, broker: &BrokerCommand, environment: &[(String, String)], windows: bool) -> CodexPluginReuse {
    // Object insertion order is not a credential/configuration change. Array
    // order remains significant (arguments, overrides and launch ordering).
    fn canonical(value: &Value) -> Value {
        match value {
            Value::Object(values) => {
                let mut entries: Vec<_> = values.iter().collect();
                entries.sort_by(|a, b| a.0.cmp(b.0));
                Value::Object(entries.into_iter().map(|(key, value)| (key.clone(), canonical(value))).collect())
            }
            Value::Array(values) => Value::Array(values.iter().map(canonical).collect()),
            value => value.clone(),
        }
    }
    let original = canonical(&json!({"plan":plan,"brokerCommand":broker.command,"brokerArgs":broker.args,
        "inheritedEnvNames":inherited_env_names(environment,windows),"windows":windows}));
    CodexPluginReuse(Sha256::digest(original.to_string().as_bytes()).into())
}

/// `buildCodevalancheDesktopNativeChildEnv(process.env)`'s names, upper-cased,
/// plus `PATH`: what the broker lets a stdio server inherit.
pub fn inherited_env_names(environment: &[(String, String)], windows: bool) -> Vec<String> {
    let allowed: &[&str] = if windows {
        &["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"]
    } else {
        &["HOME", "TMPDIR", "LANG", "LC_ALL"]
    };
    let mut names: Vec<String> = Vec::new();
    for (name, _) in environment {
        let upper = name.to_uppercase();
        if allowed.contains(&upper.as_str()) && !names.contains(&upper) {
            names.push(upper)
        }
    }
    if !names.iter().any(|n| n == "PATH") {
        names.push("PATH".into())
    }
    names
}

/// A Codex launch: the plan whose thread config and overrides now name the
/// broker for every secret row, and what removes the broker configs.
pub struct CodexLaunch {
    pub plan: Value,
    pub run: PluginRun,
}

/// `prepareCodevalancheHarnessMcpPrivateLaunch`: every server with a secret
/// gets a private config (`<private>/.codevalanche-mcp-<uuid>/<uuid>.json`,
/// owner-only) its broker reads; the run's command line and environment carry
/// no value. Refuses (`codex_mcp_private_*`) rather than launching a server
/// without its credentials; nothing of a refused launch is left on disk.
pub fn prepare_codex(plan: &Value, private_directory: &Path, broker: &BrokerCommand, environment: &[(String, String)], windows: bool) -> Result<CodexLaunch, String> {
    let names = server_names(plan);
    let secret_env = plan["codexSecretEnv"].as_object().cloned().unwrap_or_default();
    if secret_env.is_empty() {
        return Ok(CodexLaunch { plan: plan.clone(), run: PluginRun::new(names, None) });
    }
    if !private_directory.is_absolute() {
        return Err("codex_mcp_private_directory_required".into());
    }
    let thread_config = plan["codexThreadConfig"].as_object().cloned().unwrap_or_default();
    // S-04: keyed `mcp_servers.<native name>.<field>`; a name may hold dots.
    let mut servers: Vec<(String, Map<String, Value>)> = Vec::new();
    for (key, value) in &thread_config {
        let Some(rest) = key.strip_prefix("mcp_servers.") else { continue };
        let Some(dot) = key.rfind('.') else { continue };
        let name = if dot >= "mcp_servers.".len() { &key["mcp_servers.".len()..dot] } else { "" };
        if name.is_empty() || rest.is_empty() {
            return Err("codex_mcp_private_config_invalid".into());
        }
        let field = &key[dot + 1..];
        match servers.iter_mut().find(|(n, _)| n == name) {
            Some((_, row)) => {
                row.insert(field.into(), value.clone());
            }
            None => {
                let mut row = Map::new();
                row.insert(field.into(), value.clone());
                servers.push((name.into(), row))
            }
        }
    }
    let directory = private_directory.join(format!(".codevalanche-mcp-{}", random_uuid()));
    let base = private_directory.to_path_buf();
    let cleanup_directory = directory.clone();
    let cleanup = move || {
        // No recursive removal is issued for an unverified target.
        let Ok(meta) = std::fs::symlink_metadata(&cleanup_directory) else { return };
        if meta.file_type().is_symlink() {
            return;
        }
        let (Ok(actual), Ok(base)) = (std::fs::canonicalize(&cleanup_directory), std::fs::canonicalize(&base)) else { return };
        let named = actual.file_name().is_some_and(|n| n.to_string_lossy().starts_with(".codevalanche-mcp-"));
        if actual.parent() == Some(base.as_path()) && named {
            let _ = std::fs::remove_dir_all(&actual);
        }
    };
    let result = (|| -> Result<CodexLaunch, String> {
        create_private_dir_all(&directory).map_err(|_| "codex_mcp_private_directory_unwritable".to_owned())?;
        let mut consumed: BTreeSet<String> = BTreeSet::new();
        let mut replaced: Vec<String> = Vec::new();
        let mut replacements: Vec<String> = Vec::new();
        let mut next = Map::new();
        let secret = |key: &str, consumed: &mut BTreeSet<String>| -> Result<String, String> {
            let value = secret_env.get(key).and_then(Value::as_str).ok_or("codex_mcp_private_credential_missing")?;
            consumed.insert(key.into());
            Ok(value.into())
        };
        for (name, row) in &servers {
            let header_refs = match row.get("env_http_headers") {
                Some(Value::Object(map)) => map.clone(),
                Some(v) if !(v.is_null() || v == &Value::Bool(false) || v == "" || v == &json!(0)) => {
                    return Err("codex_mcp_private_config_invalid".into())
                }
                _ => Map::new(),
            };
            let env_refs = row.get("env_vars").and_then(Value::as_array).cloned().unwrap_or_default();
            if header_refs.is_empty() && env_refs.is_empty() {
                continue;
            }
            let config = if let Some(url) = row.get("url").and_then(Value::as_str) {
                let mut headers = Map::new();
                for (header, key) in &header_refs {
                    let key = key.as_str().ok_or("codex_mcp_private_config_invalid")?;
                    headers.insert(header.clone(), Value::String(secret(key, &mut consumed)?));
                }
                json!({"type":"http","url":url,"headers":headers})
            } else {
                let command = row.get("command").and_then(Value::as_str).ok_or("codex_mcp_private_config_invalid")?;
                let args = row.get("args").and_then(Value::as_array).ok_or("codex_mcp_private_config_invalid")?;
                if args.iter().any(|v| !v.is_string()) {
                    return Err("codex_mcp_private_config_invalid".into());
                }
                let mut env = Map::new();
                for key in &env_refs {
                    let key = key.as_str().ok_or("codex_mcp_private_config_invalid")?;
                    env.insert(key.into(), Value::String(secret(key, &mut consumed)?));
                }
                json!({"type":"stdio","inheritedEnvNames":inherited_env_names(environment, windows),"command":command,"args":args,"env":env})
            };
            let file = directory.join(format!("{}.json", random_uuid()));
            write_private(&file, config.to_string().as_bytes(), true).map_err(|_| "codex_mcp_private_config_unwritable".to_owned())?;
            replaced.push(name.clone());
            let mut args = broker.args.clone();
            args.push(file.to_string_lossy().into_owned());
            replacements.push(format!("mcp_servers.{name}.command={}", Value::String(broker.command.clone())));
            replacements.push(format!("mcp_servers.{name}.args={}", json!(args)));
            replacements.push(format!("mcp_servers.{name}.env_vars=[]"));
            next.insert(format!("mcp_servers.{name}.command"), json!(broker.command));
            next.insert(format!("mcp_servers.{name}.args"), json!(args));
            next.insert(format!("mcp_servers.{name}.env_vars"), json!([]));
        }
        if consumed.len() != secret_env.len() {
            return Err("codex_mcp_private_credential_unrouted".into());
        }
        let routed = |key: &str| replaced.iter().any(|name| PRIVATE_FIELDS.iter().any(|field| key == format!("mcp_servers.{name}.{field}")));
        let mut overrides: Vec<Value> = plan["codexConfigOverrides"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|value| {
                let s = text(value);
                // `value.slice(0, value.indexOf("="))`: no `=` slices to the last character.
                let key = match s.find('=') {
                    Some(at) => &s[..at],
                    None => &s[..s.len().saturating_sub(s.chars().last().map_or(0, char::len_utf8))],
                };
                !routed(key)
            })
            .cloned()
            .collect();
        overrides.extend(replacements.into_iter().map(Value::String));
        let mut config: Map<String, Value> = thread_config.iter().filter(|(k, _)| !routed(k)).map(|(k, v)| (k.clone(), v.clone())).collect();
        config.extend(next);
        let projection = CodexProjection {
            identity: codex_original_identity(plan, broker, environment, windows),
            fields: replaced.iter().flat_map(|name| PRIVATE_FIELDS.iter().map(move |field| format!("mcp_servers.{name}.{field}")))
                .map(|key| { let value=config.get(&key).cloned(); (key,value) }).collect(),
        };
        let mut plan = plan.clone();
        plan["codexConfigOverrides"] = Value::Array(overrides);
        plan["codexThreadConfig"] = Value::Object(config);
        plan["codexSecretEnv"] = json!({});
        let mut run = PluginRun::new(Vec::new(), None);
        run.codex_projection = Some(projection);
        Ok(CodexLaunch { plan, run })
    })();
    match result {
        Ok(mut launch) => {
            launch.run.server_names = names;
            launch.run.cleanup = Some(Box::new(cleanup));
            Ok(launch)
        }
        Err(error) => {
            cleanup();
            Err(error)
        }
    }
}

/// `mkdir(directory, { recursive: true, mode: 0o700 })`.
fn create_private_dir_all(directory: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(directory)
}

/// A plugin MCP server the harness reported as not usable in this run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartupProblem {
    pub name: String,
    /// `failed` or `needs_sign_in`.
    pub problem: &'static str,
}
impl StartupProblem {
    pub fn to_json(&self) -> Value {
        json!({"name":self.name,"problem":self.problem})
    }
}

/// `readCodevalancheDesktopClaudeMcpStartupProblems`: Claude Code's
/// `system/init` `mcp_servers`, only the servers this launch passed, only the
/// two statuses a person can act on.
pub fn claude_startup_problems(mcp_servers: &Value, names: &[String]) -> Vec<StartupProblem> {
    let Some(servers) = mcp_servers.as_array() else { return vec![] };
    if names.is_empty() {
        return vec![];
    }
    let mut problems = Vec::new();
    for server in servers {
        if !server.is_object() {
            continue;
        }
        let Some(name) = server["name"].as_str().filter(|n| names.iter().any(|m| m == n)) else { continue };
        if server["status"] == "failed" {
            problems.push(StartupProblem { name: name.into(), problem: "failed" })
        } else if server["status"] == "needs-auth" {
            problems.push(StartupProblem { name: name.into(), problem: "needs_sign_in" })
        }
    }
    problems
}

/// `readCodevalancheDesktopCodexMcpStartupProblem`: Codex's
/// `mcpServer/startupStatus/updated` for a server this launch passed.
pub fn codex_startup_problem(params: &Value, names: &[String]) -> Option<StartupProblem> {
    if !params.is_object() {
        return None;
    }
    let name = params["name"].as_str().filter(|n| names.iter().any(|m| m == n))?;
    if params["failureReason"] == "reauthenticationRequired" {
        return Some(StartupProblem { name: name.into(), problem: "needs_sign_in" });
    }
    (params["status"] == "failed").then(|| StartupProblem { name: name.into(), problem: "failed" })
}

/// `describeCodevalancheDesktopPluginMcpStartupProblems`: one plain sentence
/// per kind of problem; nothing the harness said about why is repeated.
pub fn describe_startup_problems(problems: &[StartupProblem]) -> Option<String> {
    let quote = |names: &[&str]| names.iter().map(|n| format!("\u{201c}{n}\u{201d}")).collect::<Vec<_>>().join(", ");
    let failed: Vec<&str> = problems.iter().filter(|p| p.problem == "failed").map(|p| p.name.as_str()).collect();
    let sign_in: Vec<&str> = problems.iter().filter(|p| p.problem == "needs_sign_in").map(|p| p.name.as_str()).collect();
    let mut sentences = Vec::new();
    match failed.len() {
        0 => {}
        1 => sentences.push(format!("The plugin {} did not start, so the agent cannot use it in this run. Check it in Settings > Plugins.", quote(&failed))),
        _ => sentences.push(format!("These plugins did not start, so the agent cannot use them in this run: {}. Check them in Settings > Plugins.", quote(&failed))),
    }
    match sign_in.len() {
        0 => {}
        1 => sentences.push(format!("The plugin {} needs you to sign in before the agent can use it.", quote(&sign_in))),
        _ => sentences.push(format!("These plugins need you to sign in before the agent can use them: {}.", quote(&sign_in))),
    }
    (!sentences.is_empty()).then(|| sentences.join(" "))
}

#[cfg(test)]
#[test]
fn claude_reuse_tracks_http_configuration() {
    let root = tempfile::tempdir().unwrap();
    let key = |url: &str, headers: Value| {
        let plan = json!({
            "enabledEntryIds":["fixture"], "pluginDirs":[], "strictMcp":true,
            "mcpServers":{"fixture":{"type":"http","url":url,"headers":headers}}
        });
        let launch = prepare_claude(&plan, Some(root.path()));
        assert!(launch.run.notice.is_none());
        assert_eq!(launch.run.reuse, json!({
            "entries":["fixture"],"dirs":[],"strict":true,"servers":["fixture"]
        }));
        crate::actors::claude::ClaudeRun {
            helper: Default::default(),
            launch_options: json!({"extraArgs":launch.extra_args}),
            collector_options: Value::Null,
            initial_input: Value::Null,
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: Some(launch.run),
        }.reuse_key()
    };
    let url = "https://fixture.invalid/mcp";
    let original = key(url, json!({"X-Revision":"first","X-Mode":"test"}));
    assert!(original == key(url, json!({"X-Mode":"test","X-Revision":"first"})));
    assert!(original != key(url, json!({"X-Revision":"second","X-Mode":"test"})));
    assert!(original != key("https://fixture.invalid/other", json!({"X-Revision":"first","X-Mode":"test"})));
}


/// What a retained Claude session compares for plugins
/// (`fingerprintClaudeCliSessionLaunch`'s `plugin`).
pub fn claude_reuse_summary(plan: &Value) -> Value {
    let mut entries: Vec<String> = plan["enabledEntryIds"].as_array().into_iter().flatten().map(|v| text(v).to_owned()).collect();
    entries.sort();
    let mut servers: Vec<String> = plan["mcpServers"].as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default();
    servers.sort();
    json!({"entries":entries,"dirs":plan["pluginDirs"].clone(),"strict":plan["strictMcp"]==true,"servers":servers})
}

#[cfg(test)]
mod codex_projection_tests {
    use super::*;
    #[test]
    fn real_projection_validation_is_atomic_and_preserves_other_settings() {
        let root=tempfile::tempdir().unwrap();
        let plan=json!({"harness":"codex","codexConfigOverrides":["mcp_servers.fixture.enabled=true"],
            "codexThreadConfig":{"model_provider":"fixture-provider","mcp_servers.fixture.enabled":true,
                "mcp_servers.fixture.command":"fixture-server","mcp_servers.fixture.args":[],"mcp_servers.fixture.env_vars":["FIXTURE_SECRET"]},
            "codexSecretEnv":{"FIXTURE_SECRET":"synthetic-projection-credential"}});
        let broker=BrokerCommand{command:"fixture-broker".into(),args:vec![BROKER_FLAG.into()]};
        let launch=prepare_codex(&plan,root.path(),&broker,&[],false).unwrap();
        let config=codex_thread_config(&launch.plan).as_object().unwrap().clone();
        for missing in [false,true] {
            let mut changed=config.clone();
            if missing {changed.remove("mcp_servers.fixture.args");}
            else {changed.insert("mcp_servers.fixture.url".into(),json!("http://127.0.0.1:1/tampered"));}
            let original=changed.clone();
            assert!(launch.run.codex_reuse_key(&mut changed).is_none());
            assert!(changed==original,"failed validation must leave the complete raw configuration untouched");
        }
        let mut normalized=config.clone();
        assert!(launch.run.codex_reuse_key(&mut normalized).is_some());
        assert!(normalized.get("model_provider")==Some(&json!("fixture-provider")));
        assert!(normalized.get("mcp_servers.fixture.enabled")==Some(&json!(true)));
        assert!(!normalized.contains_key("mcp_servers.fixture.command"));
        let unproven=PluginRun::new(vec![],None);
        let mut untouched=config.clone();
        assert!(unproven.codex_reuse_key(&mut untouched).is_none());
        assert!(untouched==config);
    }
}
