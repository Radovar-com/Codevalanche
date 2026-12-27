//! `connectCodevalancheDesktopAcp` and `manageCodevalancheDesktopAcp`: reserve
//! once, install and initialize; a late result cannot overwrite a newer
//! configuration. Every failure is a code Node's route answers.
use super::distribution::{self, Distribution};
use crate::acp_connections::{policy, store, writer};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub type Fail = String;
pub type Env = std::collections::BTreeMap<String, String>;

/// What an install produced: the launch and the `installation` record.
pub struct Installed {
    pub command: String,
    pub args: Vec<String>,
    pub environment: Env,
    pub installation: Value,
}
/// A dedicated pin offered on this platform.
#[derive(Clone, Debug)]
pub struct Dedicated {
    pub id: String,
    pub label: String,
    /// Moves to the dedicated native protocol (`pi_rpc`, `opencode_http`, `muse_msp`).
    pub protocol: String,
}
pub struct Registry {
    pub entries: Vec<Value>,
    pub revision: String,
}

/// The doors setup goes through (`createCodevalancheDesktopAcpSetupDependencies`).
pub trait Dependencies {
    fn platform(&self) -> (&str, &str);
    fn dedicated(&self, agent_id: &str) -> Option<Dedicated>;
    fn install_dedicated(&self, agent: &Dedicated, home: &Path) -> Result<Installed, Fail>;
    fn registry(&self) -> Option<Registry>;
    fn install(&self, entry: &Value, home: &Path) -> Result<Installed, Fail>;
    fn probe(
        &self,
        launch: &Value,
        home: &Path,
        authentication: Option<(&str, &str)>,
        installation: Option<&Value>,
    ) -> Result<Value, Fail>;
}

fn code(text: &str) -> Fail {
    text.to_owned()
}
fn invalid() -> Fail {
    code("acp_request_invalid")
}
/// The route's mapping of an error to what the person sees.
pub fn public_code(error: &str, with_platform: bool) -> String {
    let allowed = {
        let body = error.strip_prefix("acp_").is_some_and(|rest| {
            !rest.is_empty()
                && rest.len() <= 80
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        });
        body || (with_platform
            && matches!(error, "platform_unsupported" | "distribution_unsupported"))
    };
    if allowed {
        error.to_owned()
    } else {
        code("acp_initialize_failed")
    }
}

#[derive(Debug)]
enum Kind {
    Registry,
    Dedicated {
        credential: Option<(String, String)>,
        native_provider: Option<String>,
    },
    Manual {
        command: String,
        args: Value,
        environment: Value,
        credential: Option<(String, String)>,
    },
}
#[derive(Debug)]
struct Request {
    request_id: String,
    agent_id: String,
    label: String,
    kind: Kind,
}
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
const PROVIDERS: [&str; 8] = [
    "anthropic",
    "openai",
    "gemini",
    "deepseek",
    "grok",
    "zai",
    "moonshot",
    "meta",
];
fn credential(value: &Value) -> Result<(String, String), Fail> {
    let map = value.as_object().ok_or_else(invalid)?;
    if !map.keys().all(|k| k == "connectionId" || k == "providerId") {
        return Err(invalid());
    }
    let id = map
        .get("connectionId")
        .filter(|v| store::instance_id(v))
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let provider = map
        .get("providerId")
        .and_then(Value::as_str)
        .filter(|p| PROVIDERS.contains(p))
        .ok_or_else(invalid)?;
    Ok((id.to_owned(), provider.to_owned()))
}
fn parse_request(input: &Value) -> Result<Request, Fail> {
    let map = input.as_object().ok_or_else(invalid)?;
    let request_id = map
        .get("requestId")
        .filter(|v| store::uuid(v))
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let agent_id = map
        .get("agentId")
        .and_then(Value::as_str)
        .filter(|a| {
            (1..=128).contains(&a.len())
                && a.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
        .ok_or_else(invalid)?
        .to_owned();
    let label = js_trim(
        map.get("label")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?,
    )
    .to_owned();
    if label.encode_utf16().count() > 256 {
        return Err(invalid());
    }
    let allowed = |keys: &[&str]| map.keys().all(|k| keys.contains(&k.as_str()));
    let kind = match map.get("kind").and_then(Value::as_str) {
        Some("registry") if allowed(&["requestId", "agentId", "label", "kind"]) => Kind::Registry,
        Some("dedicated")
            if allowed(&[
                "requestId",
                "agentId",
                "label",
                "kind",
                "credential",
                "nativeProviderId",
            ]) =>
        {
            if !["grok-build", "opencode", "pi", "muse", "kimi-code", "antigravity"].contains(&agent_id.as_str()) {
                return Err(invalid());
            }
            let native = match map.get("nativeProviderId") {
                None => None,
                Some(Value::String(p)) if p == "openai" || p == "github-copilot" => Some(p.clone()),
                _ => return Err(invalid()),
            };
            Kind::Dedicated {
                credential: map.get("credential").map(credential).transpose()?,
                native_provider: native,
            }
        }
        Some("manual")
            if allowed(&[
                "requestId",
                "agentId",
                "label",
                "kind",
                "command",
                "args",
                "environment",
                "credential",
            ]) =>
        {
            let command = map
                .get("command")
                .and_then(Value::as_str)
                .filter(|c| !c.is_empty() && crate::acp_connections::node_is_absolute(c))
                .ok_or_else(invalid)?
                .to_owned();
            let args = map
                .get("args")
                .cloned()
                .filter(store::arguments_ok)
                .ok_or_else(invalid)?;
            let environment = map
                .get("environment")
                .cloned()
                .filter(|e| {
                    store::environment_ok(e)
                        && e.as_object().is_some_and(|m| {
                            m.values()
                                .all(|v| v.as_str().is_some_and(|t| !store::credential_value(t)))
                        })
                })
                .ok_or_else(invalid)?;
            Kind::Manual {
                command,
                args,
                environment,
                credential: map.get("credential").map(credential).transpose()?,
            }
        }
        _ => return Err(invalid()),
    };
    Ok(Request {
        request_id,
        agent_id,
        label,
        kind,
    })
}

/// zod's parsed request, in its schema's key order (the fingerprint's input).
fn canonical(request: &Request) -> Value {
    let mut out = Map::new();
    out.insert("requestId".into(), request.request_id.clone().into());
    out.insert("agentId".into(), request.agent_id.clone().into());
    out.insert("label".into(), request.label.clone().into());
    let pair = |c: &(String, String)| json!({"connectionId":c.0,"providerId":c.1});
    match &request.kind {
        Kind::Registry => {
            out.insert("kind".into(), "registry".into());
        }
        Kind::Dedicated {
            credential,
            native_provider,
        } => {
            out.insert("kind".into(), "dedicated".into());
            if let Some(c) = credential {
                out.insert("credential".into(), pair(c));
            }
            if let Some(n) = native_provider {
                out.insert("nativeProviderId".into(), n.clone().into());
            }
        }
        Kind::Manual {
            command,
            args,
            environment,
            credential,
        } => {
            out.insert("kind".into(), "manual".into());
            out.insert("command".into(), command.clone().into());
            out.insert("args".into(), args.clone());
            out.insert("environment".into(), environment.clone());
            if let Some(c) = credential {
                out.insert("credential".into(), pair(c));
            }
        }
    }
    Value::Object(out)
}
fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn string_env(value: &Value) -> Env {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
        .collect()
}

/// A failure is published only if the row is still the one this action owns.
fn publish_failure(
    root: &Path,
    connection_id: &str,
    pending_revision: u64,
    pending_launch: &Value,
    failure: &str,
) {
    if let Ok(Some(current)) = store::get(root, connection_id) {
        if current["state"] == "installing"
            && (current["revision"].as_u64() == Some(pending_revision)
                || current["launch"] == *pending_launch)
        {
            let revision = current["revision"].as_u64().unwrap_or(0);
            let _ = writer::update(
                root,
                connection_id,
                revision,
                &json!({"state":"failed","error":failure}),
            );
        }
    }
}

/// POST: `connectCodevalancheDesktopAcp`.
pub fn connect(root: &Path, input: &Value, deps: &dyn Dependencies) -> Result<Value, Fail> {
    let request = parse_request(input)?;
    writer::sweep_interrupted(root);
    let (platform, arch) = deps.platform();
    let (kind_name, dedicated) = match &request.kind {
        Kind::Dedicated { .. } => ("dedicated", deps.dedicated(&request.agent_id)),
        Kind::Manual { .. } => ("manual", None),
        Kind::Registry => ("registry", None),
    };
    if kind_name == "dedicated" && dedicated.is_none() {
        return Err(code("platform_unsupported"));
    }
    if let Kind::Dedicated {
        credential,
        native_provider,
    } = &request.kind
    {
        let provider = credential.as_ref().map(|c| c.1.as_str());
        let forbidden = match request.agent_id.as_str() {
            "kimi-code" | "antigravity" => credential.is_some() || native_provider.is_some(),
            "grok-build" => native_provider.is_some() || provider.is_some_and(|p| p != "grok"),
            "pi" | "muse" => {
                credential.is_none() || (request.agent_id == "muse" && provider != Some("meta"))
            }
            "opencode" => credential.is_none() && native_provider.is_none(),
            _ => false,
        } || (credential.is_some() && native_provider.is_some());
        if forbidden {
            return Err(code("acp_auth_method_forbidden"));
        }
    }
    let mut entry: Option<Value> = None;
    let mut registry_revision: Option<String> = None;
    match &request.kind {
        Kind::Registry => {
            if distribution::dedicated_integration(&request.agent_id).is_some() {
                return Err(code("acp_dedicated_integration_required"));
            }
            let registry = deps
                .registry()
                .filter(|r| !r.revision.is_empty())
                .ok_or_else(|| code("acp_registry_unavailable"))?;
            let found = registry
                .entries
                .into_iter()
                .find(|e| e["id"] == request.agent_id.as_str())
                .ok_or_else(|| code("acp_registry_unavailable"))?;
            if let Distribution::Unavailable(reason) = distribution::select(&found, platform, arch)
            {
                return Err(code(reason));
            }
            entry = Some(found);
            registry_revision = Some(registry.revision);
        }
        Kind::Manual { environment, .. } => {
            // Literal settings are validated before anything is reserved.
            crate::acp_connections::environment::acp_environment(
                &Env::new(),
                root,
                &string_env(environment),
                false,
            )
            .map_err(code)?;
        }
        Kind::Dedicated { .. } => {}
    }
    let stored_agent = format!("{kind_name}:{}", request.agent_id);
    let label = if !request.label.is_empty() {
        request.label.clone()
    } else {
        dedicated
            .as_ref()
            .map(|d| d.label.clone())
            .or_else(|| {
                entry
                    .as_ref()
                    .and_then(|e| e["name"].as_str().map(str::to_owned))
            })
            .unwrap_or_else(|| request.agent_id.clone())
    };
    // The request's own digest: `JSON.stringify([request, registryRevision])`.
    let fingerprint = sha256_hex(
        &serde_json::to_string(&json!([canonical(&request), registry_revision]))
            .map_err(|_| invalid())?,
    );
    let created = writer::create(
        root,
        &json!({"requestId":request.request_id,"agentId":stored_agent,"label":label,"registryRevision":registry_revision,"requestFingerprint":fingerprint}),
    )?;
    match created["state"].as_str() {
        Some("initialized") => return Ok(created),
        Some("installing") => return Err(code("acp_configuration_busy")),
        _ => {}
    }
    let connection_id = created["connectionId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mut pending = writer::update(
        root,
        &connection_id,
        created["revision"].as_u64().unwrap_or(0),
        &json!({"state":"installing","error":null}),
    )?;
    let home = root.join("acp-homes").join(&connection_id);
    let result = (|| -> Result<Value, Fail> {
        let installed = if created["launch"].is_object() {
            let l = &created["launch"];
            Installed {
                command: l["command"].as_str().unwrap_or_default().into(),
                args: l["args"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|a| a.as_str().map(str::to_owned))
                    .collect(),
                environment: string_env(&l["environment"]),
                installation: created["installation"].clone(),
            }
        } else if let Some(agent) = &dedicated {
            deps.install_dedicated(agent, &home)?
        } else if let Kind::Manual {
            command,
            args,
            environment,
            ..
        } = &request.kind
        {
            Installed {
                command: command.clone(),
                args: args
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|a| a.as_str().map(str::to_owned))
                    .collect(),
                environment: string_env(environment),
                installation: Value::Null,
            }
        } else {
            deps.install(
                entry
                    .as_ref()
                    .ok_or_else(|| code("acp_setup_unavailable"))?,
                &home,
            )?
        };
        let credential = match &request.kind {
            Kind::Manual { credential, .. } | Kind::Dedicated { credential, .. } => {
                credential.clone()
            }
            Kind::Registry => None,
        };
        let protocol = dedicated
            .as_ref()
            .map(|d| d.protocol.as_str())
            .filter(|p| *p != "acp");
        let mut launch = Map::new();
        launch.insert("command".into(), installed.command.clone().into());
        launch.insert("args".into(), json!(installed.args));
        launch.insert("environment".into(), json!(installed.environment));
        if let Some(agent) = &dedicated {
            launch.insert("dedicatedAgent".into(), agent.id.clone().into());
            if let Some(protocol) = protocol {
                launch.insert("protocol".into(), protocol.into());
                let native = match (&request.kind, &credential) {
                    (Kind::Dedicated { .. }, Some((_, provider))) => native_provider_of(provider),
                    (
                        Kind::Dedicated {
                            native_provider, ..
                        },
                        None,
                    ) => native_provider.clone(),
                    _ => None,
                };
                if let Some(native) = native {
                    launch.insert("nativeProviderId".into(), native.into());
                }
            }
        }
        launch.insert(
            "credentialConnectionId".into(),
            credential
                .as_ref()
                .map_or(Value::Null, |c| c.0.clone().into()),
        );
        if let Some((_, provider)) = &credential {
            launch.insert("credentialProviderId".into(), provider.clone().into());
        }
        let launch = Value::Object(launch);
        pending = writer::update(
            root,
            &connection_id,
            pending["revision"].as_u64().unwrap_or(0),
            &json!({"launch":launch,"installation":installed.installation}),
        )?;
        if !policy::installed_artifact_allowed(
            &stored_agent,
            installed
                .installation
                .as_object()
                .map(|_| &installed.installation),
        ) {
            return Err(code("acp_publisher_checksum_required"));
        }
        let probe = deps.probe(
            &launch,
            &home,
            None,
            dedicated.as_ref().map(|_| &installed.installation),
        )?;
        writer::update(
            root,
            &connection_id,
            pending["revision"].as_u64().unwrap_or(0),
            &json!({"state":"initialized","launch":launch,"installation":installed.installation,"probe":probe,"error":null}),
        )
    })();
    result.map_err(|error| {
        let failure = public_code(&error, true);
        publish_failure(
            root,
            &connection_id,
            pending["revision"].as_u64().unwrap_or(0),
            &pending["launch"],
            &failure,
        );
        failure
    })
}
/// `codevalancheDedicatedNativeProviderId`.
fn native_provider_of(provider: &str) -> Option<String> {
    Some(
        match provider {
            "anthropic" => "anthropic",
            "openai" => "openai",
            "gemini" => "google",
            "deepseek" => "deepseek",
            "grok" => "xai",
            "zai" => "zai",
            "moonshot" => "moonshotai",
            "meta" => "meta",
            _ => return None,
        }
        .into(),
    )
}

/// A check that opened a session without asking for a sign-in keeps the method
/// the person signed in with, while the agent still offers it.
pub(super) fn keep_sign_in_method(agent_id: &str, before: &Value, probe: &mut Value) {
    if probe["sessionCreated"] != true {
        return;
    }
    let Some(previous) = before["authenticatedMethodId"].as_str() else { return };
    let now = policy::auth_methods(probe["authMethods"].as_array().map(Vec::as_slice).unwrap_or(&[]));
    if policy::allowed_authentication_methods(agent_id, Some(&now)).iter().any(|m| m == previous) {
        probe["authenticatedMethodId"] = previous.into();
    }
}

/// PATCH: `manageCodevalancheDesktopAcp` (configure, detach, probe, authenticate).
pub fn manage(root: &Path, input: &Value, deps: &dyn Dependencies) -> Result<Value, Fail> {
    let map = input.as_object().ok_or_else(invalid)?;
    let id = map
        .get("connectionId")
        .filter(|v| store::instance_id(v))
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let expected = map
        .get("expectedRevision")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .ok_or_else(invalid)?;
    let action = map
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let allowed: &[&str] = match action {
        "configure" => &["connectionId", "expectedRevision", "action", "changes"],
        "detach" | "probe" => &["connectionId", "expectedRevision", "action"],
        "authenticate" => &["connectionId", "expectedRevision", "action", "methodId"],
        _ => return Err(invalid()),
    };
    if !map.keys().all(|k| allowed.contains(&k.as_str())) {
        return Err(invalid());
    }
    let method = map
        .get("methodId")
        .and_then(Value::as_str)
        .filter(|m| (1..=128).contains(&m.encode_utf16().count()))
        .map(str::to_owned);
    if action == "authenticate" && method.is_none() {
        return Err(invalid());
    }
    let changes = map.get("changes").and_then(Value::as_object).filter(|c| {
        !c.is_empty()
            && c.keys().all(|k| k == "label" || k == "enabledForNewRuns")
            && c.get("label").is_none_or(|l| {
                l.as_str()
                    .is_some_and(|l| (1..=256).contains(&js_trim(l).encode_utf16().count()))
            })
            && c.get("enabledForNewRuns").is_none_or(Value::is_boolean)
    });
    if action == "configure" && changes.is_none() {
        return Err(invalid());
    }
    writer::sweep_interrupted(root);
    let row = store::get(root, &id)?
        .filter(|r| r["revision"].as_u64() == Some(expected))
        .ok_or_else(|| code("acp_configuration_changed"))?;
    match action {
        "configure" => {
            return writer::update(
                root,
                &id,
                expected,
                &Value::Object(changes.cloned().unwrap_or_default()),
            )
        }
        "detach" => {
            let detached = writer::remove(root, &id, expected)?;
            // The agent's private home holds its own sign-in; removing the connection removes it.
            // Best effort: a file still held open by a running agent must not undo the detach.
            let _ = std::fs::remove_dir_all(root.join("acp-homes").join(&id));
            return Ok(detached);
        }
        _ => {}
    }
    if row["state"] == "installing" {
        return Err(code("acp_configuration_busy"));
    }
    if !row["launch"].is_object() {
        return Err(code("acp_setup_unavailable"));
    }
    let agent_id = row["agentId"].as_str().unwrap_or_default().to_owned();
    if !policy::installed_artifact_allowed(
        &agent_id,
        row["installation"]
            .as_object()
            .map(|_| &row["installation"]),
    ) {
        return Err(code("acp_publisher_checksum_required"));
    }
    let reported = policy::auth_methods(
        row["probe"]["authMethods"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]),
    );
    if action == "authenticate" {
        let permitted = policy::allowed_authentication_methods(&agent_id, Some(&reported));
        if row["launch"]["credentialConnectionId"].is_string()
            || !method.as_ref().is_some_and(|m| permitted.contains(m))
        {
            return Err(code("acp_auth_method_forbidden"));
        }
    }
    let pending = writer::update(
        root,
        &id,
        expected,
        &json!({"state":"installing","error":null}),
    )?;
    let home: PathBuf = root.join("acp-homes").join(&id);
    let result = (|| -> Result<Value, Fail> {
        let authentication = (action == "authenticate")
            .then(|| (agent_id.as_str(), method.as_deref().unwrap_or_default()));
        let installation = row["launch"]["dedicatedAgent"]
            .is_string()
            .then_some(&row["installation"]);
        let mut probe = deps.probe(&row["launch"], &home, authentication, installation)?;
        if action == "authenticate"
            && (probe["sessionCreated"] != true
                || probe["authenticatedMethodId"].as_str() != method.as_deref())
        {
            return Err(probe["sessionError"]
                .as_str()
                .map_or_else(|| code("acp_authentication_required"), str::to_owned));
        }
        if action == "probe" {
            keep_sign_in_method(&agent_id, &row["probe"], &mut probe);
        }
        writer::update(
            root,
            &id,
            pending["revision"].as_u64().unwrap_or(0),
            &json!({"state":"initialized","probe":probe,"error":null}),
        )
    })();
    result.map_err(|error| {
        let failure = public_code(&error, false);
        publish_failure(
            root,
            &id,
            pending["revision"].as_u64().unwrap_or(0),
            &pending["launch"],
            &failure,
        );
        failure
    })
}
