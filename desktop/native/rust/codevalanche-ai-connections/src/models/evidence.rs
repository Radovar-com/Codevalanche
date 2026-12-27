use crate::accounts::{
    self,
    profiles::{self, Provider},
};
use crate::settings_document::{self, ReadError};
use crate::{storage, Context, HttpRequest};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
const NOT_IN_BUILD: &str = "This provider is configurable, but its executable text runtime is not available in this Codevalanche build.";
pub fn is_local(def: &Value) -> bool {
    def["kind"]
        .as_str()
        .is_some_and(|s| s.starts_with("local_"))
}
pub struct Settings {
    pub value: Value,
    pub ready: bool,
    pub state: &'static str,
    pub source: &'static str,
    pub authority: &'static str,
}
impl Settings {
    pub fn load(ctx: &Context) -> Self {
        let (value, ready, state, source, authority) = match settings_document::read(ctx) {
            Ok(snapshot) if snapshot.is_from_file() => {
                (snapshot.value(), true, "file", "file", "settings_file")
            }
            Ok(snapshot) => {
                (
                    snapshot.value(),
                    true,
                    "missing_file",
                    "default",
                    "first_run_defaults",
                )
            }
            Err(error) => {
                let state = match error {
                    ReadError::Missing => "missing_file",
                    ReadError::Corrupt => "invalid_file",
                    ReadError::Unavailable => "read_failed",
                };
                (
                    crate::defaults::desktop_settings(),
                    false,
                    state,
                    "default",
                    "unavailable",
                )
            }
        };
        Self {
            value,
            ready,
            state,
            source,
            authority,
        }
    }
    pub fn config(&self, id: &str) -> Value {
        self.value["providers"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["providerId"] == id))
            .cloned()
            .unwrap_or_else(|| json!({"providerId":id,"enabled":false}))
    }
    pub fn configured(&self, id: &str) -> bool {
        self.value["providers"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|p| p["providerId"] == id))
    }
}
#[cfg(test)]
#[test]
fn provider_missing_from_settings_is_not_enabled_by_its_catalog_entry() {
    let mut settings = Settings {
        value: json!({"providers":[{"providerId":"creator-local","enabled":true}]}),
        ready: true,
        state: "file",
        source: "file",
        authority: "settings_file",
    };
    assert!(!settings.configured("ollama"));
    assert_eq!(settings.config("ollama"), json!({"providerId":"ollama","enabled":false}));
    assert_eq!(settings.config("creator-local")["enabled"], true);

    for enabled in [false, true] {
        settings.value["providers"][0] = json!({"providerId":"ollama","enabled":enabled});
        assert!(settings.configured("ollama"));
        assert_eq!(settings.config("ollama")["enabled"], enabled);
    }
}

pub struct Observation {
    pub definition: Value,
    pub config: Value,
    pub runtime: Value,
    pub status: Value,
    pub discovered: Vec<Value>,
    pub effective_enabled: bool,
    pub activation: String,
    pub catalog_evidence: Option<Value>,
    pub native_discovery: Option<Value>,
}
impl Observation {
    pub fn id(&self) -> &str {
        self.definition["id"].as_str().unwrap()
    }
    pub fn retire(&mut self) {
        self.effective_enabled = false;
        self.discovered.clear();
        self.catalog_evidence = None;
        self.native_discovery = None;
        self.runtime = unavailable_runtime(
            self.id(),
            "provider_observation_changed",
            "Provider authority changed during discovery. Refresh the provider.",
        );
        self.status = provider_status(
            &self.definition,
            &self.config,
            &self.runtime,
            &self.activation,
            false,
            false,
            0,
            false,
            true,
        );
    }
}
pub(super) fn activation<'a>(def: &Value, config: &'a Value) -> &'a str {
    config["activation"]
        .as_str()
        .filter(|s| ["auto", "enabled", "disabled"].contains(s))
        .unwrap_or_else(|| {
            if def["kind"] == "remote_subscription" && config["enabled"] != true {
                "auto"
            } else if config["enabled"] == true {
                "enabled"
            } else {
                "disabled"
            }
        })
}

pub fn observe(
    ctx: &Context,
    settings: &Settings,
    def: &Value,
    declarations: &Value,
    discovery: bool,
    native_catalogs: bool,
    runtime_override: Option<Value>,
    force_native: bool,
    local_answer: Option<super::resource::Answer>,
) -> Observation {
    let id = def["id"].as_str().unwrap();
    let config = settings.config(id);
    let activation = activation(def, &config).to_string();
    let mut discovered = Vec::new();
    let mut runtime = if !discovery && is_local(def) {
        Value::Null
    } else if settings.ready {
        runtime_override.unwrap_or_else(|| {
            if id == "zai-plan" && (native_catalogs || !discovery) {
                runtime_with_catalog(ctx, def, Some(&mut discovered))
            } else {
                runtime(ctx, def)
            }
        })
    } else {
        unavailable_runtime(
            id,
            "settings_authority_unavailable",
            "Desktop settings are unavailable; provider readiness cannot be trusted.",
        )
    };
    let mut discovery_error = false;
    let mut catalog_evidence = None;
    let mut native_discovery = None;
    if discovery && settings.ready && is_local(def) && activation != "disabled" {
        let result = if let Some(answer) = local_answer {
            discovery_error = answer.metadata["state"] != "fresh";
            catalog_evidence = Some(answer.metadata);
            Ok(answer.models)
        } else {
            discover_local(ctx, def, &config)
        };
        match result {
            Ok(models) => {
                discovered = models;
                runtime = if discovered.is_empty() {
                    unavailable_runtime(
                        id,
                        "no_executable_local_model",
                        "No concrete live local model is currently available.",
                    )
                } else if id == "ollama" {
                    unavailable_runtime(id, "runtime_not_in_build", NOT_IN_BUILD)
                } else {
                    runnable_runtime(
                        id,
                        None,
                        None,
                        true,
                        false,
                        "A concrete live local model is available.",
                    )
                };
            }
            Err(_) => {
                discovery_error = true;
                runtime = unavailable_runtime(
                    id,
                    "local_discovery_degraded",
                    "The local endpoint could not be reached, so no model is executable.",
                );
            }
        }
    }
    if native_catalogs
        && settings.ready
        && id == "codex"
        && activation != "disabled"
        && runtime["connection"]["kind"] == "runnable"
    {
        let started = std::time::Instant::now();
        let active = runtime["accountRef"].as_str().unwrap_or_default();
        let outcome = Provider::Codex.home(ctx)
            .ok_or_else(|| "source_auth_absent".to_owned())
            .and_then(|home| super::native::codex_models_with_refresh(ctx, &home, active, force_native));
        let (state, reason, count) = match outcome {
            Ok(models) if models.first().is_some_and(|row| row["catalogReadError"].is_string()) => {
                let error = format!("codex_model_discovery_failed:{}", models[0]["catalogReadError"].as_str().unwrap_or_default());
                discovered = models;
                ("fallback", json!(error), 0)
            }
            Ok(models) if !models.is_empty() => {
                let count = models.len();
                discovered = models;
                ("live", Value::Null, count)
            }
            Ok(_) => ("fallback", json!("codex_model_discovery_empty"), 0),
            Err(reason) => (
                "fallback",
                json!(format!(
                    "codex_model_discovery_failed:{}",
                    match reason.as_str() {
                        "codex_metadata_protocol_invalid"
                        | "codex_metadata_cursor_repeated"
                        | "codex_metadata_page_limit" => "invalid_protocol",
                        other => other,
                    }
                )),
                0,
            ),
        };
        native_discovery = Some(
            json!({"state":state,"reason":reason,"liveModelCount":count,"durationMs":started.elapsed().as_millis().min(u128::from(u64::MAX))as u64}),
        );
        // Saved accounts have independent CLI sessions and discovery keys.
        // Keep their rows out of the primary harness's compatibility evidence.
        let mut peers = BTreeMap::new();
        for profile in profiles::list(ctx, Provider::Codex) {
            let (Some(account), Some(id), Some(connection)) = (
                profile["accountRef"].as_str(), profile["profileId"].as_str(), profile["connectionId"].as_str(),
            ) else { continue };
            if account == active || peers.contains_key(connection) {
                continue;
            }
            let home = Provider::Codex.root(ctx).join(id);
            let result = super::native::codex_models_with_refresh(ctx, &home, account, force_native);
            let reason = super::native::codex_catalog_error(&result).map(str::to_owned);
            let rows = result.unwrap_or_default();
            let rows = if rows.first().is_some_and(|row| row["unconfirmed"] == true) { Vec::new() } else { rows };
            let reason = reason.or_else(|| rows.is_empty().then(|| "codex_model_discovery_empty".to_string()));
            peers.insert(connection.to_owned(), json!({"models":rows,"error":reason}));
        }
        if !peers.is_empty() {
            catalog_evidence = Some(json!(peers));
        }
    }
    if native_catalogs
        && settings.ready
        && id == "anthropic-cli"
        && activation != "disabled"
        && runtime["connection"]["kind"] == "runnable"
    {
        if let Ok(models) =
            super::native::claude_declarations(ctx, declarations["models"].as_array().unwrap())
        {
            discovered = models;
        }
    }
    let effective_enabled = settings.ready
        && (activation == "enabled"
            || (activation == "auto" && runtime["connection"]["kind"] == "runnable"));
    let count = if is_local(def) || id == "zai-plan" {
        discovered.len()
    } else {
        declarations["models"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["providerId"] == id)
            .count()
    };
    // `hasCodevalancheDesktopExecutableRemoteModel`: a remote driver with no
    // declared executable model (the 1.1.0 external agents and the compatible
    // cloud API) has no text runtime in this build.
    let runtime_in_build = is_local(def)
        || (id == "zai-plan" && runtime["connection"]["kind"] == "runnable")
        || declarations["models"].as_array().is_some_and(|models| {
            models.iter().any(|m| {
                m["providerId"] == id
                    && m["isLocalOfflineCapable"] != true
                    && m["isStaticPlaceholder"] != true
            })
        });
    let status = provider_status(
        def,
        &config,
        &runtime,
        &activation,
        effective_enabled,
        settings.ready,
        count,
        discovery_error,
        runtime_in_build,
    );
    Observation {
        definition: def.clone(),
        config,
        runtime,
        status,
        discovered,
        effective_enabled,
        activation,
        catalog_evidence,
        native_discovery,
    }
}
pub fn unavailable_runtime(id: &str, code: &str, message: &str) -> Value {
    json!({"providerId":id,"status":"unavailable","message":message,"authMode":null,"capabilities":{"textChat":false,"externalAgent":false},"connection":{"kind":"unavailable","providerId":id,"error":{"code":code,"message":message}}})
}
fn runnable_runtime(
    id: &str,
    mode: Option<&str>,
    account: Option<&str>,
    text: bool,
    agent: bool,
    message: &str,
) -> Value {
    json!({"providerId":id,"status":"ready","message":message,"authMode":mode,"accountRef":account,"capabilities":{"textChat":text,"externalAgent":agent},"connection":{"kind":"runnable","providerId":id,"authMode":mode,"capabilities":{"textChat":text,"externalAgent":agent},"detail":message,"plan":{"state":"absent","reason":"The provider published no plan for this account."}}})
}
fn needs_auth(id: &str, mode: Option<&str>, message: &str) -> Value {
    json!({"providerId":id,"status":"not_signed_in","message":message,"authMode":mode,"capabilities":{"textChat":false,"externalAgent":false},"connection":{"kind":"needs-auth","providerId":id,"authMode":mode,"remediation":message}})
}
pub(super) fn runtime(ctx: &Context, def: &Value) -> Value {
    runtime_with_catalog(ctx, def, None)
}

pub(super) fn runtime_with_catalog(
    ctx: &Context,
    def: &Value,
    plan: Option<&mut Vec<Value>>,
) -> Value {
    let Some(id) = def["id"].as_str() else {
        return unconfirmed_runtime("");
    };
    if !ctx.secret_authority_current() {
        let mut status=unavailable_runtime(id,"stale_authority","Codevalanche credential authority is stale or revoked; reconnect the provider or restart Codevalanche.");
        status["connection"] = json!({"kind":"stale","providerId":id,"detail":"Codevalanche credential authority is stale or revoked; reconnect the provider or restart Codevalanche."});
        status["status"] = json!("not_signed_in");
        return status;
    }
    if let Some(key) = def["apiKeyEnvironmentVariable"].as_str() {
        let loaded = ctx
            .env(key)
            .is_some_and(|s| !crate::trim_ecma(s).is_empty());
        let mut result = if loaded {
            runnable_runtime(
                id,
                Some("api_key"),
                None,
                true,
                false,
                "API credential is loaded in the current Codevalanche runtime.",
            )
        } else {
            needs_auth(id,None,"The API credential is not loaded in the current Codevalanche runtime. Reconnect the provider or restart Codevalanche.")
        };
        if loaded {
            let Some(connection) = result.get_mut("connection").and_then(Value::as_object_mut) else {
                return unconfirmed_runtime(id);
            };
            connection.remove("plan");
        } else {
            result["connection"]["authMode"] = json!("api_key");
        }
        return result;
    }
    if id == "codex" {
        let home = Provider::Codex.home(ctx);
        if let Some(message) = home
            .as_ref()
            .and_then(|home| profiles::codex_permission_error(home))
        {
            return unavailable_runtime(id, "provider_unavailable", &message);
        }
        let identity = home
            .as_ref()
            .and_then(|h| profiles::codex_identity(h, ctx.now_ms));
        if let Some(identity) = identity {
            if home
                .as_ref()
                .is_some_and(|home| accounts::codex::run_refused(ctx, home))
            {
                return needs_auth(
                    id,
                    None,
                    "Sign in to Codex with your OpenAI account before using this provider.",
                );
            }
            let message = identity["email"]
                .as_str()
                .map(|email| format!("Connected as {email} · ChatGPT account login."))
                .unwrap_or_else(|| "Codex is connected with ChatGPT account login.".into());
            let mut result = runnable_runtime(
                id,
                Some("chatgpt"),
                identity["accountRef"].as_str(),
                false,
                true,
                "Codex is connected with ChatGPT account login.",
            );
            result["message"] = json!(message);
            result["connection"]["plan"]=identity["planTier"].as_str().map(|plan|json!({"state":"known","value":plan})).unwrap_or_else(||json!({"state":"absent","reason":"The Codex source-auth inspector published no plan for this account."}));
            return result;
        }
        let document = home
            .as_ref()
            .and_then(|h| profiles::read(&h.join("auth.json")));
        if let Some(document) = document {
            if home
                .as_ref()
                .and_then(|home| profiles::inspect_codex_identity(home, ctx.now_ms))
                .is_some()
            {
                let mut result=unavailable_runtime(id,"provider_unavailable","Codex needs a new ChatGPT sign-in. Reconnect your account in Your AIs, then retry.");
                result["authMode"] = json!("chatgpt");
                return result;
            }
            if document["auth_mode"] != "chatgpt" {
                let mut result=unavailable_runtime(id,"provider_unavailable","Codex CLI requires a ChatGPT account sign-in; OpenAI enforces account availability.");
                result["authMode"] = if document["auth_mode"] == "apikey" {
                    json!("api_key")
                } else {
                    json!("unknown")
                };
                return result;
            }
        }
        if home.as_ref().is_some_and(|h| h.join("auth.json").exists()) {
            return unavailable_runtime(
                id,
                "auth_file_unreadable",
                "Codex auth.json could not be validated safely.",
            );
        }
        let mut result = needs_auth(
            id,
            None,
            "Sign in to Codex with your OpenAI account before using this provider.",
        );
        if accounts::codex_home::cli_sign_in_outside_app(ctx) {
            // The closed word the interface chooses its sentence by; nothing is read from that home for a run.
            result["connection"]["found"] = json!("this-computer");
        }
        return result;
    }
    if id == "anthropic-cli" {
        return claude_runtime(ctx, id);
    }
    if id == "zai-plan" {
        if let Some(rows) = plan {
            let (answer, models, listed) = super::zcode::observe_catalog(ctx);
            if answer["status"] == "ready" && answer["connection"]["kind"] == "runnable" {
                *rows = if listed { Vec::new() } else { super::zcode::verified_builtin_rows() };
                rows.extend(super::details::coding_plan_rows(&models));
            }
            return answer;
        }
        return super::zcode::observe(ctx);
    }
    if is_local(def) {
        let mut result=unavailable_runtime(id,"no_evidence","Live local runtime status is unavailable; refresh Local Models before using this provider.");
        result["connection"] = json!({"kind":"checking","providerId":id,"reason":"no-evidence"});
        return result;
    }
    unconfirmed_runtime(id)
}

fn unconfirmed_runtime(id: &str) -> Value {
    unavailable_runtime(
        id,
        "native_provider_observation_unavailable",
        "Live provider status is unavailable, so readiness cannot be confirmed.",
    )
}
fn claude_runtime(ctx: &Context, id: &str) -> Value {
    let Some(home) = Provider::Claude.home(ctx) else {
        return needs_auth(
            id,
            None,
            "Claude Code has no saved subscription session. Sign in first.",
        );
    };
    let (status, _) = accounts::claude::probe(ctx, &home);
    if status.signed_in() {
        let mut result=runnable_runtime(id,Some("unknown"),status.account.as_deref(),true,true,"Claude Code subscription is ready for native Full Access runs. Workspace-scoped execution remains unavailable until its separate qualification gate passes.");
        result["connection"]["plan"]=status.plan.map(|p|json!({"state":"known","value":p})).unwrap_or_else(||json!({"state":"absent","reason":"Claude Code did not publish a subscription type for this account."}));
        return result;
    }
    if !status.installed {
        let msg="Install Claude Code (npm i -g @anthropic-ai/claude-code) to use Claude on your subscription.";
        let mut result = needs_auth(id, None, msg);
        result["connection"] = json!({"kind":"not-installed","providerId":id,"installHint":msg});
        return result;
    }
    if status.present && status.state == "unverified" && !status.recorded {
        let mut result=unavailable_runtime(id,"auth_probe_pending","Claude Code did not answer the sign-in check yet. Codevalanche will check again shortly.");
        result["connection"] =
            json!({"kind":"checking","providerId":id,"reason":"probe-in-flight"});
        return result;
    }
    needs_auth(
        id,
        None,
        if !status.present {
            "Run `claude` in a terminal and sign in with your Claude subscription, then reconnect."
        } else if status.state == "invalid" {
            "Claude rejected the saved session. Reconnect Claude Code, then verify the subscription again."
        } else {
            "Claude credentials were found but have not passed a live verification. Verify the subscription in Settings."
        },
    )
}
fn provider_status(
    def: &Value,
    config: &Value,
    runtime: &Value,
    activation: &str,
    enabled: bool,
    authority_ready: bool,
    count: usize,
    discovery_error: bool,
    runtime_in_build: bool,
) -> Value {
    let id = def["id"].as_str().unwrap();
    let local = is_local(def);
    let no_local = local && count == 0;
    let runtime_unavailable = !local && !runtime_in_build;
    let mut connection = runtime["connection"].clone();
    let mut message = runtime["message"].clone();
    let status = if !authority_ready {
        let msg = "Desktop settings are unavailable; provider readiness cannot be trusted.";
        connection = json!({"kind":"unavailable","providerId":id,"error":{"code":"settings_authority_unavailable","message":msg}});
        message = json!(msg);
        "degraded"
    } else if activation == "disabled" {
        connection = json!({"kind":"disabled","providerId":id,"source":"settings","detail":"Provider is disabled in Codevalanche settings."});
        "disabled"
    } else if local && (discovery_error || no_local) {
        let msg = if discovery_error {
            "The local endpoint could not be reached, so no model is executable."
        } else {
            "No concrete live local model is currently available."
        };
        connection = json!({"kind":"unavailable","providerId":id,"error":{"code":if discovery_error{"local_discovery_degraded"}else{"no_executable_local_model"},"message":msg}});
        message = json!(msg);
        "degraded"
    } else if runtime_unavailable {
        connection = json!({"kind":"unavailable","providerId":id,"error":{"code":"runtime_not_in_build","message":NOT_IN_BUILD}});
        "degraded"
    } else if def["secretRequired"] == true && !config["secretRef"].is_object() {
        connection = json!({"kind":"needs-auth","providerId":id,"authMode":"api_key","remediation":"Provider requires an API key to be configured."});
        "missing_secret"
    } else if connection["kind"] == "runnable" {
        "ready"
    } else if matches!(
        connection["kind"].as_str(),
        Some("checking" | "unavailable" | "stale")
    ) {
        "degraded"
    } else {
        "not_signed_in"
    };
    if authority_ready && runtime_unavailable {
        message = json!(NOT_IN_BUILD);
    }
    json!({"providerId":id,"label":def["label"],"enabled":enabled,"status":status,"isLocal":local,"modelCount":count,"degraded":!authority_ready||discovery_error||no_local||runtime_unavailable,"authMode":runtime["authMode"],"message":message,"connection":connection})
}
pub(super) fn discover_local(
    ctx: &Context,
    def: &Value,
    config: &Value,
) -> Result<Vec<Value>, String> {
    #[cfg(feature = "local-ai")]
    if def["id"] == "creator-local"
        && crate::local_ai::discovers_managed_engine(ctx, config["baseUrlOverride"].as_str())
        && ctx.env("CODEVALANCHE_DESKTOP_LOCAL_AI_BASE_URL").is_none()
    {
        crate::local_ai::ensure_engine_started(ctx).map_err(|_| "managed_engine_unavailable")?;
        crate::local_ai::model_store(ctx).map_err(|_| "managed_registry_unavailable")?;
        // Every installed model, as Settings lists them: catalog and Browse
        // downloads are store receipts, which the registry alone never names.
        return Ok(crate::local_ai::installed_models(ctx).into_iter().map(|model|json!({"id":model.model_id,"label":model.label,"providerId":"creator-local","isLocalOfflineCapable":true,"isStaticPlaceholder":false,"seesImages":model.sees_images})).collect());
    }
    let base = local_base(ctx, def, config)?;
    let parsed = url::Url::parse(&base).map_err(|_| "provider_endpoint_invalid")?;
    if !["http", "https"].contains(&parsed.scheme())
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("provider_endpoint_invalid".into());
    }
    let endpoint = format!(
        "{base}/{}",
        if matches!(
            def["modelDiscovery"].as_str(),
            Some("codevalanche_local_tags" | "ollama_tags")
        ) {
            "api/tags"
        } else if !base.ends_with("/v1") {
            "v1/models"
        } else {
            "models"
        }
    );
    let native_context =
        (def["id"] == "lmstudio").then(|| super::local_discovery::ContextProbe::start(ctx, &base));
    let response = ctx
        .transport
        .execute(HttpRequest {
            method: "GET".into(),
            url: endpoint,
            headers: BTreeMap::from([("accept".into(), "application/json".into())]),
            body: Vec::new(),
            timeout_ms: 3_000,
            max_bytes: 8 * 1024 * 1024,
            purpose: "loopback_runtime",
        })
        .map_err(|_| "local_discovery_failed")?;
    if !(200..300).contains(&response.status) {
        return Err("local_discovery_failed".into());
    }
    let value: Value =
        crate::json_compat::from_slice(&response.body).map_err(|_| "local_discovery_invalid")?;
    let id = def["id"].as_str().unwrap();
    let mut models = super::local_discovery::parse_models(id, &value);
    if let Some(native) = native_context.and_then(|probe| probe.read()) {
        super::local_discovery::apply_contexts(&mut models, &native);
    }
    models.retain(|model| model["rawId"] != "local-auto");
    Ok(models)
}
pub(super) fn local_base(ctx: &Context, def: &Value, config: &Value) -> Result<String, String> {
    let id = def["id"].as_str().ok_or("provider_endpoint_missing")?;
    let key = match id {
        "creator-local" => Some("CODEVALANCHE_DESKTOP_LOCAL_AI_BASE_URL"),
        "lmstudio" => Some("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL"),
        "openai-compatible-local" => Some("CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL"),
        "ollama" => None,
        _ => return Err("provider_endpoint_missing".into()),
    };
    let base = config["baseUrlOverride"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            key.and_then(|key| ctx.env(key))
                .map(crate::trim_ecma)
                .filter(|s| !s.is_empty())
        })
        .or(def["defaultBaseUrl"].as_str())
        .ok_or("provider_endpoint_missing")?
        .trim_end_matches('/');
    let url = url::Url::parse(base).map_err(|_| "provider_endpoint_invalid")?;
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    if !["http", "https"].contains(&url.scheme())
        || !(host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback()))
    {
        return Err("provider_endpoint_invalid".into());
    }
    Ok(base.to_string())
}
pub fn generation(ctx: &Context) -> String {
    let mut hash = Sha256::new();
    if let Some(executable) = accounts::process::owned_executable(ctx, Provider::Claude) {
        hash.update(executable.identity());
    }
    hash.update(serde_json::to_vec(&ctx.env).unwrap_or_default());
    match settings_document::read(ctx) {
        Ok(snapshot) if snapshot.is_from_file() => {
            let value = snapshot.value();
            for key in [
                "schemaVersion",
                "providers",
                "providerOrder",
                "routingPolicy",
                "defaultProviderId",
                "defaultModelId",
                "localAiRoleDefaults",
                "localAiCodingModelIds",
            ] {
                hash.update(key);
                hash.update(serde_json::to_vec(&value[key]).unwrap_or_default());
            }
        }
        Ok(_) | Err(ReadError::Missing) => hash.update(b"settings_missing"),
        Err(_) => hash.update(b"settings_unavailable"),
    }
    for provider in [Provider::Claude, Provider::Codex] {
        let mut homes = vec![provider.home(ctx)]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        for row in profiles::list(ctx, provider) {
            if let Some(id) = row["profileId"].as_str() {
                homes.push(provider.root(ctx).join(id));
            }
            for key in ["profileId", "alias", "accountRef", "connectionId"] {
                hash.update(serde_json::to_vec(&row[key]).unwrap_or_default());
            }
        }
        for home in homes {
            let path = home.join(if provider == Provider::Claude {
                ".credentials.json"
            } else {
                "auth.json"
            });
            hash.update(path.to_string_lossy().as_bytes());
            hash.update(accounts::claude::fingerprint(&path).unwrap_or_default());
        }
    }
    for file in [
        "harness-choices.json",
        "codex-run-refusals.json",
        "model-catalog/accepted.json",
        "model-catalog/accepted.sig",
        "remote-kill-switch.json",
        "learned-model-windows.json",
        "codevalanche-local-ai-runtime-settings.json",
        codevalanche_engine_control::windows_packs::CODEX_POINTER,
        codevalanche_engine_control::windows_packs::LLAMA_POINTER,
    ] {
        if let Ok(Some(bytes)) = storage::read_bytes(&ctx.user_data.join(file), 1024 * 1024) {
            hash.update(file);
            hash.update(bytes);
        }
    }
    let zcode = accounts::zcode::installation(ctx);
    for key in ["bundlePath", "providerConfigPath"] {
        if let Some(path) = zcode[key].as_str() {
            hash.update(path);
            hash.update(
                accounts::claude::fingerprint(std::path::Path::new(path)).unwrap_or_default(),
            );
        }
    }
    // What runs zcode.cjs (ZCode's own runtime or the person's node).
    if let Some(bundle) = zcode["bundlePath"].as_str() {
        for runtime in super::zcode::runtimes(ctx, std::path::Path::new(bundle)) {
            hash.update(runtime.executable.to_string_lossy().as_bytes());
            hash.update(accounts::claude::fingerprint(&runtime.executable).unwrap_or_default());
        }
    }
    for key in [
        "CODEVALANCHE_CLAUDE_CLI_PATH",
    ] {
        if let Some(path) = ctx.env(key) {
            hash.update(
                accounts::claude::fingerprint(std::path::Path::new(path)).unwrap_or_default(),
            );
        }
    }
    #[cfg(feature = "local-ai")]
    if let Ok(store) = crate::local_ai::model_store(ctx) {
        let records = codevalanche_engine_control::registry::registry_list(&store);
        for record in &records {
            hash.update(serde_json::to_vec(&record.to_json()).unwrap_or_default());
        }
        // A store receipt (catalog or Browse download) is an installed model
        // too: installing or removing one is a different answer.
        for model in crate::local_ai::installed_models(ctx) {
            if records.iter().any(|record| record.tag == model.tag) {
                continue;
            }
            hash.update(serde_json::to_vec(&json!(["receipt", model.tag, model.model_id, model.label, model.sha256, model.size_bytes])).unwrap_or_default());
        }
    }
    format!("{:x}", hash.finalize())
}
