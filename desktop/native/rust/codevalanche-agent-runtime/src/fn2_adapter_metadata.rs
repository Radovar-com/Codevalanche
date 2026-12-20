//! The metadata program lease: a native-only custody token for the read-only
//! metadata exchanges (permission profiles, command catalogue). The credential
//! environment never leaves this owner and no productive invocation authority is
//! acquired. Split from the adapter so each stays a reviewable size.
use super::{accounts::fingerprint, command_material, refusal};
use crate::AgentResult;
use codevalanche_ai_connections::{
    self as fn2,
    accounts::{
        process::NativeExecutable,
        profiles::{self, Provider},
    },
};
use serde_json::Value;
use std::path::PathBuf;
pub(super) fn metadata_home_generation(home: &std::path::Path, generation: &str) -> AgentResult<String> {
    use sha2::{Digest, Sha256};
    let stamp = match std::fs::symlink_metadata(home) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "absent".to_owned(),
        Err(_) => return Err(refusal("permission_binding_unavailable")),
        Ok(meta) => {
            if !meta.is_dir() || meta.file_type().is_symlink() {
                return Err(refusal("permission_binding_unavailable"));
            }
            #[cfg(windows)]
            let (file, mode) = {
                use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
                if meta.file_attributes() & 0x400 != 0 {
                    return Err(refusal("permission_binding_unavailable"));
                }
                let file = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(0x0200_0000)
                    .open(home)
                    .map_err(|_| refusal("permission_binding_unavailable"))?;
                (
                    file,
                    if meta.file_attributes() & 1 != 0 {
                        33060u64
                    } else {
                        33206u64
                    },
                )
            };
            #[cfg(unix)]
            let (file, mode) = {
                use std::os::unix::fs::MetadataExt;
                (
                    std::fs::File::open(home)
                        .map_err(|_| refusal("permission_binding_unavailable"))?,
                    meta.mode() as u64,
                )
            };
            let identity = codevalanche_projects::fs::node_stat_stamp(&file)
                .map_err(|_| refusal("permission_binding_unavailable"))?;
            let birth = meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos().to_string())
                .unwrap_or_else(|| "0".into());
            codevalanche_projects::fs::json_stringify(
                &serde_json::json!([identity[0], identity[1], birth, mode]),
                false,
            )
        }
    };
    Ok(format!(
        "{:x}",
        Sha256::digest(format!("{}\0{}\0{}", home.to_string_lossy(), stamp, generation).as_bytes())
    ))
}
pub(super) fn metadata_codex_policy_revision(
    workspace: &std::path::Path,
    home: &std::path::Path,
) -> AgentResult<String> {
    use sha2::{Digest, Sha256};
    let stamp = |root: &std::path::Path, relative: &str| -> AgentResult<String> {
        match std::fs::symlink_metadata(root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok("absent".into()),
            Err(_) => return Err(refusal("permission_binding_unavailable")),
            Ok(_) => (),
        }
        let path = codevalanche_projects::fs::checked_path(root, relative, false)
            .map_err(|_| refusal("permission_binding_unavailable"))?;
        match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("absent".into()),
            Err(_) => Err(refusal("permission_binding_unavailable")),
            Ok(meta) => {
                if !meta.is_file() || meta.file_type().is_symlink() {
                    return Err(refusal("permission_binding_unavailable"));
                }
                if codevalanche_platform::paths::is_reparse(&meta) {
                    return Err(refusal("permission_binding_unavailable"));
                }
                let file = std::fs::File::open(path)
                    .map_err(|_| refusal("permission_binding_unavailable"))?;
                Ok(codevalanche_projects::fs::json_stringify(
                    &codevalanche_projects::fs::node_stat_stamp(&file)
                        .map_err(|_| refusal("permission_binding_unavailable"))?,
                    false,
                ))
            }
        }
    };
    let value = format!(
        "{}\0{}\0{}\0{}",
        workspace.to_string_lossy(),
        metadata_home_generation(workspace, "workspace")?,
        stamp(workspace, ".codex/config.toml")?,
        stamp(home, "config.toml")?
    );
    Ok(format!("{:x}", Sha256::digest(value.as_bytes())))
}
/// A native-only, non-serializable custody token. The credential environment
/// never leaves this owner and no productive invocation authority is acquired.
pub struct ProgramMetadataQuery {
    pub connection_id: String,
    pub driver_id: String,
    pub harness_id: String,
    pub workspace: PathBuf,
    pub native_account_ref: Option<String>,
}
pub struct MetadataProgramLease {
    pub(super) snapshot: fn2::secrets::CredentialSnapshot,
    pub(super) executable: NativeExecutable,
    pub(super) harness_id: String,
    pub(super) workspace: PathBuf,
    pub(super) environment: std::collections::BTreeMap<String, String>,
    pub(super) account_binding: Option<super::accounts::AccountBinding>,
    pub(super) binary_identity: String,
    pub(super) profile_home: PathBuf,
    pub(super) generation: String,
    pub(super) home_identity: String,
    pub(super) policy_revision: Option<String>,
    pub(super) runtime_version: Option<String>,
    pub(super) query_connection: String,
    pub(super) native_account_ref: Option<String>,
}
impl MetadataProgramLease {
    pub fn binary_identity(&self) -> &str {
        &self.binary_identity
    }
    pub fn runtime_version(&self) -> Option<&str> {
        self.runtime_version.as_deref()
    }
    pub fn account_generation(&self) -> &str {
        &self.home_identity
    }
    pub fn policy_revision(&self) -> Option<&str> {
        self.policy_revision.as_deref()
    }
    /// Hash the same executable stat tuple the command catalogue uses; the raw
    /// filesystem path and account fingerprint remain inside this owner.
    pub fn command_runtime_fingerprint(&self) -> AgentResult<String> {
        use sha2::{Digest, Sha256};
        self.assert_current()?;
        let file = std::fs::File::open(&self.executable.path)
            .map_err(|_| refusal("native_executable_unavailable"))?;
        let stamp = codevalanche_projects::fs::node_stat_stamp(&file)
            .map_err(|_| refusal("native_executable_unavailable"))?;
        let path = self.executable.path.to_string_lossy();
        let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
        let mut values = vec![serde_json::json!(path)];
        values.extend(
            stamp
                .as_array()
                .ok_or_else(|| refusal("native_executable_unavailable"))?
                .iter()
                .cloned(),
        );
        Ok(format!(
            "{:x}",
            Sha256::digest(
                codevalanche_projects::fs::json_stringify(&Value::Array(values), false).as_bytes()
            )
        ))
    }
    pub fn claude_command_scope(&self, identity: &Value) -> AgentResult<String> {
        use sha2::{Digest, Sha256};
        self.assert_current()?;
        if self.harness_id != "claude-code" {
            return Err(refusal("native_metadata_harness_unavailable"));
        }
        let authority = fingerprint(Provider::Claude, &self.profile_home)
            .ok_or_else(|| refusal("native_account_unavailable"))?;
        let value = serde_json::json!([identity, authority, true]);
        Ok(format!(
            "{:x}",
            Sha256::digest(codevalanche_projects::fs::json_stringify(&value, false).as_bytes())
        ))
    }
    /// Only a matching ready Codex account grants its custom prompt folder.
    pub fn codex_command_scope(&self, identity: &Value) -> AgentResult<(String, Option<PathBuf>)> {
        use sha2::{Digest, Sha256};
        self.assert_current()?;
        if self.harness_id != "codex" {
            return Err(refusal("native_metadata_harness_unavailable"));
        }
        let auth = self.profile_home.join("auth.json");
        let inspected =
            profiles::inspect_codex_identity(&self.profile_home, self.snapshot.context.now_ms);
        let (authority, home) = match inspected {
            Some(ref row) if row["ready"] == true => {
                let tuple = fn2::accounts::claude::fingerprint(&auth)
                    .ok_or_else(|| refusal("native_account_credentials_unavailable"))?;
                let fields: Vec<_> = tuple.split(':').collect();
                if fields.len() != 6 {
                    return Err(refusal("native_account_credentials_unavailable"));
                }
                let path = std::fs::canonicalize(&auth)
                    .map_err(|_| refusal("native_account_credentials_unavailable"))?;
                let text = path.to_string_lossy();
                let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
                let authority = format!(
                    "{}:{}:{}:{}:{}:{}",
                    text, fields[0], fields[1], fields[2], fields[4], fields[5]
                );
                let account = row["accountRef"]
                    .as_str()
                    .ok_or_else(|| refusal("native_account_credentials_unavailable"))?;
                let exact = profiles::connection_id("codex", account) == self.query_connection
                    && self
                        .native_account_ref
                        .as_deref()
                        .is_none_or(|v| v.is_empty() || v == account);
                (authority, exact.then(|| self.profile_home.clone()))
            }
            Some(_) => ("reconnect_required".into(), None),
            None => match std::fs::symlink_metadata(&auth) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => ("absent".into(), None),
                Err(_) => return Err(refusal("native_account_credentials_unavailable")),
                Ok(_) => ("invalid".into(), None),
            },
        };
        let value = serde_json::json!([identity, authority, true]);
        let key = format!(
            "{:x}",
            Sha256::digest(codevalanche_projects::fs::json_stringify(&value, false).as_bytes())
        );
        self.assert_current()?;
        Ok((key, home))
    }
    /// Read only the qualified Claude binary's own `--help` vocabulary through
    /// the shared CLI-discovery parser and bounded process supervisor.
    pub fn claude_permission_modes(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: std::time::Instant,
    ) -> AgentResult<Vec<String>> {
        use codevalanche_cli_discovery::{
            DiscoverySpec, ProbeInvocation, ProbeResult, QualificationInput, Runtime,
            RuntimeAuthority,
        };
        if self.harness_id != "claude-code" {
            return Err(refusal("claude_permission_discovery_unavailable"));
        }
        self.assert_current()?;
        let executable = self
            .executable
            .path
            .to_str()
            .ok_or_else(|| refusal("native_path_unrepresentable"))?
            .to_owned();
        struct Probe<'a> {
            lease: &'a MetadataProgramLease,
            cancelled: &'a std::sync::atomic::AtomicBool,
            deadline: std::time::Instant,
            refused: bool,
        }
        impl Runtime for Probe<'_> {
            fn is_file(&self, path: &str) -> bool {
                std::path::Path::new(path) == self.lease.executable.path
                    && self.lease.assert_current().is_ok()
            }
            fn modified_ms(&self, _: &str) -> Option<i64> {
                None
            }
            fn read_text(&self, _: &str) -> Option<String> {
                None
            }
            fn write_text(&mut self, _: &str, _: &str) -> bool {
                false
            }
            fn run(&mut self, invocation: ProbeInvocation) -> ProbeResult {
                if self.lease.assert_current().is_err()
                    || self.cancelled.load(std::sync::atomic::Ordering::SeqCst)
                    || std::time::Instant::now() >= self.deadline
                {
                    self.refused = true;
                    return ProbeResult {
                        ok: false,
                        stdout: String::new(),
                        failure: None,
                    };
                }
                let mut command = self.lease.executable.base_command();
                command
                    .arg("--help")
                    .current_dir(&self.lease.workspace)
                    .env_clear()
                    .envs(&invocation.env);
                let timeout = std::time::Duration::from_millis(invocation.timeout_ms).min(
                    self.deadline
                        .saturating_duration_since(std::time::Instant::now()),
                );
                let result = codevalanche_process_supervisor::bounded_probe::run(
                    &mut command,
                    timeout,
                    64 * 1024,
                    self.cancelled,
                );
                if self.lease.assert_current().is_err() {
                    self.refused = true;
                    return ProbeResult {
                        ok: false,
                        stdout: String::new(),
                        failure: None,
                    };
                }
                match result {
                    Ok(output) => ProbeResult {
                        ok: output.success,
                        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                        failure: None,
                    },
                    Err(_) => ProbeResult {
                        ok: false,
                        stdout: String::new(),
                        failure: None,
                    },
                }
            }
        }
        let input = QualificationInput {
            platform: if cfg!(windows) {
                "win32"
            } else if cfg!(target_os = "macos") {
                "darwin"
            } else {
                "linux"
            }
            .into(),
            env: self.environment.clone(),
            process_exec_path: String::new(),
            searched_at: String::new(),
            now_ms: self.snapshot.context.now_ms,
            spec: DiscoverySpec {
                cli_id: "claude".into(),
                configured_path_env_vars: Vec::new(),
                path_command: None,
                official_locations: Vec::new(),
                npm_global_bin_name: None,
                bundled_runtime: None,
                login_shell_probe: false,
                runtime_authority: RuntimeAuthority {
                    executable_path: Some(executable),
                    detail: "native qualified metadata authority".into(),
                    resolved_on_disk: Some(true),
                    resolve_on_path: false,
                },
                sign_in_command: None,
                version_probe: false,
            },
            codex_vendored_pinned_version: None,
            codex_vendored_binary: false,
        };
        let mut runtime = Probe {
            lease: self,
            cancelled,
            deadline,
            refused: false,
        };
        let result = codevalanche_cli_discovery::qualify_with(input, &mut runtime);
        if runtime.refused
            || cancelled.load(std::sync::atomic::Ordering::SeqCst)
            || std::time::Instant::now() >= deadline
        {
            return Err(refusal("claude_permission_discovery_unavailable"));
        }
        self.assert_current()?;
        if result.discovery.executable_path.is_none() {
            return Err(refusal("claude_permission_discovery_unavailable"));
        }
        result
            .permission_profiles
            .ok_or_else(|| refusal("claude_permission_discovery_unavailable"))
    }
    pub fn assert_current(&self) -> AgentResult<()> {
        if !self.snapshot.is_current() {
            return Err(refusal("native_credentials_stale"));
        }
        if self.executable.identity() != self.binary_identity {
            return Err(refusal("native_executable_stale"));
        }
        if metadata_home_generation(&self.profile_home, &self.generation)? != self.home_identity {
            return Err(refusal("native_account_home_stale"));
        }
        if self.policy_revision.as_deref().is_some_and(|expected| {
            metadata_codex_policy_revision(&self.workspace, &self.profile_home)
                .ok()
                .as_deref()
                != Some(expected)
        }) {
            return Err(refusal("permission_binding_changed"));
        }
        if let Some(change) = self.account_binding.as_ref().and_then(super::accounts::AccountBinding::change) {
            return Err(super::account_stale(change));
        }
        Ok(())
    }
    /// Only an app-server metadata protocol can be opened here; the returned
    /// wrapper has no productive request or credential-environment access.
    pub fn open_codex_session(self, helper: PathBuf) -> AgentResult<MetadataCodexSession> {
        self.assert_current()?;
        if self.harness_id != "codex" {
            return Err(refusal("native_metadata_harness_unavailable"));
        }
        let material = command_material(
            self.executable.base_command(),
            &["app-server".into(), "--stdio".into()],
            self.workspace.clone(),
            self.environment.clone(),
        )?;
        let session =
            codevalanche_codex_adapter::Session::spawn_metadata(material.into_launch(helper))
                .map_err(|_| refusal("codex_permissions_unavailable"))?;
        self.assert_current()?;
        Ok(MetadataCodexSession {
            lease: self,
            session,
        })
    }
}
pub struct MetadataCodexSession {
    pub(super) lease: MetadataProgramLease,
    pub(super) session: codevalanche_codex_adapter::Session,
}
impl MetadataCodexSession {
    pub fn finish(mut self) -> AgentResult<MetadataProgramLease> {
        self.session
            .dispose()
            .map_err(|_| refusal("codex_permissions_unavailable"))?;
        self.lease.assert_current()?;
        Ok(self.lease)
    }
    pub fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: std::time::Duration,
    ) -> AgentResult<Value> {
        if !matches!(
            method,
            "initialize" | "permissionProfile/list" | "config/read"
        ) {
            return Err(refusal("native_metadata_method_refused"));
        }
        self.lease.assert_current()?;
        let value = self
            .session
            .request(method, params, Some(timeout))
            .map_err(|_| refusal("codex_permissions_unavailable"))?;
        self.lease.assert_current()?;
        Ok(value)
    }
    pub fn initialized(&mut self) -> AgentResult<()> {
        self.lease.assert_current()?;
        self.session
            .notify("initialized")
            .map_err(|_| refusal("codex_permissions_unavailable"))?;
        self.lease.assert_current()
    }
    pub fn dispose(&mut self) -> AgentResult<()> {
        self.session
            .dispose()
            .map_err(|_| refusal("codex_permissions_unavailable"))
    }
}
impl MetadataProgramLease {
    /// A fixed read-only initialize exchange; incoming tool requests are refused.
    pub fn claude_initialize_metadata(
        &self,
        helper: PathBuf,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: std::time::Instant,
    ) -> AgentResult<Value> {
        use codevalanche_agent_process::{AgentProcess, ProcessEvent};
        if self.harness_id != "claude-code" || !helper.is_absolute() {
            return Err(refusal("native_metadata_harness_unavailable"));
        }
        self.assert_current()?;
        let args=codevalanche_claude_adapter::build_args(&serde_json::json!({"streamInput":true,"extraArgs":["--strict-mcp-config","--mcp-config","{\"mcpServers\":{}}"]})).map_err(|_|refusal("native_metadata_launch_unavailable"))?;
        let material = command_material(
            self.executable.base_command(),
            &args,
            self.workspace.clone(),
            self.environment.clone(),
        )?;
        let mut process = AgentProcess::spawn(material.into_launch(helper))
            .map_err(|_| refusal("native_metadata_launch_unavailable"))?;
        let operation = (|| -> AgentResult<Value> {
            let request = serde_json::json!({"type":"control_request","request_id":"codevalanche_initialize_metadata","request":{"subtype":"initialize","hooks":null}});
            let settings = serde_json::json!({"type":"control_request","request_id":"codevalanche_settings_metadata","request":{"subtype":"get_settings"}});
            for frame in [request, settings] {
                let mut bytes = serde_json::to_vec(&frame)
                    .map_err(|_| refusal("native_command_metadata_unavailable"))?;
                bytes.push(b'\n');
                process
                    .write(&bytes)
                    .map_err(|_| refusal("native_command_metadata_unavailable"))?;
            }
            let mut buffer = Vec::new();
            let mut output = None;
            while output.is_none() {
                self.assert_current()?;
                if cancelled.load(std::sync::atomic::Ordering::SeqCst)
                    || std::time::Instant::now() >= deadline
                {
                    break;
                }
                let wait = deadline
                    .saturating_duration_since(std::time::Instant::now())
                    .min(std::time::Duration::from_millis(100));
                match process.recv_timeout(wait) {
                    Ok(ProcessEvent::Stdout(chunk)) => {
                        buffer.extend_from_slice(&chunk);
                        if buffer.len() > 1_048_576 {
                            break;
                        }
                        while let Some(pos) = buffer.iter().position(|b| *b == b'\n') {
                            let line: Vec<u8> = buffer.drain(..=pos).collect();
                            let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                                continue;
                            };
                            if frame["type"] == "control_response"
                                && frame["response"]["request_id"]
                                    == "codevalanche_initialize_metadata"
                            {
                                if frame["response"]["subtype"] == "success"
                                    && frame["response"]["response"].is_object()
                                {
                                    output = Some(frame["response"]["response"].clone());
                                }
                                break;
                            }
                            if frame["type"] == "control_request" {
                                if let Some(id) = frame["request_id"].as_str() {
                                    let denial = serde_json::json!({"type":"control_response","response":{"subtype":"error","request_id":id,"error":"metadata_read_only"}});
                                    let mut bytes = serde_json::to_vec(&denial).map_err(|_| {
                                        refusal("native_command_metadata_unavailable")
                                    })?;
                                    bytes.push(b'\n');
                                    process.write(&bytes).map_err(|_| {
                                        refusal("native_command_metadata_unavailable")
                                    })?;
                                }
                            }
                        }
                    }
                    Ok(ProcessEvent::Stderr(_)) => (),
                    Ok(ProcessEvent::Exit(_)) => break,
                    Err(e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                        ) =>
                    {
                        ()
                    }
                    Err(_) => break,
                }
            }
            output.ok_or_else(|| refusal("native_command_metadata_unavailable"))
        })();
        process
            .stop_and_drain()
            .map_err(|_| refusal("native_metadata_containment_unverified"))?;
        self.assert_current()?;
        operation
    }
}
