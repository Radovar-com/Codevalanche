//! The admission half of `museExternalAgentProvider.ts`: every check that runs
//! before Muse starts, in Node's order, with Node's codes.
use crate::{
    acp_connections::{
        admission::{lexical, read_choice_of, SessionScope},
        environment, policy, store, verify,
    },
    dedicated::{secret_values, Credentials},
    provider_routes::env::Env,
};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// One run admitted. The key lives here only for the run.
#[derive(Clone)]
pub struct Admitted {
    pub run_id: String,
    pub connection_id: String,
    pub revision: u64,
    pub user_data: PathBuf,
    pub home: PathBuf,
    /// The stored launch: Muse is the publisher's own binary.
    pub command: PathBuf,
    pub args: Vec<String>,
    pub environment: Env,
    pub cwd: PathBuf,
    /// `None`: Muse's own default model.
    pub model: Option<String>,
    pub secrets: Vec<String>,
    pub session: SessionScope,
    /// The conversation's stored Muse session id, if any.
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

/// Runs Node's checks. The error is the run's failure code.
pub fn admit(request: &Request, credentials: &dyn Credentials) -> Result<Admitted, String> {
    let raw = request.input;
    let accepted = read_choice_of(&request.policy_context["modelChoice"], "muse");
    let asked = read_choice_of(&raw["modelChoice"], "muse");
    let (Some(choice), Some(asked)) = (accepted, asked) else { return Err(fail("muse_model_binding_changed")) };
    if choice.value != asked.value {
        return Err(fail("muse_model_binding_changed"));
    }
    let Some(run_id) = request.run_id.filter(|r| !r.is_empty()) else { return Err(fail("muse_run_binding_required")) };
    let workspace_root = raw["workspaceRoot"].as_str().unwrap_or_default();
    match request.policy_context["workspace"]["rootRef"].as_str().and_then(|d| d.strip_prefix("local:")) {
        Some(root) if lexical(root) == lexical(workspace_root) => {}
        _ => return Err(fail("muse_workspace_binding_changed")),
    }
    if raw["prompt"].as_str().is_none_or(|p| p.trim().is_empty()) {
        return Err(fail("muse_prompt_required"));
    }
    let parameter = raw["nativeParameter"].as_object().is_some_and(|p| {
        p.get("name").and_then(Value::as_str).is_some_and(|n| (1..=128).contains(&n.encode_utf16().count()))
            && p.get("value").and_then(Value::as_str).is_some_and(|v| (1..=256).contains(&v.encode_utf16().count()))
    });
    // 1.1.37: files are delivered as paths in the prompt (`native_plans_paths.rs`), never refused.
    if !raw["reasoningEffort"].is_null() || parameter || !choice.options.is_empty() {
        return Err(fail("muse_option_unavailable"));
    }
    let root = request.env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|r| crate::acp_connections::node_is_absolute(r)).ok_or_else(|| fail("muse_connection_unavailable"))?;
    let user_data = PathBuf::from(root);
    let connection = store::get(&user_data, &choice.connection_id).map_err(|_| fail("muse_provider_unavailable"))?;
    let Some(connection) = connection.filter(|c| {
        c["enabledForNewRuns"] == true
            && c["state"] == "initialized"
            && c["agentId"] == "dedicated:muse"
            && c["launch"].is_object()
            && c["probe"].is_object()
            && c["launch"]["protocol"] == "muse_msp"
            && c["launch"]["dedicatedAgent"] == "muse"
            && c["probe"]["protocol"] == "muse_msp"
            && c["probe"]["protocolVersion"].is_null()
    }) else {
        return Err(fail("muse_connection_unavailable"));
    };
    let (launch, probe) = (&connection["launch"], &connection["probe"]);
    if probe["sessionCreated"] != true || probe["nativeAuthenticated"] != true {
        return Err(fail("muse_session_not_verified"));
    }
    let credential_connection = launch["credentialConnectionId"].as_str().filter(|c| !c.is_empty());
    let Some(credential_connection) = credential_connection.filter(|_| launch["credentialProviderId"] == "meta") else {
        return Err(fail("muse_key_binding_unqualified"));
    };
    let Some(lease) = credentials.lease(credential_connection, "meta") else { return Err(fail("muse_key_binding_unqualified")) };
    let installation = connection.get("installation").filter(|v| v.is_object());
    if !policy::installed_artifact_allowed("dedicated:muse", installation) {
        return Err(fail("muse_publisher_checksum_required"));
    }
    let command = launch["command"].as_str().unwrap_or_default();
    let args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
    verify::assert_executable(&user_data, command, &args, installation).map_err(|_| fail("muse_installation_changed"))?;
    let home = user_data.join("acp-homes").join(&choice.connection_id);
    // Everything below is inside Node's `try`: a throw there is `muse_provider_unavailable`.
    let unavailable = |_| fail("muse_provider_unavailable");
    let mut environment = environment::dedicated_environment("muse", &home, request.env, None).map_err(unavailable)?;
    for (name, value) in &lease.environment {
        environment.insert(name.clone(), value.clone());
    }
    if raw["executionContext"]["additionalFolderPaths"].as_array().is_some_and(|a| !a.is_empty()) {
        return Err(fail("muse_option_unavailable"));
    }
    crate::pi::bridge::private_directory(&home).map_err(|_| fail("muse_provider_unavailable"))?;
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
    let prepared = session.prepare_for(&user_data, "muse").map_err(|_| fail("muse_provider_unavailable"))?;
    Ok(Admitted {
        run_id: run_id.to_owned(),
        connection_id: choice.connection_id.clone(),
        revision: connection["revision"].as_u64().unwrap_or(0),
        user_data,
        home,
        command: PathBuf::from(command),
        args,
        environment,
        cwd: request.workspace.to_path_buf(),
        model: (!choice.default_model).then(|| choice.model_id.clone()),
        secrets,
        stored_session: prepared.session_id,
        session_binding: prepared.binding,
        session_home: prepared.home,
        session,
    })
}
