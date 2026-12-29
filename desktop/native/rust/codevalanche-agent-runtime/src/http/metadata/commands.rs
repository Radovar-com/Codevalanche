//! Static command rows reviewed for Codex TUI 0.179.0 and local controls.
use serde_json::{json, Value};
pub(super) mod wire;
pub use wire::command_reply_contracts;

pub fn local_commands() -> Vec<Value> {
    ["model","permissions","effort","fast","diff","new","cwd","settings"].into_iter().map(|name| json!({"name":name,"description":format!("Codevalanche {name} control"),"provenance":"codevalanche-local","delivery":{"kind":"ui","target":if name=="new" {"new-task"} else {name}}})).collect()
}

pub fn codex_pinned_commands() -> Vec<Value> {
    const NAMES:&str="model presets daybreak ide permissions keymap vim setup-default-sandbox experimental approve memories skills import hooks review rename new archive delete resume fork worktree app init compact config recap plan voice persistent agents dot side btw copy export raw tui diff mention status daemon rc warnings cd pwd usage debug-config title statusline theme pets mcp apps plugins logout quit exit ps stop clear subagents";
    NAMES.split_whitespace().map(|name| {
        let target = match name {
            "model"=>Some("model"),"permissions"=>Some("permissions"),"rename"=>Some("rename"),"new"|"clear"=>Some("new-task"),"archive"=>Some("archive"),"resume"=>Some("history"),"fork"=>Some("fork"),"worktree"=>Some("worktree"),"voice"=>Some("voice"),"copy"=>Some("copy"),"export"=>Some("export"),"diff"=>Some("diff"),"pwd"=>Some("cwd"),"usage"=>Some("usage"),"mcp"=>Some("settings"),"apps"=>Some("apps"),"plugins"=>Some("plugins"),"logout"=>Some("logout"),_=>None,
        };
        let delivery=if name=="compact" {json!({"kind":"native"})} else if let Some(target)=target {json!({"kind":"ui","target":target})} else {json!({"kind":"unsupported","reason":if name=="review" {"native-control-adapter-unavailable"} else {"native-tui-only"}})};
        json!({"name":name,"description":target.map(|t| format!("Open {t}")),"provenance":"codex-pinned","delivery":delivery})
    }).collect()
}

use super::prompts::{self, PromptIdentity};
use crate::{AgentContext, AgentError, AgentResult};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[derive(Clone, Debug)]
pub struct CommandRequest {
    pub workspace_root: String,
    pub driver_id: String,
    pub harness_id: String,
    pub connection_id: String,
    pub model_connection_id: Option<String>,
    pub native_account_ref: Option<String>,
    pub harness_version: Option<String>,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CommandAdapter {
    CodexPinned,
    ClaudeNative,
    LocalOnly { integration_blocked: bool },
}
#[derive(Clone, Debug)]
pub struct NativeCommand {
    pub name: String,
    pub description: Option<String>,
}
/// A live exact account and binary scope; no environment or credential getter.
pub trait CommandLease: Send + Sync {
    fn assert_current(&self) -> AgentResult<()>;
    fn scope_key(&self) -> &str;
    fn runtime_version(&self) -> Option<&str>;
    fn runtime_fingerprint(&self) -> Option<&str>;
    fn prompt_home(&self) -> Option<&std::path::Path>;
    /// Raw commands from the qualified Claude initialize response, never a route catalogue.
    fn claude_initialize(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Vec<NativeCommand>>;
    /// Native observations already keyed by the exact workspace/account generation.
    fn observed_claude(&self) -> AgentResult<Vec<NativeCommand>>;
}
pub trait CommandFacts: Send + Sync {
    /// Registry-compatible binding, qualified executable and account facts only.
    fn bind(
        &self,
        ctx: &AgentContext,
        request: &CommandRequest,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)>;
}
struct CommandCached {
    until: Instant,
    value: Value,
}
pub struct CommandService {
    facts: Arc<dyn CommandFacts>,
    cache: Mutex<HashMap<String, CommandCached>>,
}
impl CommandService {
    pub fn new(facts: Arc<dyn CommandFacts>) -> Self {
        Self {
            facts,
            cache: Mutex::new(HashMap::new()),
        }
    }
    pub fn catalog(
        &self,
        ctx: &AgentContext,
        request_lease: &dyn crate::http::RequestLease,
        input: &CommandRequest,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value> {
        request_lease.assert_current()?;
        check_command_budget(cancelled, deadline)?;
        let (adapter, lease) = match self.facts.bind(ctx, input, cancelled, deadline) {
            Ok(value) => value,
            Err(error) => {
                check_command_budget(cancelled, deadline)?;
                let reason = if matches!(
                    error.code.as_str(),
                    "unknown-harness" | "driver-harness-binding-mismatch" | "binding-unavailable"
                ) {
                    error.code
                } else {
                    "native-command-discovery-unavailable".into()
                };
                return Ok(unavailable_catalog(input, &reason));
            }
        };
        request_lease.assert_current()?;
        lease.assert_current()?;
        let identity = command_identity(input, lease.as_ref());
        let key = lease.scope_key().to_string();
        if key.is_empty() {
            return Err(command_error("command-binding-unavailable"));
        }
        let cached = self
            .cache
            .lock()
            .map_err(|_| command_error("native-command-discovery-unavailable"))?
            .get(&key)
            .filter(|v| v.until > Instant::now())
            .map(|v| v.value.clone());
        let mut value = if let Some(value) = cached {
            value
        } else {
            request_lease.assert_current()?;
            let answer = match adapter {
                CommandAdapter::CodexPinned => {
                    let runtime = lease.runtime_version();
                    let fingerprint = lease.runtime_fingerprint();
                    if runtime.is_none()
                        || fingerprint.is_none()
                        || input
                            .harness_version
                            .as_deref()
                            .is_some_and(|v| Some(v) != runtime)
                    {
                        catalog_value(
                            input,
                            &identity,
                            local_commands(),
                            vec!["codex-runtime-source-unverified".into()],
                            "codevalanche-local",
                            None,
                            &ctx.now,
                        )
                    } else if runtime != Some(codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_VERSION) {
                        let mut rows = local_commands();
                        rows.push(json!({"name":"compact","description":"Compact the current native session","provenance":"codevalanche-local","delivery":{"kind":"native"}}));
                        catalog_value(
                            input,
                            &identity,
                            rows,
                            vec![
                                "native-command-version-unreviewed".into(),
                                "native-compaction-protocol-v1".into(),
                            ],
                            "codevalanche-local",
                            None,
                            &ctx.now,
                        )
                    } else {
                        let (custom, mut limits) = if let Some(home) = lease.prompt_home() {
                            prompts::list_custom_prompts(&prompt_identity(input), home, &key)
                                .map_err(command_error)?
                        } else {
                            (Vec::new(), vec!["custom-prompt-account-unavailable".into()])
                        };
                        let mut rows = codex_pinned_commands();
                        rows.extend(custom);
                        limits.insert(0, "native-tui-actions-require-explicit-adapters".into());
                        catalog_value(input,&identity,rows,limits,"codex-pinned",Some("https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/slash_command.rs"),&ctx.now)
                    }
                }
                CommandAdapter::ClaudeNative => {
                    match lease.claude_initialize(cancelled, deadline) {
                        Ok(rows) if !rows.is_empty() && native_rows(rows.clone()).is_some() => {
                            catalog_value(
                                input,
                                &identity,
                                native_rows(rows).unwrap(),
                                Vec::new(),
                                "claude-native",
                                Some("claude-control-initialize"),
                                &ctx.now,
                            )
                        }
                        Err(e) => catalog_value(
                            input,
                            &identity,
                            local_commands(),
                            vec![
                                if matches!(
                                    e.code.as_str(),
                                    "credential-authority-unavailable"
                                        | "native-account-unavailable"
                                        | "exact-native-account-unavailable"
                                        | "native-metadata-launch-unavailable"
                                        | "native-command-discovery-cancelled"
                                        | "native-command-metadata-unavailable"
                                ) {
                                    e.code
                                } else {
                                    "native-command-discovery-unavailable".into()
                                },
                                "native-command-metadata-unavailable".into(),
                            ],
                            "codevalanche-local",
                            None,
                            &ctx.now,
                        ),
                        _ => catalog_value(
                            input,
                            &identity,
                            local_commands(),
                            vec!["native-command-metadata-unavailable".into()],
                            "codevalanche-local",
                            None,
                            &ctx.now,
                        ),
                    }
                }
                CommandAdapter::LocalOnly {
                    integration_blocked,
                } => catalog_value(
                    input,
                    &identity,
                    local_commands(),
                    vec![if integration_blocked {
                        "harness-integration-blocked"
                    } else {
                        "native-command-list-adapter-unavailable"
                    }
                    .into()],
                    "codevalanche-local",
                    None,
                    &ctx.now,
                ),
            };
            request_lease.assert_current()?;
            lease.assert_current()?;
            check_command_budget(cancelled, deadline)?;
            let (current_adapter, current) = self.facts.bind(ctx, input, cancelled, deadline)?;
            current.assert_current()?;
            if current_adapter != adapter || current.scope_key() != key {
                return Err(command_error("command-binding-changed"));
            }
            let ttl = if answer["provenance"]["kind"] == "codevalanche-local" {
                1
            } else {
                30
            };
            let mut cache = self
                .cache
                .lock()
                .map_err(|_| command_error("native-command-discovery-unavailable"))?;
            if cache.len() >= 32 {
                if let Some(old) = cache.keys().next().cloned() {
                    cache.remove(&old);
                }
            }
            cache.insert(
                key.clone(),
                CommandCached {
                    until: Instant::now() + Duration::from_secs(ttl),
                    value: answer.clone(),
                },
            );
            answer
        };
        if adapter == CommandAdapter::ClaudeNative {
            let observed = native_rows(lease.observed_claude()?).unwrap_or_default();
            let rows = value["commands"]
                .as_array_mut()
                .ok_or_else(|| command_error("native-command-discovery-unavailable"))?;
            let mut names = rows
                .iter()
                .filter_map(|r| r["name"].as_str().map(str::to_owned))
                .collect::<std::collections::HashSet<_>>();
            for row in observed {
                if rows.len() >= 1000 {
                    break;
                }
                let name = row["name"].as_str().unwrap_or("");
                if names.insert(name.to_owned()) {
                    rows.push(row);
                }
            }
        }
        lease.assert_current()?;
        check_command_budget(cancelled, deadline)?;
        let (current_adapter, current) = self.facts.bind(ctx, input, cancelled, deadline)?;
        current.assert_current()?;
        if current_adapter != adapter || current.scope_key() != key {
            return Err(command_error("command-binding-changed"));
        }
        request_lease.assert_current()?;
        Ok(value)
    }
    pub fn expand(
        &self,
        ctx: &AgentContext,
        request_lease: &dyn crate::http::RequestLease,
        input: &CommandRequest,
        command: &str,
        source_id: &str,
        args: &str,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Value> {
        request_lease.assert_current()?;
        check_command_budget(cancelled, deadline)?;
        let (adapter, lease) = self.facts.bind(ctx, input, cancelled, deadline)?;
        if adapter != CommandAdapter::CodexPinned {
            return Err(command_error("prompt-binding-unavailable"));
        }
        lease.assert_current()?;
        let home = lease
            .prompt_home()
            .ok_or_else(|| command_error("prompt-binding-unavailable"))?;
        if lease.runtime_fingerprint().is_none() {
            return Err(command_error("prompt-binding-unavailable"));
        }
        request_lease.assert_current()?;
        let text = prompts::expand_custom_prompt(
            &prompt_identity(input),
            home,
            lease.scope_key(),
            command,
            source_id,
            args,
        )
        .map_err(command_error)?;
        lease.assert_current()?;
        check_command_budget(cancelled, deadline)?;
        let (current_adapter, current) = self.facts.bind(ctx, input, cancelled, deadline)?;
        current.assert_current()?;
        if current_adapter != adapter || current.scope_key() != lease.scope_key() {
            return Err(command_error("command-binding-changed"));
        }
        request_lease.assert_current()?;
        Ok(json!({"kind":"prompt","text":text,"identity":command_identity(input,lease.as_ref())}))
    }
}
fn command_error(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
fn check_command_budget(
    cancelled: &std::sync::atomic::AtomicBool,
    deadline: Instant,
) -> AgentResult<()> {
    if cancelled.load(std::sync::atomic::Ordering::SeqCst) || Instant::now() >= deadline {
        Err(command_error("native-command-discovery-cancelled"))
    } else {
        Ok(())
    }
}
fn prompt_identity(input: &CommandRequest) -> PromptIdentity<'_> {
    PromptIdentity {
        workspace_root: &input.workspace_root,
        driver_id: &input.driver_id,
        harness_id: &input.harness_id,
        connection_id: &input.connection_id,
        model_connection_id: input.model_connection_id.as_deref(),
        native_account_ref: input.native_account_ref.as_deref(),
        harness_version: input.harness_version.as_deref(),
    }
}
fn command_identity(input: &CommandRequest, lease: &dyn CommandLease) -> Value {
    json!({"workspaceRoot":input.workspace_root,"driverId":input.driver_id,"harnessId":input.harness_id,"connectionId":input.connection_id,"modelConnectionId":input.model_connection_id,"nativeAccountRef":input.native_account_ref,"requestedHarnessVersion":input.harness_version,"runtimeVersion":lease.runtime_version(),"runtimeFingerprint":lease.runtime_fingerprint()})
}
fn unavailable_catalog(input: &CommandRequest, reason: &str) -> Value {
    json!({"schema":"codevalanche.harness-commands@2","status":"unavailable","harnessId":input.harness_id,"connectionId":input.connection_id,"identity":{"workspaceRoot":input.workspace_root,"driverId":input.driver_id,"harnessId":input.harness_id,"connectionId":input.connection_id,"modelConnectionId":input.model_connection_id,"nativeAccountRef":input.native_account_ref,"requestedHarnessVersion":input.harness_version,"runtimeVersion":null,"runtimeFingerprint":null},"commands":[],"observedAt":null,"limitations":[reason],"provenance":{"kind":"none","source":null}})
}
fn native_rows(rows: Vec<NativeCommand>) -> Option<Vec<Value>> {
    if rows.len() > 1000 {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    let mut output = Vec::new();
    for row in rows {
        let name = row.name.strip_prefix('/').unwrap_or(&row.name);
        if name.is_empty()
            || name.chars().count() > 128
            || name
                .chars()
                .any(|c| c <= '\u{1f}' || c.is_whitespace() || c == '/' || c == '\\')
            || !seen.insert(name.to_owned())
        {
            return None;
        }
        let description = row.description.map(|s| {
            let mut units = 0;
            s.chars()
                .take_while(|c| {
                    units += c.len_utf16();
                    units <= 1000
                })
                .collect::<String>()
        });
        output.push(json!({"name":name,"description":description,"delivery":{"kind":"native"},"provenance":"claude-native"}));
    }
    Some(output)
}
fn catalog_value(
    input: &CommandRequest,
    identity: &Value,
    commands: Vec<Value>,
    limitations: Vec<String>,
    kind: &str,
    source: Option<&str>,
    now: &str,
) -> Value {
    json!({"schema":"codevalanche.harness-commands@2","status":if limitations.is_empty(){"ready"}else{"partial"},"harnessId":input.harness_id,"connectionId":input.connection_id,"identity":identity,"commands":commands,"observedAt":now,"limitations":limitations,"provenance":{"kind":kind,"source":source}})
}

/// Strict bounded POST JSON decoding before any workspace or account access.
pub fn parse_expansion_body(
    body: &[u8],
    content_length: Option<u64>,
) -> Result<Value, &'static str> {
    if content_length.is_some_and(|n| n > 65_536) {
        return Err("prompt-input-too-large");
    }
    expansion_input(body, None).map_err(|refusal| {
        if refusal["error"] == "prompt-input-too-large" {
            "prompt-input-too-large"
        } else {
            "prompt-input-invalid"
        }
    })
}
/// ECMAScript `Number(text)` for a header value; NaN when it is not a number.
fn js_number(text: &str) -> f64 {
    let text = crate::projection::js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits
                .chars()
                .fold(0.0, |value, c| value * radix as f64 + c.to_digit(radix).unwrap_or(0) as f64);
        }
    }
    match text {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
        Some(at) => (&unsigned[..at], Some(&unsigned[at + 1..])),
        None => (unsigned, None),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit());
    let exponent_ok = exponent.is_none_or(|e| {
        let e = e.strip_prefix(['+', '-']).unwrap_or(e);
        !e.is_empty() && digits(e)
    });
    if (whole.is_empty() && fraction.is_empty()) || !digits(whole) || !digits(fraction) || !exponent_ok
    {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}
/// The incumbent POST reader (`harness-commands/route.ts` `expandPrompt`):
/// `Number(content-length) > 65536` is too large; the body, at most 65536
/// bytes, is decoded as WHATWG UTF-8 (BOM dropped, invalid sequences
/// replaced) and `JSON.parse`d; a falsy or non-object value is invalid;
/// then the strict zod schema, whose refusal carries the issues. The error
/// is the exact refusal body.
pub fn expansion_input(body: &[u8], content_length: Option<&str>) -> Result<Value, Value> {
    if content_length.is_some_and(|value| js_number(value) > 65_536.0) {
        return Err(json!({"error":"prompt-input-too-large"}));
    }
    let invalid = || json!({"error":"prompt-input-invalid"});
    if body.len() > 65_536 {
        return Err(invalid());
    }
    let text = String::from_utf8_lossy(body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let value: Value = serde_json::from_str(text).map_err(|_| invalid())?;
    if !value.is_object() {
        return Err(invalid());
    }
    use super::route_input::{parse_strings, refusal, StringField};
    let required = StringField::required;
    parse_strings(
        &value,
        &[
            required("workspaceRoot"),
            required("driverId"),
            required("harnessId"),
            required("connectionId"),
            required("command"),
            required("sourceId"),
            required("arguments"),
            required("modelConnectionId").nullish(),
            required("nativeAccountRef").nullish(),
            required("harnessVersion").nullish(),
        ],
        true,
    )
    .map_err(|issues| refusal("prompt-input-invalid", issues))?;
    Ok(value)
}

/// Native registry compatibility and run-observed metadata, supplied separately
/// from command construction so the service retains catalog ownership.
pub trait CommandRegistryFacts: Send + Sync {
    fn adapter(&self, ctx: &AgentContext, input: &CommandRequest) -> AgentResult<CommandAdapter>;
    fn observed_claude(
        &self,
        ctx: &AgentContext,
        input: &CommandRequest,
        scope_key: &str,
    ) -> AgentResult<Vec<NativeCommand>>;
}
pub struct NativeCommandFacts {
    pub fn2: Arc<crate::fn2_adapter::Fn2AiPort>,
    pub registry: Arc<dyn CommandRegistryFacts>,
    pub supervisor_helper: std::path::PathBuf,
}
struct NativeCommandLease {
    program: crate::fn2_adapter::MetadataProgramLease,
    input: CommandRequest,
    identity: Value,
    scope: String,
    fingerprint: String,
    version: Option<String>,
    home: Option<PathBuf>,
    helper: PathBuf,
    ctx: AgentContext,
    registry: Arc<dyn CommandRegistryFacts>,
    adapter: CommandAdapter,
}
impl CommandLease for NativeCommandLease {
    fn assert_current(&self) -> AgentResult<()> {
        self.program.assert_current()?;
        if self.program.command_runtime_fingerprint()? != self.fingerprint {
            return Err(command_error("command-binding-changed"));
        }
        let (scope, home) = match self.adapter {
            CommandAdapter::CodexPinned => self.program.codex_command_scope(&self.identity)?,
            CommandAdapter::ClaudeNative => {
                (self.program.claude_command_scope(&self.identity)?, None)
            }
            _ => return Err(command_error("command-binding-unavailable")),
        };
        if scope != self.scope || home != self.home {
            return Err(command_error("command-binding-changed"));
        }
        Ok(())
    }
    fn scope_key(&self) -> &str {
        &self.scope
    }
    fn runtime_version(&self) -> Option<&str> {
        self.version.as_deref()
    }
    fn runtime_fingerprint(&self) -> Option<&str> {
        Some(&self.fingerprint)
    }
    fn prompt_home(&self) -> Option<&std::path::Path> {
        self.home.as_deref()
    }
    fn claude_initialize(
        &self,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Vec<NativeCommand>> {
        if self.adapter != CommandAdapter::ClaudeNative {
            return Err(command_error("native-command-metadata-unavailable"));
        }
        self.assert_current()?;
        let response =
            self.program
                .claude_initialize_metadata(self.helper.clone(), cancelled, deadline)?;
        let rows = response["commands"]
            .as_array()
            .ok_or_else(|| command_error("native-command-metadata-unavailable"))?;
        let mut commands = Vec::new();
        for row in rows {
            if let Some(name) = row.as_str() {
                commands.push(NativeCommand {
                    name: name.into(),
                    description: None,
                });
            } else if let Some(name) = row["name"].as_str() {
                commands.push(NativeCommand {
                    name: name.into(),
                    description: row["description"].as_str().map(str::to_owned),
                });
            } else {
                return Err(command_error("native-command-metadata-unavailable"));
            }
        }
        self.assert_current()?;
        Ok(commands)
    }
    fn observed_claude(&self) -> AgentResult<Vec<NativeCommand>> {
        self.assert_current()?;
        self.registry
            .observed_claude(&self.ctx, &self.input, &self.scope)
    }
}
struct LocalCommandLease {
    scope: String,
    registry: Arc<dyn CommandRegistryFacts>,
    ctx: AgentContext,
    input: CommandRequest,
    adapter: CommandAdapter,
}
impl CommandLease for LocalCommandLease {
    fn assert_current(&self) -> AgentResult<()> {
        if self.registry.adapter(&self.ctx, &self.input)? == self.adapter {
            Ok(())
        } else {
            Err(command_error("command-binding-changed"))
        }
    }
    fn scope_key(&self) -> &str {
        &self.scope
    }
    fn runtime_version(&self) -> Option<&str> {
        None
    }
    fn runtime_fingerprint(&self) -> Option<&str> {
        None
    }
    fn prompt_home(&self) -> Option<&std::path::Path> {
        None
    }
    fn claude_initialize(
        &self,
        _: &std::sync::atomic::AtomicBool,
        _: Instant,
    ) -> AgentResult<Vec<NativeCommand>> {
        Err(command_error("native-command-metadata-unavailable"))
    }
    fn observed_claude(&self) -> AgentResult<Vec<NativeCommand>> {
        Err(command_error("native-command-metadata-unavailable"))
    }
}
impl CommandFacts for NativeCommandFacts {
    fn bind(
        &self,
        ctx: &AgentContext,
        input: &CommandRequest,
        cancelled: &std::sync::atomic::AtomicBool,
        deadline: Instant,
    ) -> AgentResult<(CommandAdapter, Arc<dyn CommandLease>)> {
        use sha2::{Digest, Sha256};
        check_command_budget(cancelled, deadline)?;
        let adapter = self.registry.adapter(ctx, input)?;
        if matches!(adapter, CommandAdapter::LocalOnly { .. }) {
            let identity = json!({"workspaceRoot":input.workspace_root,"driverId":input.driver_id,"harnessId":input.harness_id,"connectionId":input.connection_id,"modelConnectionId":input.model_connection_id,"nativeAccountRef":input.native_account_ref,"requestedHarnessVersion":input.harness_version,"runtimeVersion":null,"runtimeFingerprint":null});
            let scope = format!(
                "{:x}",
                Sha256::digest(
                    codevalanche_projects::fs::json_stringify(&identity, false).as_bytes()
                )
            );
            return Ok((
                adapter,
                Arc::new(LocalCommandLease {
                    scope,
                    registry: self.registry.clone(),
                    ctx: ctx.clone(),
                    input: input.clone(),
                    adapter,
                }),
            ));
        }
        let program = self
            .fn2
            .metadata_program(&crate::fn2_adapter::ProgramMetadataQuery {
                connection_id: input.connection_id.clone(),
                driver_id: input.driver_id.clone(),
                harness_id: input.harness_id.clone(),
                workspace: PathBuf::from(&input.workspace_root),
                native_account_ref: input.native_account_ref.clone(),
            })?;
        let fingerprint = program.command_runtime_fingerprint()?;
        let version = program.runtime_version().map(str::to_owned);
        let identity = json!({"workspaceRoot":input.workspace_root,"driverId":input.driver_id,"harnessId":input.harness_id,"connectionId":input.connection_id,"modelConnectionId":input.model_connection_id,"nativeAccountRef":input.native_account_ref,"requestedHarnessVersion":input.harness_version,"runtimeVersion":version,"runtimeFingerprint":fingerprint});
        let (scope, home) = if adapter == CommandAdapter::CodexPinned {
            program.codex_command_scope(&identity)?
        } else {
            (program.claude_command_scope(&identity)?, None)
        };
        let lease = NativeCommandLease {
            program,
            input: input.clone(),
            identity,
            scope,
            fingerprint,
            version,
            home,
            helper: self.supervisor_helper.clone(),
            ctx: ctx.clone(),
            registry: self.registry.clone(),
            adapter,
        };
        lease.assert_current()?;
        Ok((adapter, Arc::new(lease)))
    }
}
