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
pub use crate::accounts::zcode::installation;
pub fn observe(ctx: &Context) -> Value {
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
    let document = match storage::read_json(&config) {
        Ok(Some(value)) => value,
        Ok(None) => return refusal("provider_config_missing"),
        Err(_) => return refusal("provider_config_unreadable"),
    };
    let provider = &document["provider"]["builtin:zai-coding-plan"];
    let key = provider["options"]["apiKey"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty());
    if provider["enabled"] != true
        || provider["kind"] != "anthropic"
        || provider["source"] != "custom"
        || provider["options"]["baseURL"] != "https://api.z.ai/api/anthropic"
        || provider["options"]["apiKeyRequired"] != true
        || key.is_none()
    {
        return refusal("provider_config_invalid");
    }
    let runtimes = runtimes(ctx, &bundle);
    if runtimes.is_empty() {
        return refusal("protocol_probe_failed");
    }
    // ZCode's own runtime first, then the person's Node; the first that
    // answers the protocol is the answer.
    let mut answer = Err(String::from("protocol_probe_failed"));
    for runtime in &runtimes {
        answer = probe(ctx, runtime, &bundle, &config, key.unwrap());
        if answer.is_ok() {
            break;
        }
    }
    match answer {
        Ok(models) if models == ["GLM-5.2", "GLM-5-Turbo"] => {
            let message = format!(
                "ZCode Coding Plan subscription is connected (0.15.2; {}).",
                models.join(", ")
            );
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
fn probe(
    ctx: &Context,
    runtime: &Runtime,
    bundle: &Path,
    config: &Path,
    key: &str,
) -> Result<Vec<String>, String> {
    use codevalanche_platform::bounded_exchange::OwnedProcess;
    let node = runtime.executable.as_path();
    let seal = claude::fingerprint(config).ok_or("provider_config_unreadable")?;
    let node_seal = claude::fingerprint(node).ok_or("vendor_runtime_unavailable")?;
    let bundle_seal = claude::fingerprint(bundle).ok_or("vendor_runtime_unavailable")?;
    let root = ctx
        .user_data
        .join(".native-zcode-metadata")
        .join(uuid::Uuid::new_v4().to_string());
    if !profiles::plain_path(&root) {
        return Err("request_isolation_failed".into());
    }
    fs::create_dir_all(&root).map_err(|_| "request_isolation_failed")?;
    let workspace = Workspace(root);
    let identity = format!("codevalanche-zcode-{}", uuid::Uuid::new_v4());
    let declarations: Value = crate::json_compat::from_str(include_str!("shipped-catalog.json"))
        .map_err(|_| "vendor_registry_invalid")?;
    let mut registry = declarations["zcodeRegistry"].clone();
    registry["generatedAt"] = json!(ctx.now_ms);
    replace_key(&mut registry, key);
    let mut bytes=serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":"workspace/updateProviderRegistry","params":{"workspace":{"workspacePath":workspace.0,"workspaceIdentity":identity,"workspaceKey":identity},"registry":registry,"includeWorkspaceState":true}})).map_err(|_|"vendor_registry_invalid")?;
    bytes.push(b'\n');
    let mut command = Command::new(node);
    command
        .arg(bundle)
        .arg("app-server")
        .current_dir(&workspace.0)
        .env_clear();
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
    let mut process =
        OwnedProcess::spawn(&mut command).map_err(|_| "vendor_metadata_spawn_failed")?;
    let mut stdin = process.take_stdin().ok_or("vendor_metadata_pipe_failed")?;
    let stdout = process.take_stdout().ok_or("vendor_metadata_pipe_failed")?;
    let stderr = process.take_stderr().ok_or("vendor_metadata_pipe_failed")?;
    let (tx, rx) = mpsc::sync_channel(8);
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&bytes).and_then(|_| stdin.flush());
        bytes.fill(0);
        let _ = stop_rx.recv();
        drop(stdin);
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
    let result = (|| loop {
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
            if value["id"] != 1 {
                continue;
            }
            if value.get("error").is_some() {
                return Err("protocol_probe_failed".into());
            }
            let rows = value["result"]["workspaceState"]["modelCatalog"]["available"]
                .as_array()
                .ok_or("vendor_metadata_invalid")?;
            let mut ids = Vec::new();
            for row in rows {
                let id = row["ref"]["modelId"]
                    .as_str()
                    .ok_or("vendor_metadata_invalid")?;
                if !row["reasoning"]["levels"]
                    .as_array()
                    .is_some_and(|levels| levels.iter().all(|level| level["value"].is_string()))
                {
                    return Err("vendor_metadata_invalid".into());
                }
                ids.push(id.to_string());
            }
            if claude::fingerprint(config).as_deref() != Some(&seal) {
                return Err("provider_config_changed".into());
            }
            return Ok(ids);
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
    })();
    process.terminate();
    drop(stop_tx);
    drop(rx);
    let _ = writer.join();
    let _ = out.join();
    let _ = err.join();
    buffer.fill(0);
    result
}
fn replace_key(value: &mut Value, key: &str) {
    match value {
        Value::String(text) if text == "__NATIVE_ZCODE_CREDENTIAL__" => *text = key.to_string(),
        Value::Array(rows) => {
            for row in rows {
                replace_key(row, key)
            }
        }
        Value::Object(object) => {
            for value in object.values_mut() {
                replace_key(value, key)
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod runtime_tests {
    use super::*;
    use std::{collections::BTreeMap, sync::Arc};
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
        let root = temp.path().canonicalize().unwrap();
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
}
