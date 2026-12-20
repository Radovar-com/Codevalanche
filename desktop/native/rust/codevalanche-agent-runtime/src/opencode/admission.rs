//! The admission half of `opencodeExternalAgentProvider.ts`: every check that
//! runs before OpenCode starts, in Node's order, with Node's codes.
use crate::{
    acp_connections::{
        admission::{lexical, read_choice_of, SessionScope},
        environment, policy, store, verify,
    },
    dedicated::{secret_values, Credentials, API_KEY_PROVIDERS},
    provider_routes::env::Env,
};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// `serverArgs`.
pub const SERVER_ARGS: [&str; 5] = ["serve", "--hostname", "127.0.0.1", "--port", "0"];

pub(crate) const PROJECT_PERMISSION: &str = r#"{"*":"allow"}"#;

/// One run admitted. The server password lives here only for the run.
#[derive(Clone)]
pub struct Admitted {
    pub run_id: String,
    pub connection_id: String,
    pub revision: u64,
    pub user_data: PathBuf,
    pub home: PathBuf,
    /// The stored launch: OpenCode is the publisher's own binary.
    pub command: PathBuf,
    pub args: Vec<String>,
    pub environment: Env,
    pub cwd: PathBuf,
    pub native_provider_id: String,
    /// The installed OpenCode release (`/global/health` must report it).
    pub installation_version: String,
    /// The server's generated password (also in `environment`).
    pub server_password: String,
    /// `None`: OpenCode's own default model.
    pub model_id: Option<String>,
    pub secrets: Vec<String>,
    pub session: SessionScope,
    /// The conversation's stored OpenCode session id, if any.
    pub stored_session: Option<String>,
    pub session_binding: String,
    pub session_home: PathBuf,
}
impl std::fmt::Debug for Admitted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Admitted").field("run_id", &self.run_id).field("connection_id", &self.connection_id).finish_non_exhaustive()
    }
}

pub struct Request<'a> {
    pub input: &'a Value,
    pub policy_context: &'a Value,
    pub run_id: Option<&'a str>,
    /// The run's execution folder.
    pub workspace: &'a Path,
    pub env: &'a Env,
}

fn fail(code: &str) -> String {
    code.to_owned()
}

/// Runs Node's checks. The error is the run's failure code. `password` is the
/// 32 random bytes of the server password, hex (`randomBytes(32)`).
pub fn admit(request: &Request, credentials: &dyn Credentials, password: &str) -> Result<Admitted, String> {
    let raw = request.input;
    let accepted = read_choice_of(&request.policy_context["modelChoice"], "opencode");
    let asked = read_choice_of(&raw["modelChoice"], "opencode");
    let (Some(choice), Some(asked)) = (accepted, asked) else { return Err(fail("opencode_model_binding_changed")) };
    if choice.value != asked.value {
        return Err(fail("opencode_model_binding_changed"));
    }
    let workspace_root = raw["workspaceRoot"].as_str().unwrap_or_default();
    match request.policy_context["workspace"]["rootRef"].as_str().and_then(|d| d.strip_prefix("local:")) {
        Some(root) if lexical(root) == lexical(workspace_root) => {}
        _ => return Err(fail("opencode_workspace_binding_changed")),
    }
    if raw["prompt"].as_str().is_none_or(|p| p.trim().is_empty()) {
        return Err(fail("opencode_prompt_required"));
    }
    // `normalizeCodevalancheAgentExternalAgentInput` keeps only well-formed values.
    let units = |v: &Value| v.as_str().map(|s| s.encode_utf16().count());
    let reasoning = raw["reasoningEffort"].as_str().is_some_and(|s| (1..=64).contains(&s.encode_utf16().count()) && s == s.trim());
    let parameter = raw["nativeParameter"].as_object().is_some_and(|p| {
        p.get("name").and_then(units).is_some_and(|n| (1..=128).contains(&n)) && p.get("value").and_then(units).is_some_and(|v| (1..=256).contains(&v))
    });
    // 1.1.37: files are delivered as paths in the prompt (`native_plans_paths.rs`), never refused.
    let project = request.policy_context["missionFullAccess"] == true
        && crate::runtime::mission_permission("opencode").as_ref() == Some(&raw["nativePermission"]);
    if reasoning || parameter || (!raw["nativePermission"].is_null() && !project) || !choice.options.is_empty() {
        return Err(fail("opencode_option_unavailable"));
    }
    let root = request.env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|r| crate::acp_connections::node_is_absolute(r)).ok_or_else(|| fail("opencode_connection_unavailable"))?;
    let user_data = PathBuf::from(root);
    let connection = store::get(&user_data, &choice.connection_id).map_err(|_| fail("opencode_provider_unavailable"))?;
    let unavailable_connection = || fail("opencode_connection_unavailable");
    let Some(connection) = connection else { return Err(unavailable_connection()) };
    let (launch, probe) = (&connection["launch"], &connection["probe"]);
    let nobody = launch["nativeProviderId"].as_str().is_none_or(str::is_empty);
    if connection["enabledForNewRuns"] != true
        || connection["state"] != "initialized"
        || connection["agentId"] != "dedicated:opencode"
        || !launch.is_object()
        || launch["protocol"] != "opencode_http"
        || launch["dedicatedAgent"] != "opencode"
        || nobody
        || !probe.is_object()
        || probe["protocol"] != "opencode_http"
        || !probe["protocolVersion"].is_null()
        || probe["sessionCreated"] != true
        || probe["nativeAuthenticated"] != true
    {
        return Err(unavailable_connection());
    }
    let provider = launch["nativeProviderId"].as_str().unwrap_or_default().to_owned();
    let probe_provider_differs = probe.get("nativeProviderId").is_some_and(|p| *p != provider.as_str());
    let args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
    let expected: Vec<String> = SERVER_ARGS.iter().map(|a| (*a).to_owned()).collect();
    if probe_provider_differs || launch["args"].as_array().is_none_or(|a| a.len() != args.len()) || args != expected {
        return Err(fail("opencode_model_binding_changed"));
    }
    match launch["environment"].as_object() {
        None => return Err(fail("opencode_provider_unavailable")),
        Some(environment) if !environment.is_empty() => return Err(fail("opencode_model_binding_changed")),
        Some(_) => {}
    }
    // `codevalancheAcpCredentialBindingAvailable`: no key binding, or a lease the owner grants.
    let credential_connection = launch["credentialConnectionId"].as_str().filter(|c| !c.is_empty());
    let lease = match (&launch["credentialConnectionId"], credential_connection) {
        (Value::Null, _) => None,
        (_, Some(connection_id)) => {
            let provider_id = launch["credentialProviderId"].as_str().filter(|p| API_KEY_PROVIDERS.contains(p));
            match provider_id.and_then(|p| credentials.lease(connection_id, p)) {
                Some(lease) => Some(lease),
                None => return Err(fail("acp_key_binding_unqualified")),
            }
        }
        _ => return Err(fail("acp_key_binding_unqualified")),
    };
    let installation = connection.get("installation").filter(|v| v.is_object());
    if !policy::installed_artifact_allowed("dedicated:opencode", installation) {
        return Err(fail("opencode_publisher_checksum_required"));
    }
    let command = launch["command"].as_str().unwrap_or_default();
    verify::assert_executable(&user_data, command, &args, installation).map_err(|_| fail("opencode_installation_changed"))?;
    let home = user_data.join("acp-homes").join(&choice.connection_id);
    // Everything below is inside Node's `try`: a throw there is `opencode_provider_unavailable`.
    let unavailable = |_| fail("opencode_provider_unavailable");
    if let Some(provider_id) = lease.as_ref().and(launch["credentialProviderId"].as_str()) {
        // `codevalancheDedicatedNativeProviderId`: the key's provider names the native one.
        let native = match provider_id {
            "gemini" => "google",
            "grok" => "xai",
            "moonshot" => "moonshotai",
            other => other,
        };
        if provider != native {
            return Err(fail("opencode_provider_unavailable"));
        }
    }
    let mut environment = environment::dedicated_environment_for("opencode", &home, request.env, Some(&provider), lease.is_some()).map_err(unavailable)?;
    if let Some(lease) = &lease {
        for (name, value) in &lease.environment {
            environment.insert(name.clone(), value.clone());
        }
    }
    if project {
        environment.insert("OPENCODE_PERMISSION".into(), PROJECT_PERMISSION.into());
    }
    environment.insert("OPENCODE_SERVER_PASSWORD".into(), password.to_owned());
    if raw["executionContext"]["additionalFolderPaths"].as_array().is_some_and(|a| !a.is_empty()) {
        return Err(fail("opencode_option_unavailable"));
    }
    crate::pi::bridge::private_directory(&home).map_err(|_| fail("opencode_provider_unavailable"))?;
    let secrets = secret_values(&environment);
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let policy_context = request.policy_context;
    let session = SessionScope {
        workspace_id: text(&policy_context["workspace"]["id"]),
        conversation_id: text(&policy_context["workspace"]["conversationId"]),
        workspace_root: lexical(workspace_root),
        connection_id: choice.connection_id.clone(),
        actor_kind: text(&policy_context["actor"]["kind"]),
        actor_id: text(&policy_context["actor"]["id"]),
        account_id: (policy_context["session"]["signedIn"] == true).then(|| policy_context["session"]["accountId"].as_str().map(str::to_owned)).flatten(),
    };
    let prepared = session.prepare_for(&user_data, "opencode").map_err(|_| fail("opencode_provider_unavailable"))?;
    Ok(Admitted {
        run_id: request.run_id.unwrap_or_default().to_owned(),
        connection_id: choice.connection_id.clone(),
        revision: connection["revision"].as_u64().unwrap_or(0),
        user_data,
        home,
        command: PathBuf::from(command),
        args,
        environment,
        cwd: request.workspace.to_path_buf(),
        native_provider_id: provider,
        installation_version: installation.and_then(|i| i["version"].as_str()).unwrap_or_default().to_owned(),
        server_password: password.to_owned(),
        model_id: (!choice.default_model).then(|| choice.model_id.clone()),
        secrets,
        stored_session: prepared.session_id,
        session_binding: prepared.binding,
        session_home: prepared.home,
        session,
    })
}
