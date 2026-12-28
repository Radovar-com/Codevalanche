use crate::json::JsonValue as Value;
use crate::lossless_json as json;
use crate::normalize::{providers, subscription, text};
use serde::{Deserialize, Serialize};
use serde_json::Value as SerdeValue;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefinition {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub secret_required: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProviderStatus {
    pub provider_id: String,
    pub status: String,
    pub message: String,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub capabilities: Option<SerdeValue>,
    #[serde(default)]
    pub connection: Option<SerdeValue>,
}

/// Native dependency boundary: evidence belongs to its producing domain.
/// The preference GET calls only `peek` and never waits for an observation.
pub trait SettingsProjection: Send + Sync {
    fn provider_definitions(&self) -> Vec<ProviderDefinition> {
        builtin_definitions()
    }
    fn runtime_statuses(&self) -> Vec<RuntimeProviderStatus> {
        vec![]
    }
    fn peek_runtime_inventory(&self) -> Option<SerdeValue> {
        None
    }
    fn warm_runtime_inventory(&self) {}
    fn model_options(&self, _provider_id: &str) -> Option<SerdeValue> {
        None
    }
    fn model_authority_changed(&self, _previous: &SerdeValue, _next: &SerdeValue) {}
    fn runtime_provider_settings_changed(&self, _previous: &SerdeValue, _next: &SerdeValue) {}
    fn model_authority_changed_lossless(&self, previous: &Value, next: &Value) {
        self.model_authority_changed(&previous.to_serde_lossy(), &next.to_serde_lossy())
    }
    fn runtime_provider_settings_changed_lossless(&self, previous: &Value, next: &Value) {
        self.runtime_provider_settings_changed(&previous.to_serde_lossy(), &next.to_serde_lossy())
    }
    fn computer_use_enabled_changed(&self, _enabled: bool) {}
}
pub(crate) fn reproject_inventory(
    mut inventory: Value,
    settings: &crate::json::JsonValue,
    source: &str,
    state: &str,
    authority: &Value,
    evidence: &dyn SettingsProjection,
    statuses: &[RuntimeProviderStatus],
) -> Value {
    inventory["settings"] = json!({"source":source,"state":state,"authority":authority});
    let readiness = project(settings, evidence, false, statuses);
    if let Some(rows) = inventory["providers"].as_array_mut() {
        for row in rows {
            let id = crate::normalize::text(&row["providerId"]);
            let preference = settings["providers"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|p| p["providerId"] == id);
            let def = evidence
                .provider_definitions()
                .into_iter()
                .find(|d| d.id == id);
            let activation = preference
                .and_then(|p| {
                    p["activation"]
                        .as_str()
                        .filter(|s| ["auto", "enabled", "disabled"].contains(s))
                })
                .unwrap_or(if preference.is_some_and(|p| p["enabled"] == true) {
                    "enabled"
                } else if def
                    .as_ref()
                    .is_some_and(|d| d.kind == "remote_subscription")
                {
                    "auto"
                } else {
                    "disabled"
                });
            let ready=readiness.as_array().into_iter().flatten().find(|r|r["providerId"]==id).cloned().unwrap_or_else(||json!({"providerId":id,"label":id,"status":"unknown_provider","isLocal":false,"requiresSecret":false,"message":"This provider is not recognized by the current version of Codevalanche.","connection":{"kind":"unknown-driver","providerId":id,"detail":"This provider is not recognized by the current version of Codevalanche."}}));
            row["settings"] = json!({"activation":activation,"configured":preference.is_some(),"effectiveEnabled":activation=="enabled"||(activation=="auto"&&ready["status"]=="ready"),"secretConfigured":preference.is_some_and(|p|p.get("secretRef").is_some())});
            row["effectiveReadiness"] = ready;
        }
    }
    inventory
}
pub struct NoRuntimeEvidence;
impl SettingsProjection for NoRuntimeEvidence {}
/// The catalog rows (`CODEVALANCHE_DESKTOP_AI_PROVIDERS`), in default-row order.
fn builtin_definitions() -> Vec<ProviderDefinition> {
    providers()
        .iter()
        .filter_map(|id| codevalanche_harness_registry::provider_driver(id))
        .map(|d| ProviderDefinition {
            id: d.id.clone(),
            label: d.label.clone(),
            kind: d.kind.clone(),
            secret_required: d.secret_required,
        })
        .collect()
}
pub(crate) fn project(
    settings: &crate::json::JsonValue,
    evidence: &dyn SettingsProjection,
    unavailable: bool,
    statuses: &[RuntimeProviderStatus],
) -> Value {
    let defs = evidence.provider_definitions();
    let mut rows = settings["providers"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for s in statuses {
        if subscription(&s.provider_id)
            && defs.iter().any(|d| d.id == s.provider_id)
            && !rows.iter().any(|r| r["providerId"] == s.provider_id)
        {
            rows.push(json!({"providerId":s.provider_id,"enabled":false}));
        }
    }
    json!(rows.iter().map(|p|{let id=text(&p["providerId"]);let def=defs.iter().find(|d|d.id==id);let observed=statuses.iter().find(|s|s.provider_id==id);let synthesized=if observed.is_none(){let m=match id{"codex"=>Some("Sign in to Codex with your OpenAI account before using this provider."),"anthropic-cli"=>Some("Sign in to Claude Code before using this provider."),"zai-plan"=>Some("Install ZCode and sign in to Z.ai Coding Plan before using this provider."),_=>None};m.map(|m|RuntimeProviderStatus{provider_id:id.into(),status:"not_signed_in".into(),message:m.into(),auth_mode:None,capabilities:None,connection:None})}else{None};let status=observed.or(synthesized.as_ref());let is_local=def.is_some_and(|d|d.kind.starts_with("local_"));let requires=def.is_some_and(|d|d.secret_required);let activation=p["activation"].as_str().filter(|s|["auto","enabled","disabled"].contains(s)).unwrap_or(if p["enabled"]==true{"enabled"}else if def.is_some_and(|d|d.kind=="remote_subscription"){"auto"}else{"disabled"});let(message,connection,include_auth)=if def.is_none(){let m="This provider is not recognized by the current version of Codevalanche.";(m.into(),json!({"kind":"unknown-driver","providerId":p["providerId"],"detail":m}),false)}else if activation=="disabled"{let m=status.filter(|s|s.status=="ready").map(|s|s.message.as_str()).unwrap_or("Provider is disabled.");(m.into(),disabled(id,m),true)}else if requires&&p.get("secretRef").is_none(){let m="Provider requires an API key to be configured.";(m.into(),json!({"kind":"needs-auth","providerId":id,"authMode":"api_key","remediation":m}),false)}else if let Some(s)=status{(if s.message.is_empty()&&s.status=="ready"{"Provider is ready.".into()}else{s.message.clone()},derive_connection(s),true)}else{(if is_local{"Live local runtime status is unavailable; refresh Local Models before using this provider."}else{"Live provider credential status is unavailable; reconnect the provider or restart Codevalanche."}.into(),json!({"kind":"checking","providerId":id,"reason":"no-evidence"}),true)};let mut row=json!({"providerId":p["providerId"],"label":def.map(|d|json!(d.label)).unwrap_or_else(||p["providerId"].clone()),"status":word(&connection),"isLocal":is_local,"requiresSecret":requires,"message":message});if include_auth{row["authMode"]=json!(status.and_then(|s|s.auth_mode.as_ref()));}row["connection"]=connection;if let Some(options)=evidence.model_options(id){row["modelOptions"]=options.into();}
if unavailable{let m="Desktop settings are unavailable; provider readiness cannot be trusted.";row["status"]=json!("disabled");row["message"]=json!(m);row["connection"]=disabled(id,m);}row}).collect::<Vec<_>>())
}
fn disabled(id: &str, m: &str) -> Value {
    json!({"kind":"disabled","providerId":id,"source":"settings","detail":m})
}
fn unavailable(id: &str, code: &str, message: &str) -> Value {
    json!({"kind":"unavailable","providerId":id,"error":{"code":code,"message":message}})
}
fn derive_connection(s: &RuntimeProviderStatus) -> Value {
    if let Some(c) = &s.connection {
        let c: Value = c.clone().into();
        if c["providerId"] != s.provider_id {
            return unavailable(
                &s.provider_id,
                "connection_provider_mismatch",
                &format!(
                    "Attached connection status names \"{}\" but the record names \"{}\".",
                    text(&c["providerId"]),
                    s.provider_id
                ),
            );
        }
        if c["kind"] == "runnable" && s.status != "ready" {
            return unavailable(
                &s.provider_id,
                "connection_status_conflict",
                &format!(
                    "Attached connection status claims runnable but the legacy status is \"{}\".",
                    s.status
                ),
            );
        }
        return c;
    }
    match s.status.as_str() {
        "ready" => {
            json!({"kind":"runnable","providerId":s.provider_id,"authMode":s.auth_mode,"capabilities":{"textChat":s.capabilities.as_ref().is_some_and(|c|c["textChat"]==true),"externalAgent":s.capabilities.as_ref().is_some_and(|c|c["externalAgent"]==true)},"detail":s.message})
        }
        "not_signed_in" => {
            json!({"kind":"needs-auth","providerId":s.provider_id,"authMode":s.auth_mode,"remediation":s.message})
        }
        "unavailable" => unavailable(&s.provider_id, "provider_unavailable", &s.message),
        _ => unavailable(
            &s.provider_id,
            &format!("unrecognized_status:{}", s.status),
            &s.message,
        ),
    }
}
fn word(c: &Value) -> &str {
    match text(&c["kind"]) {
        "runnable" => "ready",
        "needs-auth" => {
            if c["authMode"] == "api_key" {
                "missing_secret"
            } else {
                "not_signed_in"
            }
        }
        "stale" => "not_signed_in",
        "disabled" => {
            if c["source"] == "mode" {
                "mode_excluded"
            } else {
                "disabled"
            }
        }
        "unknown-driver" => "unknown_provider",
        _ => "unavailable",
    }
}

#[cfg(test)]
#[path = "readiness_shared_tests.rs"]
mod shared_tests;

/// Labels and kinds read the one registry. The 1.1.36 labels stay here as
/// evidence; the local kind is now the catalog's own word (`local_http`)
/// where 1.1.36 wrote `local_runtime`, and only its `local_` prefix is read.
#[cfg(test)]
mod registry_definitions {
    use super::builtin_definitions;

    fn label_1_1_36(id: &str) -> &str {
        match id {
            "creator-local" => "Codevalanche Local",
            "lmstudio" => "LM Studio Local",
            "openai-compatible-local" => "Local OpenAI-Compatible",
            "openai" => "OpenAI",
            "codex" => "OpenAI Codex",
            "anthropic" => "Anthropic Claude",
            "anthropic-cli" => "Claude Code",
            "gemini" => "Google Gemini",
            "deepseek" => "DeepSeek",
            "grok" => "Grok / xAI",
            "zai" => "Z.ai",
            "moonshot" => "Moonshot Kimi",
            "meta" => "Meta Muse",
            "openrouter" => "OpenRouter",
            "zai-plan" => "Z.ai Coding Plan",
            "openai-compatible-cloud" => "Compatible cloud API",
            "acp" => "ACP",
            "opencode" => "OpenCode",
            "pi" => "Pi",
            "muse" => "Muse Code",
            _ => id,
        }
    }

    #[test]
    fn labels_kinds_and_key_needs_are_unchanged() {
        let defs = builtin_definitions();
        assert_eq!(defs.len(), 20);
        for d in &defs {
            assert_eq!(d.label, label_1_1_36(&d.id), "{}", d.id);
            let local = matches!(d.id.as_str(), "creator-local" | "lmstudio" | "openai-compatible-local");
            let subscription = matches!(d.id.as_str(), "codex" | "anthropic-cli" | "zai-plan");
            let external = matches!(d.id.as_str(), "acp" | "opencode" | "pi" | "muse");
            assert_eq!(d.kind.starts_with("local_"), local, "{}", d.id);
            assert_eq!(d.kind == "remote_subscription", subscription, "{}", d.id);
            assert_eq!(d.kind == "external_agent", external, "{}", d.id);
            assert_eq!(d.secret_required, !local && !subscription && !external, "{}", d.id);
        }
    }
}
