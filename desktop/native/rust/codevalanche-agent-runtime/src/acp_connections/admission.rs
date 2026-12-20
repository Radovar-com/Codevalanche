//! The admission half of `acpExternalAgentProvider.ts`: every check that runs
//! before a process starts, in Node's order and with Node's codes.
use super::{environment, policy, session, store, tools, verify};
use crate::provider_routes::env::Env;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// A connection admitted for one run. Holds no secret: a managed key binding
/// is refused (`acp_key_binding_unqualified`) until the lease owner lands.
#[derive(Clone, Debug)]
pub struct Admitted {
    pub connection_id: String,
    pub agent_id: String,
    pub revision: u64,
    pub user_data: PathBuf,
    /// What runs: the stored command, or the person's `node` for a package script.
    pub command: PathBuf,
    /// The stored arguments (the package script first for a node-run package).
    pub args: Vec<String>,
    /// Files whose bytes were qualified and must be unchanged at launch.
    pub held: Vec<PathBuf>,
    pub environment: Env,
    pub cwd: PathBuf,
    pub grok_own_key: bool,
    pub credential_provider_id: Option<String>,
    pub authenticated_method_id: Option<String>,
    /// The probe's reported authentication methods (the setup-time observation).
    pub probe_auth_methods: Vec<policy::AuthMethod>,
    /// Whether the connection's observed ACP initialize response accepts images as prompt content.
    pub probe_accepts_images: bool,
    /// `None`: the agent's default model.
    pub model_id: Option<String>,
    pub mode_id: Option<String>,
    pub cursor: bool,
    pub session: Option<SessionScope>,
}
/// What names the conversation's native session (`prepareCodevalancheDedicatedSession`'s
/// scope). The record is read by the actor, and only when the agent advertises `loadSession`.
#[derive(Clone, Debug)]
pub struct SessionScope {
    pub workspace_id: String,
    pub conversation_id: String,
    pub workspace_root: PathBuf,
    pub connection_id: String,
    pub actor_kind: String,
    pub actor_id: String,
    pub account_id: Option<String>,
}
impl SessionScope {
    pub fn prepare(&self, user_data: &Path) -> Result<session::Prepared, &'static str> {
        self.prepare_for(user_data, "acp")
    }
    /// The same record for a dedicated harness's driver (`pi`, `opencode`, `muse`).
    pub fn prepare_for(&self, user_data: &Path, driver: &str) -> Result<session::Prepared, &'static str> {
        session::prepare_for(
            user_data,
            &session::Scope {
                workspace_id: &self.workspace_id,
                conversation_id: &self.conversation_id,
                workspace_root: &self.workspace_root,
                connection_id: &self.connection_id,
                actor_kind: &self.actor_kind,
                actor_id: &self.actor_id,
                account_id: self.account_id.as_deref(),
            },
            driver,
        )
    }
}

/// The facts of one run request the admission reads.
pub struct Request<'a> {
    /// `request.input`.
    pub input: &'a Value,
    /// `request.policyContext`.
    pub policy_context: &'a Value,
    /// The run's workspace folder (the execution context's root).
    pub workspace: &'a Path,
    /// The environment the app runs in (`input.env`): user data dir, PATH, ...
    pub env: &'a Env,
    pub platform: &'a str,
}

/// `readCodevalancheRunModelChoice` for a value that must resolve.
#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub value: Value,
    pub connection_id: String,
    pub default_model: bool,
    pub model_id: String,
    pub options: Map<String, Value>,
}
fn reference(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let n = text.encode_utf16().count();
    (n > 0 && n <= 128 && text == text.trim()).then_some(text)
}
pub fn read_choice(value: &Value) -> Option<Choice> {
    read_choice_of(value, "acp")
}
/// The same read for a dedicated harness whose driver and harness id are one word
/// (`opencode`, `pi`, `muse`).
pub fn read_choice_of(value: &Value, driver: &str) -> Option<Choice> {
    let map = value.as_object()?;
    if map.get("kind").and_then(Value::as_str) == Some("agent_default") {
        const FIELDS: [&str; 8] = [
            "kind",
            "connectionId",
            "driverId",
            "harnessId",
            "harnessConnectionId",
            "nativeDefaultRef",
            "configurationRevision",
            "options",
        ];
        if !map.keys().all(|k| FIELDS.contains(&k.as_str())) {
            return None;
        }
        let connection = reference(&map["connectionId"])?;
        if map.get("driverId") != Some(&Value::from(driver))
            || map.get("harnessId") != Some(&Value::from(driver))
        {
            return None;
        }
        if map
            .get("nativeDefaultRef")
            .is_some_and(|v| reference(v).is_none())
            || map
                .get("harnessConnectionId")
                .is_some_and(|v| v != &map["connectionId"])
            || map
                .get("configurationRevision")
                .is_some_and(|v| v.as_u64().is_none_or(|n| n == 0))
            || map.get("options").is_some_and(|v| !v.is_object())
        {
            return None;
        }
        let options = map
            .get("options")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut canonical = Map::new();
        for key in ["kind", "connectionId", "driverId", "harnessId"] {
            canonical.insert(key.into(), map[key].clone());
        }
        if let Some(options) = map.get("options") {
            canonical.insert("options".into(), options.clone());
        }
        return Some(Choice {
            value: Value::Object(canonical),
            connection_id: connection.into(),
            default_model: true,
            model_id: String::new(),
            options,
        });
    }
    const EXACT: [&str; 6] = [
        "connectionId",
        "driverId",
        "modelId",
        "harnessId",
        "harnessConnectionId",
        "options",
    ];
    if !map.keys().all(|k| EXACT.contains(&k.as_str())) {
        return None;
    }
    let len = |v: &Value, max: usize| {
        v.as_str()
            .filter(|t| (1..=max).contains(&t.encode_utf16().count()))
            .map(str::to_owned)
    };
    let connection = len(&map["connectionId"], 128)?;
    let model = len(&map["modelId"], 256)?;
    if map.get("driverId") != Some(&Value::from(driver))
        || map.get("harnessId") != Some(&Value::from(driver))
    {
        return None;
    }
    if map
        .get("harnessConnectionId")
        .is_some_and(|v| len(v, 128).is_none())
        || map.get("options").is_some_and(|v| !v.is_object())
    {
        return None;
    }
    let lower = model.trim().to_lowercase();
    if lower == "auto" || lower == "codevalanche-auto" || policy::harness_default(&model) {
        return None;
    }
    let options = map
        .get("options")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    Some(Choice {
        value: value.clone(),
        connection_id: connection,
        default_model: false,
        model_id: model,
        options,
    })
}

fn fail(code: &str) -> String {
    code.to_owned()
}
pub(crate) fn lexical(path: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for component in Path::new(path).components() {
        match component {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Runs the checks. The error is the run's failure code.
pub fn admit(request: &Request) -> Result<Admitted, String> {
    let raw = request.input;
    let accepted = read_choice(&request.policy_context["modelChoice"]);
    let asked = read_choice(&raw["modelChoice"]);
    let (Some(accepted), Some(asked)) = (accepted, asked) else {
        return Err(fail("acp_model_binding_changed"));
    };
    if accepted.value != asked.value {
        return Err(fail("acp_model_binding_changed"));
    }
    let choice = accepted;
    let workspace_root = raw["workspaceRoot"].as_str().unwrap_or_default();
    let declared = request.policy_context["workspace"]["rootRef"].as_str();
    match declared.and_then(|d| d.strip_prefix("local:")) {
        Some(root) if lexical(root) == lexical(workspace_root) => {}
        _ => return Err(fail("acp_workspace_binding_changed")),
    }
    if raw["prompt"].as_str().is_none_or(|p| p.trim().is_empty()) {
        return Err(fail("acp_prompt_required"));
    }
    // 1.1.37: files are delivered as paths in the prompt (`native_plans_paths.rs`), never refused.
    let effort = raw["reasoningEffort"]
        .as_str()
        .is_some_and(|e| !e.is_empty() && e.encode_utf16().count() <= 64 && e == e.trim());
    let parameter = raw["nativeParameter"].as_object().is_some_and(|p| {
        p.get("name")
            .and_then(Value::as_str)
            .is_some_and(|n| (1..=128).contains(&n.encode_utf16().count()))
            && p.get("value")
                .and_then(Value::as_str)
                .is_some_and(|v| (1..=256).contains(&v.encode_utf16().count()))
    });
    if effort || parameter {
        return Err(fail("acp_option_unavailable"));
    }
    let root = request
        .env
        .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .filter(|r| super::node_is_absolute(r))
        .ok_or_else(|| fail("acp_connection_unavailable"))?;
    let user_data = PathBuf::from(root);
    // A store that cannot be read is an error, not "no connection".
    let connection = store::get(&user_data, &choice.connection_id)
        .map_err(|_| fail("acp_provider_unavailable"))?;
    let Some(connection) = connection.filter(|c| {
        c["enabledForNewRuns"] == true
            && c["state"] == "initialized"
            && !c["launch"].is_null()
            && !c["probe"].is_null()
    }) else {
        return Err(fail("acp_connection_unavailable"));
    };
    let agent_id = connection["agentId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    // 23 Nov 2026 (Google's consumer terms, switch on): a Claude or GPT model
    // stored on an Antigravity conversation is refused; only Gemini runs.
    if codevalanche_ai_connections::antigravity_policy::antigravity_restricted(&agent_id)
        && !choice.default_model
        && !codevalanche_ai_connections::antigravity_policy::antigravity_model_allowed(Some(&choice.model_id))
    {
        return Err(fail(codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_REFUSED));
    }
    let launch = &connection["launch"];
    let probe = &connection["probe"];
    let dedicated = launch["dedicatedAgent"].as_str();
    if agent_id.starts_with("dedicated:") != dedicated.is_some()
        || dedicated.is_some_and(|d| agent_id != format!("dedicated:{d}"))
    {
        return Err(fail("acp_model_binding_changed"));
    }
    let credential_connection = launch["credentialConnectionId"].as_str();
    let credential_provider = credential_connection.and(launch["credentialProviderId"].as_str());
    let grok_own_key = agent_id == "dedicated:grok-build"
        && credential_connection.is_some()
        && credential_provider == Some("grok");
    // Managed key bindings are leased by the connections owner (L5b); none is bound here.
    if credential_connection.is_some() {
        return Err(fail("acp_key_binding_unqualified"));
    }
    let installation = connection.get("installation").filter(|v| v.is_object());
    if !policy::installed_artifact_allowed(&agent_id, installation) {
        return Err(fail("acp_publisher_checksum_required"));
    }
    if probe["sessionCreated"] != true {
        return Err(fail("acp_session_not_verified"));
    }
    let probe_methods = probe["authMethods"]
        .as_array()
        .map(|m| policy::auth_methods(m))
        .unwrap_or_default();
    let authenticated = probe["authenticatedMethodId"].as_str();
    if !policy::authentication_permitted(
        &agent_id,
        &probe_methods,
        authenticated,
        credential_provider,
    ) {
        return Err(fail("acp_authentication_required"));
    }
    if !policy::options_available(&connection, &choice.options) {
        return Err(fail("acp_option_unavailable"));
    }
    let home = user_data.join("acp-homes").join(&choice.connection_id);
    let stored_command = launch["command"].as_str().unwrap_or_default();
    let stored_args: Vec<String> = launch["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a.as_str().map(str::to_owned))
        .collect();
    // Dedicated agents are re-hashed before every launch (Node), and so is a
    // package script (`npx`/`uvx`) whose receipt pins it.
    let package_pinned = installation.is_some_and(|i| {
        (i["distribution"] == "npx" || i["distribution"] == "uvx")
            && i["executableSha256"].is_string()
    });
    if dedicated.is_some() || package_pinned {
        verify::assert_executable(&user_data, stored_command, &stored_args, installation)
            .map_err(fail)?;
    }
    let mut held: Vec<PathBuf> = vec![];
    // The desktop ships no Node: a package script runs on the person's own node.
    let script = installation.is_some_and(|i| i["distribution"] == "npx")
        && stored_args.first().is_some_and(|a| {
            let lower = a.to_lowercase();
            [".js", ".mjs", ".cjs"]
                .iter()
                .any(|ext| lower.ends_with(ext))
        });
    let command = if script {
        let node = tools::user_node(request.env).ok_or_else(|| fail("acp_installation_changed"))?;
        held.push(node.clone());
        held.push(PathBuf::from(&stored_args[0]));
        node
    } else {
        let command = PathBuf::from(stored_command);
        held.push(command.clone());
        command
    };
    // Child environment: Node's own sources are the app's environment.
    let environment = if let Some(agent) = dedicated {
        environment::dedicated_environment(
            agent,
            &home,
            request.env,
            launch["nativeProviderId"].as_str(),
        )
        .map_err(|_| fail("acp_provider_unavailable"))?
    } else {
        let overrides: Env = launch["environment"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
            .collect();
        environment::acp_environment(request.env, &home, &overrides, false)
            .map_err(|_| fail("acp_provider_unavailable"))?
    };
    let session = Some(session_scope(
        request,
        &choice.connection_id,
        workspace_root,
    ));
    Ok(Admitted {
        connection_id: choice.connection_id.clone(),
        agent_id,
        revision: connection["revision"].as_u64().unwrap_or(0),
        user_data,
        command,
        args: stored_args,
        held,
        environment,
        cwd: request.workspace.to_path_buf(),
        grok_own_key,
        credential_provider_id: credential_provider.map(str::to_owned),
        authenticated_method_id: authenticated.map(str::to_owned),
        probe_auth_methods: probe_methods,
        probe_accepts_images: probe["agentCapabilities"]["promptCapabilities"]["image"] == true,
        model_id: (!choice.default_model).then(|| choice.model_id.clone()),
        mode_id: choice
            .options
            .get("modeId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        cursor: connection["agentId"] == "dedicated:cursor",
        session,
    })
}

fn session_scope(request: &Request, connection_id: &str, workspace_root: &str) -> SessionScope {
    let policy = request.policy_context;
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    SessionScope {
        workspace_id: text(&policy["workspace"]["id"]),
        conversation_id: text(&policy["workspace"]["conversationId"]),
        workspace_root: lexical(workspace_root),
        connection_id: connection_id.to_owned(),
        actor_kind: text(&policy["actor"]["kind"]),
        actor_id: text(&policy["actor"]["id"]),
        account_id: (policy["session"]["signedIn"] == true)
            .then(|| policy["session"]["accountId"].as_str().map(str::to_owned))
            .flatten(),
    }
}
