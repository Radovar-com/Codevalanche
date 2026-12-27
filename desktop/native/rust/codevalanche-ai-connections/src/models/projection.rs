use super::picker_display::{PickerCatalogReading, PickerCatalogHealth, PickerModelHome, PickerModelOrigin};
use super::evidence::{is_local, Observation, Settings};
use crate::accounts::{self, profiles};
use crate::Context;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub fn inventory(ctx: &Context, settings: &Settings, items: &[Observation]) -> Value {
    #[cfg(feature = "qualification")]
    let report = crate::qualification::qualify_all(ctx).ok();
    #[cfg(not(feature = "qualification"))]
    let report: Option<Value> = None;
    inventory_with_report(ctx, settings, items, report.as_ref())
}
pub(super) fn inventory_with_report(
    ctx: &Context,
    settings: &Settings,
    items: &[Observation],
    report: Option<&Value>,
) -> Value {
    let providers=items.iter().map(|o|{let id=o.id();let (connection,message)=if o.activation=="disabled"{let message=if o.runtime["status"]=="ready"{o.runtime["message"].clone()}else{json!("Provider is disabled.")};(json!({"kind":"disabled","providerId":id,"source":"settings","detail":message}),message)}else if o.definition["secretRequired"]==true&&!o.config["secretRef"].is_object(){let message=json!("Provider requires an API key to be configured.");(json!({"kind":"needs-auth","providerId":id,"authMode":"api_key","remediation":message}),message)}else if o.runtime.is_null(){(json!({"kind":"checking","providerId":id,"reason":"no-evidence"}),json!("Live local runtime status is unavailable; refresh Local Models before using this provider."))}else{(o.runtime["connection"].clone(),o.runtime["message"].clone())};let state=match connection["kind"].as_str(){Some("runnable")=>"ready",Some("disabled")=>"disabled",Some("needs-auth")if connection["authMode"]=="api_key"=>"missing_secret",Some("needs-auth"|"stale")=>"not_signed_in",_=>"unavailable"};let readiness=json!({"providerId":id,"label":o.definition["label"],"status":state,"isLocal":is_local(&o.definition),"requiresSecret":o.definition["secretRequired"],"message":message,"authMode":o.runtime["authMode"],"connection":connection});
  let cli_id=match id{"codex"=>"codex","anthropic-cli"=>"claude","gemini"=>"gemini","zai-plan"=>"zcode",_=>""};let cli=report.as_ref().and_then(|r|r["clis"].as_array()).and_then(|rows|rows.iter().find(|r|r["cliId"]==cli_id)).cloned().map(|mut cli|{#[cfg(feature="qualification")]if !o.runtime.is_null(){cli=crate::qualification::reconcile_runtime_sign_in(&cli,&o.runtime);}cli});
  json!({"providerId":id,"label":o.definition["label"],"kind":o.definition["kind"],"connectionMethod":if is_local(&o.definition){"local"}else if o.definition["kind"]=="remote_subscription"{"cli_session"}else{"api_key"},"catalog":{"secretRequired":o.definition["secretRequired"],"apiKeyEnvironmentVariable":o.definition["apiKeyEnvironmentVariable"],"capabilities":o.definition["capabilities"]},"settings":{"activation":o.activation,"configured":settings.configured(id),"effectiveEnabled":o.effective_enabled,"secretConfigured":o.config["secretRef"].is_object()},"effectiveReadiness":readiness,"runtime":o.runtime,"cli":cli})
 }).collect::<Vec<_>>();
    json!({"schema":"codevalanche.desktop.runtime-inventory@2","observedAt":accounts::iso(ctx.now_ms),"freshness":{"source":"observed","ageMs":0,"ttlMs":60_000},"settings":{"source":settings.source,"state":settings.state,"authority":{"declared":true,"ready":settings.ready,"state":settings.authority,"error":if settings.ready{Value::Null}else{json!("settings_unavailable")}}},"providers":providers})
}
/// Fold the per-account lists into one row per model. The offered connections
/// on that row are exactly the accounts that named it.
fn codex_rows(
    item: &Observation,
    primary: Vec<Value>,
    peers: &Value,
    connections: &mut Vec<Value>,
    degraded: &mut bool,
) -> Vec<Value> {
    let discovery = item.native_discovery.as_ref().unwrap_or(&Value::Null);
    let mut result = Vec::<Value>::new();
    let mut positions = std::collections::BTreeMap::<String, usize>::new();
    for peer in peers.as_array().into_iter().flatten() {
        let Some(id) = peer["connectionId"].as_str() else { continue };
        let active = peer["isActive"] == true;
        let (rows, error, fresh) = if active {
            (primary.as_slice(), &discovery["reason"], discovery["state"] == "live")
        } else {
            // Keep the connection known even when it did not answer. A missing
            // model must not trigger the single-primary migration path.
            connections.push(json!({"connectionId":id,"driverId":"codex","profileId":peer["profileId"]}));
            let Some(answer) = item.catalog_evidence.as_ref().and_then(|v| v.get(id)) else {
                *degraded = true;
                continue;
            };
            let rows = answer["models"].as_array().map(Vec::as_slice).unwrap_or_default();
            (rows, &answer["error"], answer["error"].is_null() && !rows.is_empty())
        };
        *degraded |= !fresh;
        let mut owner = peer.clone();
        owner["catalogState"] = json!(if fresh { "fresh" } else { "stale" });
        owner["catalogError"] = error.clone();
        for row in rows {
            let Some(model) = row["id"].as_str() else { continue };
            let index = *positions.entry(model.to_owned()).or_insert_with(|| {
                let mut copy = row.clone();
                copy["catalogOwners"] = json!([]);
                copy["descriptorSource"] = json!(if fresh { "live-discovery" } else { "static-snapshot" });
                result.push(copy);
                result.len() - 1
            });
            if let Some(owners) = result[index]["catalogOwners"].as_array_mut() {
                owners.push(owner.clone());
            }
        }
    }
    result
}

pub fn models(
    ctx: &Context,
    settings: &Settings,
    items: &[Observation],
    declarations: &Value,
    changed: bool,
    inventory: Option<&Value>,
    proofs: Option<std::collections::BTreeMap<String, Value>>,
) -> Value {
    let mut catalog = Vec::new();
    let mut stored_only = Vec::new();
    let mut connections = Vec::new();
    let mut catalogs = Vec::new();
    let mut degraded = !settings.ready || changed;
    let proofs = proofs.unwrap_or_else(|| super::details::harness_proofs(ctx, inventory, items));
    let external_protocols = std::thread::scope(|scope| {
        let workers = items
            .iter()
            .filter(|item| {
                ["lmstudio", "openai-compatible-local"].contains(&item.id())
                    && item.status["status"] == "ready"
                    && item.effective_enabled
            })
            .filter_map(|item| {
                let model = item
                    .discovered
                    .iter()
                    .find(|row| row["isStaticPlaceholder"] != true)?["id"]
                    .as_str()?;
                let bare = model.split_once(':').map(|(_, slug)| slug).unwrap_or(model);
                let base = super::evidence::local_base(ctx, &item.definition, &item.config).ok()?;
                Some(scope.spawn(move || {
                    let verdicts = super::native_protocol::observe(ctx, item.id(), &base, bare);
                    verdicts
                        .into_iter()
                        .map(|(harness, ready)| (format!("{}:{harness}", item.id()), ready))
                        .collect::<Vec<_>>()
                }))
            })
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap_or_default())
            .collect::<std::collections::BTreeMap<_, _>>()
    });
    let codex_catalog = items
        .iter()
        .find(|item| {
            item.id() == "codex"
                && item
                    .native_discovery
                    .as_ref()
                    .is_some_and(|v| v["state"] == "live")
        })
        .map(|item| {
            item.discovered
                .iter()
                .filter_map(|row| row["id"].as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let qualified_openai_runtime = super::details::qualified_openai_runtime(inventory);
    // Read each preference file at most once in this generation's projection.
    let choices = std::cell::LazyCell::new(|| profiles::read(&ctx.user_data.join("harness-choices.json")));
    let declared_windows = super::model_window::DeclaredWindows::of(declarations);
    let mut windows = Vec::new();
    for item in items {
        let id = item.id();
        let account = item.runtime["accountRef"].as_str();
        let connection_id = match account {
            Some(account) => profiles::connection_id(id, account),
            None => format!(
                "{:x}",
                Sha256::digest(format!("creator-provider-connection/v1 {id} unnamed "))
            )[..32]
                .to_string(),
        };
        connections.push(json!({"connectionId":connection_id,"driverId":id,"status":item.status["connection"],"accountRef":account}));
        // Keep the saved API connection visible, without a runnable model
        // or a template for discovered models until a chat transport exists.
        if matches!(id, "meta" | "openai-compatible-cloud") {
            continue;
        }
        let local = is_local(&item.definition);
        let discovery_failed = local
            && (item.runtime["connection"]["error"]["code"] == "local_discovery_degraded"
                || item
                    .catalog_evidence
                    .as_ref()
                    .is_some_and(|v| v["state"] != "fresh"));
        if discovery_failed && id == "creator-local" {
            degraded = true;
        }
        if local && item.activation != "disabled" {
            catalogs.push(item.catalog_evidence.clone().unwrap_or_else(|| {
                let error = discovery_failed.then(|| format!("{id}_discovery_degraded"));
                json!(PickerCatalogReading {
                    provider_id: id,
                    state: if discovery_failed { PickerCatalogHealth::Error } else { PickerCatalogHealth::Fresh },
                    error: error.as_deref(),
                    model_count: item.discovered.len(),
                    probe_outcome: Some(if discovery_failed {
                        "failed"
                    } else if item.discovered.is_empty() {
                        "empty"
                    } else {
                        "success"
                    }),
                    probe_duration_ms: Some(0),
                })
            }));
        }
        let runtime_kind = item.runtime["connection"]["kind"].as_str().unwrap_or("");
        let configured_source = item.config["enabled"] == true
            || item.config["secretRef"].is_object()
            || runtime_kind == "runnable"
            || item.definition["kind"] == "remote_subscription"
                && !["not-installed", "disabled", "unknown-driver"].contains(&runtime_kind);
        if !settings.ready || changed || !configured_source || local && item.discovered.is_empty() {
            continue;
        }
        if id == "zai-plan" && !super::details::coding_plan_runnable(item) {
            continue;
        }
        let rows = if local || !item.discovered.is_empty() {
            item.discovered.clone()
        } else {
            declarations["models"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["providerId"] == id)
                .cloned()
                .collect()
        };
        // The active connection and its profiles belong to this provider observation.
        // Defer the scan until a model is offered, and never share it across projections.
        let provider_peers =
            std::cell::LazyCell::new(|| super::details::peers(ctx, item, &connection_id));
        let rows = if id == "codex" && item.native_discovery.is_some()
            && item.status["status"] == "ready" && item.effective_enabled
        {
            codex_rows(item, rows, provider_peers.as_ref().unwrap_or(&Value::Null), &mut connections, &mut degraded)
        } else {
            rows
        };
        // OpenAI key routes still use only the primary harness's list.
        let mut peer_catalog = Vec::new();
        if id == "codex" {
            for row in &rows {
                if row["catalogOwners"].as_array().is_some_and(|peers| peers.iter().any(|peer| {
                    peer["isActive"] == false && peer["catalogState"] == "fresh"
                })) {
                    if let Some(model) = row["id"].as_str() {
                        peer_catalog.push(model.to_owned());
                    }
                }
            }
        }
        for row in rows {
            if row["isStaticPlaceholder"] == true {
                continue;
            }
            let model_id = row["id"].as_str().unwrap_or("");
            let plan_window = if id == "zai-plan" {
                if row["providerId"] != id
                    || !model_id.strip_prefix("zai-plan:").is_some_and(|s| !s.is_empty() && !s.contains(':'))
                    || row.get("catalogOwners").is_some()
                {
                    continue;
                }
                let Some(tokens) = row["declaredWindowTokens"].as_u64().filter(|n| *n > 0) else {
                    continue;
                };
                Some(tokens)
            } else {
                None
            };
            let unsupported_openai = model_id == "openai:gpt-6.1-sol"
                && !(qualified_openai_runtime
                    && item.runtime["connection"]["kind"] == "runnable"
                    && item.runtime["connection"]["authMode"] == "api_key"
                    && item.runtime["capabilities"]["textChat"] == true);
            let bare = model_id.split_once(':').map(|(_, b)| b).unwrap_or(model_id);
            let name = match id {
                "codex" => "ChatGPT",
                "anthropic-cli" => "Claude",
                "zai" | "zai-plan" => "Z.ai",
                "creator-local" => "",
                "lmstudio" => "LM Studio",
                "openai-compatible-local" => "OpenAI-compatible",
                "moonshot" => "Kimi",
                "meta" => "Meta",
                "grok" => "Grok",
                _ => item.definition["label"].as_str().unwrap_or(""),
            };
            let source = PickerModelHome {
                kind: if local {
                    PickerModelOrigin::Local
                } else if item.definition["kind"] == "remote_subscription" {
                    PickerModelOrigin::Subscription
                } else if id == "gemini" {
                    PickerModelOrigin::GeminiCli
                } else {
                    PickerModelOrigin::ApiKey
                },
                name,
            };
            let mut model = json!({"id":model_id,"label":row["label"],"provider":id,"tier":if local{"local"}else{"tier1"},"isDefault":settings.value["defaultModelId"]==model_id,"isLocalOfflineCapable":local,"isStaticPlaceholder":false,"providerStatus":item.status["status"],"source":if local||!item.discovered.is_empty(){"live-discovery"}else{"pinned"},"isCustom":false,"capabilities":item.runtime["capabilities"],"modelSource":source,"harnessAvailability":[]});
            model["isDefault"] = json!(false);
            // A local model downloaded with its vision adapter reads images, so
            // the composer does not warn that it cannot (14 Dec 2026, 1.1.84).
            if local && row["seesImages"] == true {
                model["seesImages"] = json!(true);
            }
            if unsupported_openai {
                model["providerStatus"] = json!("degraded");
            }
            if runtime_kind != "runnable" || unsupported_openai {
                model.as_object_mut().unwrap().remove("capabilities");
            }
            let available = super::details::availability(ctx, id, declarations, &proofs);
            let available = available
                .into_iter()
                .map(|mut entry| {
                    if entry["harnessId"].as_str().is_some_and(|harness| {
                        external_protocols.get(&format!("{id}:{harness}")) == Some(&false)
                    }) {
                        entry["executable"] = json!(false);
                        entry["reason"] = json!("not_executable");
                    }
                    entry
                })
                .collect::<Vec<_>>();
            let available = super::details::withdraw_catalog_misses(
                model_id,
                &available,
                if id == "codex" && row["catalogOwners"].as_array().is_some_and(|owners| {
                    owners.iter().all(|owner| owner["isActive"] == false)
                }) { &peer_catalog } else { &codex_catalog },
                id == "openai"
                    && qualified_openai_runtime
                    && item.runtime["connection"]["kind"] == "runnable"
                    && item.runtime["connection"]["authMode"] == "api_key"
                    && item.runtime["capabilities"]["textChat"] == true,
            );
            let binding = super::details::binding(choices.as_ref(), id, declarations, &available);
            if id == "zai-plan"
                && (binding.as_deref() != Some("zcode")
                    || !available.iter().any(|entry| {
                        entry["harnessId"] == "zcode" && entry["executable"] == true
                    }))
            {
                continue;
            }
            model["harnessAvailability"] = if unsupported_openai {
                json!([])
            } else {
                json!(available)
            };
            if let Some(binding) = binding.filter(|_| {
                item.status["status"] == "ready" && item.effective_enabled && !unsupported_openai
            }) {
                model["modelChoice"] = json!({"connectionId":connection_id,"driverId":id,"modelId":bare,"harnessId":binding});
                if let Some(owners) = row["catalogOwners"].as_array().filter(|owners| !owners.is_empty()) {
                    model["modelChoice"]["connectionId"] = owners[0]["connectionId"].clone();
                    model["connections"] = json!(owners);
                } else if let Some(peers) = provider_peers.as_ref() {
                    model["connections"] = peers.clone();
                }
                if let Some(tokens) = plan_window {
                    windows.push(super::details::declared_window(model_id, tokens));
                } else if let Some(tokens) = row["loadedContextWindowTokens"].as_u64().filter(|n| *n > 0) {
                    windows.push(json!({"format":"codevalanche.local_engine.context_window.v1","selectedModelId":model_id,"maxTokens":row["maxContextWindowTokens"].as_u64(),"effectiveTokens":tokens,"effectiveSource":"loaded_runtime","effectiveLimitedBy":null}));
                } else if let Some(window) =
                    super::details::window(ctx, model_id, Some(&binding), &declared_windows)
                {
                    windows.push(window);
                }
            }
            for field in [
                "reasoningEfforts",
                "defaultReasoningEffort",
                "nativeFastMode",
            ] {
                if let Some(value) = row.get(field) {
                    model[field] = value.clone();
                }
            }
            if local {
                model["isLocalCodingEnabled"] = json!(settings.value["localAiCodingModelIds"]
                    .as_array()
                    .is_none_or(|ids| ids.is_empty() || ids.iter().any(|i| i == &row["id"])));
            }
            if model["source"] == "pinned" {
                model["source"] = json!("static-snapshot");
            }
            if let Some(source) = row.get("descriptorSource") {
                model["source"] = source.clone();
            }
            if model["source"] != "live-discovery" && !model["modelChoice"].is_object() {
                model["providerStatus"] = json!("degraded");
            }
            if row["storedOnly"] == true {
                stored_only.push(model);
            } else {
                catalog.push(model);
            }
        }
    }
    for provider in ["codex", "anthropic-cli"] {
        if let Some(template) = catalog.iter().find(|m| {
            m["provider"] == provider
                && m["providerStatus"] == "ready"
                && m["modelChoice"].is_object()
        }) {
            let mut model = template.clone();
            let id = format!(
                "{}:codevalanche-harness-default",
                if provider == "codex" {
                    "codex"
                } else {
                    "claude"
                }
            );
            model["id"] = json!(id);
            model["label"] = json!(if provider == "codex" {
                "Default (from the harness settings)"
            } else {
                "Default (recommended)"
            });
            model["isDefault"] = json!(false);
            model["source"] = json!("static-snapshot");
            model["modelChoice"]["modelId"] = json!("codevalanche-harness-default");
            if provider == "anthropic-cli" {
                model["reasoningEfforts"] = json!(["low", "medium", "high", "xhigh", "max"]);
                model["defaultReasoningEffort"] = Value::Null;
            } else {
                model.as_object_mut().unwrap().remove("reasoningEfforts");
                model
                    .as_object_mut()
                    .unwrap()
                    .remove("defaultReasoningEffort");
            }
            stored_only.push(model);
        }
    }
    let mut models: Vec<_> = catalog
        .iter()
        .filter(|m| {
            if m["providerStatus"] != "ready" {
                return false;
            }
            !items
                .iter()
                .find(|o| o.id() == m["provider"].as_str().unwrap_or(""))
                .and_then(|o| o.config["hiddenModelIds"].as_array())
                .is_some_and(|hidden| hidden.iter().any(|id| id == &m["id"]))
        })
        .cloned()
        .collect();
    let codex_discovery = items
        .iter()
        .find(|item| item.id() == "codex")
        .and_then(|item| item.native_discovery.as_ref());
    if let Some(discovery) = codex_discovery {
        if discovery["state"] == "fallback" {
            degraded = true;
            if discovery["reason"] == "codex_model_discovery_failed:host_config_isolation_failed" {
                catalogs.push(json!(PickerCatalogReading {
                    provider_id: "codex",
                    state: PickerCatalogHealth::Error,
                    error: Some("host_config_isolation_failed"),
                    model_count: 0,
                    probe_outcome: None,
                    probe_duration_ms: None,
                }));
            }
        }
    }
    let requested = crate::trim_ecma(settings.value["defaultModelId"].as_str().unwrap_or(""));
    for model in &mut models {
        model["isDefault"] = json!(model["id"] == requested);
    }
    windows.retain(|window| {
        models
            .iter()
            .any(|model| model["id"] == window["selectedModelId"])
    });
    let selected = models.iter().find(|m| m["id"] == requested);
    let default = selected.and_then(|m| m["id"].as_str()).unwrap_or("");
    let has_live = models.iter().any(|m| m["source"] == "live-discovery");
    let substitution = if !requested.is_empty() && requested != default {
        let auto = requested == "auto";
        json!({"requestedModelId":requested,"resolvedModelId":default,"reason":if auto{"auto_routing_unavailable"}else{"saved_default_not_offered"},"explanation":if auto{"Auto is unavailable. Select an exact model and harness before sending.".to_string()}else{format!("Your saved selection {requested} is not available right now. Codevalanche did not substitute another model.")}})
    } else {
        Value::Null
    };
    let mut response = json!({"source":if !has_live{"fallback"}else if degraded{"mixed"}else{"live"},"degraded":degraded,"fallbackReason":if !settings.ready{json!("settings_authority_unavailable")}else if !has_live{json!("empty_live_discovery")}else if degraded{json!("live_discovery_failed")}else{Value::Null},"defaultModelId":default,"models":models,"catalogModels":catalog,"connections":connections,"selectedModelChoice":selected.and_then(|m|m.get("modelChoice")),"defaultModelSubstitution":substitution,"storedOnlyModels":stored_only,"localEngineContextWindows":windows,"providerCatalogs":catalogs});
    if let Some(discovery) = codex_discovery {
        response["codexModelDiscovery"] = discovery.clone();
    }
    response
}
