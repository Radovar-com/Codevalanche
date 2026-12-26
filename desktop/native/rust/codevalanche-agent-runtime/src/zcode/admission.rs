//! The admission half of `zcodeCliExternalAgentProvider.ts`: every check that
//! runs before ZCode starts, in Node's order, with Node's codes and sentences.
use crate::ports::QualifiedProgram;
use super::program::ZCodeProgram;
use std::sync::Arc;
use super::{contract, install::Installation, session};
use crate::provider_routes::env::Env;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// A refusal: Node's `fail(code, message)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: String,
    pub message: String,
}
fn refuse(code: &str, message: &str) -> Refusal {
    Refusal { code: code.into(), message: message.into() }
}

/// A native observation held only for the lifetime of this run.
pub struct ConfirmedRun {
    model: contract::ConfirmedModel,
    pub(super) program: ZCodeProgram,
}

impl Admitted {
    pub fn context_window(&self) -> Option<u64> {
        match self.extra_model() {
            Some(model) if model.native_id == self.model_id => Some(model.context_window),
            Some(_) => None,
            None => contract::context_window(&self.model_id),
        }
    }

    pub(crate) fn catalog_current(&self) -> bool {
        self.extra.as_ref().is_none_or(|run| run.program.assert_current().is_ok())
    }

    pub(crate) fn same_catalog_session(&self, next: &Self, session_id: &str) -> bool {
        self.extra.is_some() && self.extra_model() == next.extra_model()
            && self.model_id == next.model_id && self.reasoning_level == next.reasoning_level
            && self.mode == next.mode && self.connection_id == next.connection_id
            && self.home == next.home && self.binding == next.binding
            && next.session_id.as_deref() == Some(session_id)
            && self.installation.runtime == next.installation.runtime
            && self.installation.bundle_path == next.installation.bundle_path
            && self.installation.provider_config_path == next.installation.provider_config_path
            && self.installation.builtin_provider_config_path == next.installation.builtin_provider_config_path
            && self.catalog_current() && next.catalog_current()
    }

    /// The installed ZCode carries the Coding Plan's list itself.
    pub(crate) fn listed(&self) -> bool {
        contract::lists_models(&self.installation.version)
    }

    pub(crate) fn extra_model(&self) -> Option<&contract::ConfirmedModel> {
        self.extra.as_ref().map(|extra| &extra.model)
    }
}

/// One run admitted. The Coding Plan credential lives here only for the run
/// (it is written into the run's own home and removed after).
#[derive(Clone)]
pub struct Admitted {
    pub run_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub connection_id: String,
    pub cwd: PathBuf,
    pub user_data: PathBuf,
    pub installation: Installation,
    pub key: String,
    /// Exact native spelling from the built-in contract or this run's probe.
    pub model_id: String,
    pub extra: Option<Arc<ConfirmedRun>>,
    /// `Err` is the message Node's variant resolution throws (the run fails `zcode_native_failed`).
    pub reasoning_level: Result<&'static str, String>,
    /// `None`: "Harness default" sends no mode.
    pub mode: Option<String>,
    pub home: PathBuf,
    pub binding: String,
    /// The conversation's stored ZCode session, if any.
    pub session_id: Option<String>,
    /// The app-server's whole environment (`ZCODE_*` storage included).
    pub environment: Env,
}
impl std::fmt::Debug for Admitted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Admitted").field("run_id", &self.run_id).field("model_id", &self.model_id).finish_non_exhaustive()
    }
}

pub struct Request<'a> {
    /// `request.input`.
    pub input: &'a Value,
    /// `request.policyContext`.
    pub policy_context: &'a Value,
    pub run_id: Option<&'a str>,
    /// The run's execution folder.
    pub workspace: &'a Path,
    /// The environment the app runs in.
    pub env: &'a Env,
}

/// `deriveCodevalancheProviderInstance({driverId:"zai-plan", binding:{kind:"account", accountRef:null}})`.
pub fn expected_connection_id() -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(b"creator-provider-connection/v1 zai-plan unnamed ");
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..32].to_owned()
}

fn same_path(left: &str, right: &Path) -> bool {
    let (left, right) = (session::resolve(Path::new(left)), session::resolve(right));
    if cfg!(windows) {
        left.to_lowercase() == right.to_lowercase()
    } else {
        left == right
    }
}

/// Runs Node's checks. `inspect` and `read_key` are the two doors that touch the
/// machine (the installation and the credential file).
pub fn admit(request: &Request, inspect: &dyn Fn() -> Installation, read_key: &dyn Fn(&Path) -> Result<String, String>) -> Result<Admitted, Refusal> {
    admit_with_catalog(request, inspect, read_key, None)
}

type Confirm<'a> = dyn Fn(&Installation, &str) -> Option<contract::ConfirmedModel> + 'a;

fn unsupported() -> Refusal {
    refuse("zcode_native_model_unsupported", "ZCode requires an exact model from the selected Coding Plan catalog.")
}

pub(crate) fn admit_with_catalog(
    request: &Request,
    inspect: &dyn Fn() -> Installation,
    read_key: &dyn Fn(&Path) -> Result<String, String>,
    confirm: Option<&Confirm<'_>>,
) -> Result<Admitted, Refusal> {
    use crate::workspace::queue_transport::{classify_selection, Selection};
    let input = request.input;
    let choice = &request.policy_context["modelChoice"];
    let workspace = &request.policy_context["workspace"];
    let selected = input["selectedModelId"].as_str().filter(|s| !s.is_empty()).unwrap_or("");
    let expected = expected_connection_id();
    let selection = classify_selection(selected);
    let Selection::Qualified { driver_id, model_id } = &selection else {
        return Err(refuse("zcode_native_exact_binding_required", "ZCode requires the exact selected native Coding Plan connection, harness and model."));
    };
    if driver_id != "zai-plan"
        || choice["harnessId"] != "zcode"
        || choice["driverId"] != "zai-plan"
        || choice["modelId"] != model_id.as_str()
        || choice["connectionId"] != expected.as_str()
    {
        return Err(refuse("zcode_native_exact_binding_required", "ZCode requires the exact selected native Coding Plan connection, harness and model."));
    }
    let named = match model_id.as_str() {
        "glm-5.2" => Some("GLM-5.2"),
        "glm-5-turbo" => Some("GLM-5-Turbo"),
        _ if confirm.is_some() && selected == format!("zai-plan:{model_id}") => None,
        _ => return Err(unsupported()),
    };
    let workspace_root = input["workspaceRoot"].as_str().unwrap_or("");
    let (workspace_id, conversation_id) = (workspace["id"].as_str().filter(|s| !s.is_empty()), workspace["conversationId"].as_str().filter(|s| !s.is_empty()));
    let run_id = request.run_id.filter(|s| !s.is_empty());
    let (Some(run_id), Some(workspace_id), Some(conversation_id)) = (run_id, workspace_id, conversation_id) else {
        return Err(refuse("zcode_native_task_scope_required", "ZCode requires a registered task and workspace."));
    };
    if !crate::acp_connections::node_is_absolute(workspace_root) {
        return Err(refuse("zcode_native_task_scope_required", "ZCode requires a registered task and workspace."));
    }
    if input["prompt"].as_str().is_none_or(|p| p.trim().is_empty()) {
        return Err(refuse("zcode_native_prompt_required", "ZCode received a turn with no words."));
    }
    if let Some(root) = workspace["rootRef"].as_str().and_then(|r| r.strip_prefix("local:")) {
        if !same_path(root, Path::new(workspace_root)) {
            return Err(refuse("zcode_native_workspace_mismatch", "The requested directory does not match this task's registered workspace."));
        }
    }
    let permission = &input["nativePermission"];
    let native_mode = permission["native"]["mode"].as_str();
    let truthy = |v: &Value| !matches!(v, Value::Null | Value::Bool(false)) && v.as_str().is_none_or(|s| !s.is_empty());
    if truthy(permission) {
        let valid = permission["contractId"] == "zcode"
            && permission["value"].as_str() == native_mode
            && native_mode.is_some_and(|m| contract::NATIVE_MODES.contains(&m) || m == contract::HARNESS_DEFAULT_PERMISSION);
        if !valid {
            return Err(refuse("zcode_native_permission_invalid", "The selected permission is not a native ZCode mode."));
        }
    }
    // "Harness default" sends no mode at all; ZCode keeps its own, as in a terminal.
    let mode = native_mode.filter(|m| *m != contract::HARNESS_DEFAULT_PERMISSION).map(str::to_owned);
    if input["executionContext"]["additionalFolderPaths"].as_array().is_some_and(|a| !a.is_empty()) {
        return Err(refuse("zcode_native_execution_context_unsupported", "This native ZCode adapter does not declare extra-directory support."));
    }
    let parameter = input["nativeParameter"].as_object().is_some_and(|p| {
        p.get("name").and_then(Value::as_str).is_some_and(|n| (1..=128).contains(&n.encode_utf16().count()))
            && p.get("value").and_then(Value::as_str).is_some_and(|v| (1..=256).contains(&v.encode_utf16().count()))
    });
    if parameter {
        return Err(refuse("zcode_native_parameter_unsupported", "This native ZCode runtime does not declare that parameter."));
    }
    // 1.1.37: files are delivered as paths in the prompt (`native_plans_paths.rs`), never refused.
    let installation = inspect();
    if !installation.ready {
        let reason = installation.reason.as_deref().filter(|r| !r.is_empty()).unwrap_or("not ready");
        return Err(refuse("zcode_native_unavailable", &format!("ZCode Coding Plan is unavailable: {reason}.")));
    }
    // The handshake: ZCode ships inside a desktop app that updates itself.
    if !installation.from_bundle || !contract::version_supported(&installation.version) {
        return Err(refuse("zcode_protocol_incompatible", &contract::version_refusal(&installation.version, installation.from_bundle)));
    }
    // A ZCode with its own list offers exactly what stands in it; the two names below are the 0.16 line's.
    if named.is_some() && contract::lists_models(&installation.version) {
        return Err(refuse("zcode_native_model_unsupported", "The Z.ai Coding Plan no longer offers this model. Choose another Z.ai model for this task."));
    }
    let (wire_model, extra, level) = if let Some(native) = named {
        (native.to_owned(), None, None)
    } else {
        let program = ZCodeProgram::hold(&installation, true).map_err(|_| unsupported())?;
        let model = confirm.and_then(|lookup| lookup(&installation, model_id)).ok_or_else(unsupported)?;
        let level = contract::confirmed_reasoning(&model, model_id, &input["reasoningEffort"]).ok_or_else(unsupported)?;
        program.assert_current().map_err(|_| unsupported())?;
        (model.native_id.clone(), Some(Arc::new(ConfirmedRun { model, program })), Some(level))
    };
    let key = read_key(&installation.provider_config_path).map_err(|message| refuse("zcode_native_failed", &message))?;
    if let Some(proof) = &extra {
        proof.program.assert_current().map_err(|_| unsupported())?;
    }
    let user_data = request.env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|r| crate::acp_connections::node_is_absolute(r));
    let Some(user_data) = user_data.map(PathBuf::from) else {
        return Err(refuse("zcode_native_failed", "zcode_native_user_data_required"));
    };
    let cwd = request.workspace.to_path_buf();
    let prepared = session::prepare(
        &user_data,
        &session::Scope {
            workspace_id,
            conversation_id,
            workspace_root: &cwd,
            connection_id: choice["connectionId"].as_str().unwrap_or_default(),
            bundle_path: &installation.bundle_path,
            version: &installation.version,
            key: &key,
        },
    )
    .map_err(|message| refuse("zcode_native_failed", message))?;
    let reasoning_level = match level {
        Some(value) => Ok(value),
        None => contract::variant(selected, input["reasoningEffort"].as_str()
            .filter(|e| !e.is_empty() && e.encode_utf16().count() <= 64 && *e == e.trim()))
            .map(contract::reasoning_level),
    };
    let mut environment = super::install::safe_environment(request.env);
    let home = prepared.home.to_string_lossy().into_owned();
    environment.insert("ZCODE_STORAGE_DIR".into(), home.clone());
    environment.insert("ZCODE_SESSION_DB_PATH".into(), prepared.home.join("db.sqlite").to_string_lossy().into_owned());
    environment.insert("ZCODE_DATA_BASE_DIR".into(), home);
    environment.insert("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE".into(), installation.builtin_provider_config_path.to_string_lossy().into_owned());
    environment.insert(
        "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE".into(),
        contract::personal_provider_config_path(&prepared.home).to_string_lossy().into_owned(),
    );
    Ok(Admitted {
        run_id: run_id.into(),
        workspace_id: workspace_id.into(),
        conversation_id: conversation_id.into(),
        connection_id: choice["connectionId"].as_str().unwrap_or_default().into(),
        cwd,
        user_data,
        installation,
        key,
        model_id: wire_model,
        extra,
        reasoning_level,
        mode,
        home: prepared.home,
        binding: prepared.binding,
        session_id: prepared.session_id,
        environment,
    })
}
