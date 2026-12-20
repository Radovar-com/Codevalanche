//! The admission half of `piExternalAgentProvider.ts`: every check that runs
//! before Pi starts, in Node's order, with Node's codes.
use super::bridge;
use crate::{
    acp_connections::{
        admission::{lexical, read_choice_of, SessionScope},
        environment, policy, store, tools, verify,
    },
    dedicated::{secret_values, Credentials, API_KEY_PROVIDERS},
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
    /// What runs: the person's `node` for a package script, else the stored command.
    pub command: PathBuf,
    /// The stored arguments, then `--provider <id>`: Pi's own launch, no app hook.
    pub args: Vec<String>,
    /// Files whose bytes were qualified and must be unchanged at launch.
    pub held: Vec<PathBuf>,
    pub environment: Env,
    pub cwd: PathBuf,
    pub native_provider_id: String,
    /// `None`: Pi's own default model.
    pub model_id: Option<String>,
    /// Values the run's output must never carry.
    pub secrets: Vec<String>,
    pub session: SessionScope,
    /// The conversation's stored Pi session `(sessionId, sessionFile)`, if any.
    pub stored_session: Option<(String, String)>,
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
    let accepted = read_choice_of(&request.policy_context["modelChoice"], "pi");
    let asked = read_choice_of(&raw["modelChoice"], "pi");
    let (Some(choice), Some(asked)) = (accepted, asked) else { return Err(fail("pi_model_binding_changed")) };
    if choice.value != asked.value {
        return Err(fail("pi_model_binding_changed"));
    }
    let Some(run_id) = request.run_id.filter(|r| !r.is_empty()) else { return Err(fail("pi_run_binding_required")) };
    let workspace_root = raw["workspaceRoot"].as_str().unwrap_or_default();
    match request.policy_context["workspace"]["rootRef"].as_str().and_then(|d| d.strip_prefix("local:")) {
        Some(root) if lexical(root) == lexical(workspace_root) => {}
        _ => return Err(fail("pi_workspace_binding_changed")),
    }
    if raw["prompt"].as_str().is_none_or(|p| p.trim().is_empty()) {
        return Err(fail("pi_prompt_required"));
    }
    let parameter = raw["nativeParameter"].as_object().is_some_and(|p| {
        p.get("name").and_then(Value::as_str).is_some_and(|n| (1..=128).contains(&n.encode_utf16().count()))
            && p.get("value").and_then(Value::as_str).is_some_and(|v| (1..=256).contains(&v.encode_utf16().count()))
    });
    // 1.1.37: files are delivered as paths in the prompt (`native_plans_paths.rs`), never refused.
    if !raw["reasoningEffort"].is_null()
        || parameter
        || !choice.options.is_empty()
    {
        return Err(fail("pi_option_unavailable"));
    }
    let root = request.env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|r| crate::acp_connections::node_is_absolute(r)).ok_or_else(|| fail("pi_connection_unavailable"))?;
    let user_data = PathBuf::from(root);
    let connection = store::get(&user_data, &choice.connection_id).map_err(|_| fail("pi_provider_unavailable"))?;
    let Some(connection) = connection.filter(|c| {
        c["enabledForNewRuns"] == true
            && c["state"] == "initialized"
            && c["agentId"] == "dedicated:pi"
            && c["launch"].is_object()
            && c["probe"].is_object()
            && c["launch"]["protocol"] == "pi_rpc"
            && c["launch"]["dedicatedAgent"] == "pi"
            && c["probe"]["protocol"] == "pi_rpc"
            && c["probe"]["protocolVersion"].is_null()
    }) else {
        return Err(fail("pi_connection_unavailable"));
    };
    let (launch, probe) = (&connection["launch"], &connection["probe"]);
    let native_provider = launch["nativeProviderId"].as_str().filter(|n| !n.is_empty() && *n != "unknown");
    let Some(native_provider) = native_provider.filter(|n| probe["nativeProviderId"] == *n) else {
        return Err(fail("pi_model_binding_changed"));
    };
    if probe["sessionCreated"] != true {
        return Err(fail("pi_session_not_verified"));
    }
    if probe["nativeAuthenticated"] != true {
        return Err(fail("pi_authentication_required"));
    }
    let credential_connection = launch["credentialConnectionId"].as_str().filter(|c| !c.is_empty());
    let credential_provider = launch["credentialProviderId"].as_str().filter(|c| !c.is_empty());
    let (Some(credential_connection), Some(credential_provider)) = (credential_connection, credential_provider) else {
        return Err(fail("pi_key_binding_unqualified"));
    };
    if !API_KEY_PROVIDERS.contains(&credential_provider) {
        return Err(fail("pi_key_binding_unqualified"));
    }
    let Some(lease) = credentials.lease(credential_connection, credential_provider) else {
        return Err(fail("pi_key_binding_unqualified"));
    };
    let installation = connection.get("installation").filter(|v| v.is_object());
    if !policy::installed_artifact_allowed("dedicated:pi", installation) {
        return Err(fail("pi_publisher_checksum_required"));
    }
    let stored_command = launch["command"].as_str().unwrap_or_default();
    let stored_args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
    verify::assert_executable(&user_data, stored_command, &stored_args, installation).map_err(|_| fail("pi_installation_changed"))?;
    let home = user_data.join("acp-homes").join(&choice.connection_id);
    // The desktop ships no Node: a package script runs on the person's own node.
    let mut held: Vec<PathBuf> = vec![];
    let script = installation.is_some_and(|i| matches!(i["distribution"].as_str(), Some("npx" | "user")))
        && stored_args.first().is_some_and(|a| {
            let lower = a.to_lowercase();
            [".js", ".mjs", ".cjs"].iter().any(|ext| lower.ends_with(ext))
        });
    let command = if script {
        let node = tools::user_node(request.env).ok_or_else(|| fail("pi_installation_changed"))?;
        held.push(node.clone());
        held.push(PathBuf::from(&stored_args[0]));
        node
    } else {
        let command = PathBuf::from(stored_command);
        held.push(command.clone());
        command
    };
    // Everything below is inside Node's `try`: a throw there is `pi_provider_unavailable`.
    let unavailable = |_| fail("pi_provider_unavailable");
    let mut environment = environment::dedicated_environment("pi", &home, request.env, None).map_err(unavailable)?;
    for (name, value) in &lease.environment {
        environment.insert(name.clone(), value.clone());
    }
    if raw["executionContext"]["additionalFolderPaths"].as_array().is_some_and(|a| !a.is_empty()) {
        return Err(fail("pi_option_unavailable"));
    }
    bridge::prepare_profile(&home).map_err(unavailable)?;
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
    let prepared = session.prepare_for(&user_data, "pi").map_err(|_| fail("pi_provider_unavailable"))?;
    // n10 NATIV (Pi V3 N2): an older connection's `--no-extensions` and the like
    // are verified as stored, then left out: Pi loads what its CLI loads.
    let mut args: Vec<String> = stored_args.into_iter().filter(|a| !crate::acp_setup::user_pi::RETIRED_ARGS.contains(&a.as_str())).collect();
    if policy_context["missionFullAccess"] == true && !no_approve(&args) {
        args.push("--no-approve".into());
    }
    // n10 NATIV (Pi V3): Pi runs as its CLI does; no `-e` hook gates its tools.
    args.extend(["--provider".into(), native_provider.to_owned()]);
    Ok(Admitted {
        run_id: run_id.to_owned(),
        connection_id: choice.connection_id.clone(),
        revision: connection["revision"].as_u64().unwrap_or(0),
        user_data,
        home,
        command,
        args,
        held,
        environment,
        cwd: request.workspace.to_path_buf(),
        native_provider_id: native_provider.to_owned(),
        model_id: (!choice.default_model).then(|| choice.model_id.clone()),
        secrets,
        stored_session: prepared.session_id.zip(prepared.session_file),
        session_binding: prepared.binding,
        session_home: prepared.home,
        session,
    })
}

pub(crate) fn no_approve(args: &[String]) -> bool {
    const TAKES_VALUE: [&str; 7] = ["--mode", "--provider", "--model", "-e", "--extension", "--session", "--api-key"];
    args.iter().enumerate().any(|(i, arg)| arg == "--no-approve" && (i == 0 || !TAKES_VALUE.contains(&args[i - 1].as_str())))
}
