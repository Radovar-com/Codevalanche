//! UI projections are built from the native owners and the shipped declaration table.
use super::*;
use codevalanche_engine_control::store::ModelInventory;
#[path = "compatibility.rs"]
mod compatibility_projection;
pub(super) use compatibility_projection::build as compatibility;
use std::fs;
pub(super) fn display_catalog() -> Value {
    crate::json_compat::from_str(include_str!("catalog.generated.json")).expect("generated catalog")
}
pub(super) fn catalog_role(id: &str) -> Value {
    let table = display_catalog();
    table["sections"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["models"].as_array().unwrap())
        .find(|m| m["modelId"] == id || m["tag"] == id)
        .and_then(|m| m["role"].as_str())
        .filter(|r| *r != "fallback")
        .map(|r| json!(r))
        .unwrap_or(Value::Null)
}
pub fn targets(ctx: &Context) -> Vec<Value> {
    let Ok(store) = model_store(ctx) else {
        return vec![];
    };
    let inventory = ModelInventory::capture(&store);
    targets_from(&inventory, &receipt_models_at(&store))
}

fn targets_from(inventory: &ModelInventory<'_>, receipts: &[CatalogEntry]) -> Vec<Value> {
    let mut targets = inventory.records()
        .iter()
        .map(|r| crate::json_compat::from_host(&r.to_json()))
        .collect::<Vec<_>>();
    let mut tags: std::collections::HashSet<_> = inventory.records().iter().map(|r| r.tag.as_str()).collect();
    for model in receipts {
        if !tags.insert(model.tag.as_str()) {
            continue;
        }
        let path = inventory.root().join(&model.id);
        let receipt = storage::read_json(&path.join("model.json"))
            .ok()
            .flatten()
            .unwrap_or(Value::Null);
        let header = registry::read_gguf_header(&path.join(&model.file)).ok();
        targets.push(json!({"tag":model.tag,"modelId":model.model_id,"label":model.label,"sha256":model.sha256,"sizeBytes":model.total_size_bytes(),"architecture":header.as_ref().and_then(|h|h.architecture.as_ref()),"contextWindowTokens":header.and_then(|h|h.context_length),"provenance":{"source":receipt.get("source").cloned().unwrap_or(json!("catalog-seed")),"importedAt":receipt.get("downloadedAt").cloned().unwrap_or(Value::Null)}}));
    }
    targets.sort_by(|a, b| a["tag"].as_str().cmp(&b["tag"].as_str()));
    targets
}
/// One installed model, as the composer's model list names it.
#[derive(Debug, Clone, PartialEq)]
pub struct InstalledModel {
    pub tag: String,
    pub model_id: String,
    pub label: String,
    pub sha256: String,
    pub size_bytes: u64,
    /// The model was downloaded with its vision adapter (mmproj), so the
    /// engine starts it with `--mmproj` and it reads the chat's images.
    pub sees_images: bool,
}
/// The installed models [`targets`] lists, in its order and by its rule
/// (registry records, then the store receipts no listed tag shadows), without
/// the GGUF header read of each receipt. A model downloaded from the catalog
/// or from Browse is a store receipt and never a registry record, so a reader
/// of the registry alone offers none of them (1.1.55: Settings listed Gemma 4
/// and LFM2.5 as installed while the composer's model list had no local model).
pub fn installed_models(ctx: &Context) -> Vec<InstalledModel> {
    let Ok(store) = model_store(ctx) else {
        return vec![];
    };
    let mut models = registry::registry_list(&store)
        .into_iter()
        .map(|r| InstalledModel { tag: r.tag, model_id: r.model_id, label: r.label, sha256: r.sha256, size_bytes: r.size_bytes, sees_images: false })
        .collect::<Vec<_>>();
    for model in receipt_models(ctx) {
        if models.iter().any(|m| m.tag == model.tag) {
            continue;
        }
        models.push(InstalledModel { tag: model.tag.clone(), model_id: model.model_id.clone(), label: model.label.clone(), sha256: model.sha256.clone(), size_bytes: model.total_size_bytes(), sees_images: model.vision_adapter().is_some() });
    }
    models.sort_by(|a, b| a.tag.cmp(&b.tag));
    models
}
/// Live OS hardware probe (64-bit GPU VRAM via Windows driver registry +
/// physical RAM), shared with engine-control. Starting a model first closes
/// the one that is loaded, so its video memory counts as free for a verdict.
pub(super) fn browse_fingerprint(loaded_model_vram: u64) -> Value {
    let hw = codevalanche_engine_control::hardware::probe_system();
    let max_vram = hw.max_vram_bytes();
    let fp_id = hw.primary_gpu().map(|g| format!("{}:{}", g.name, g.vram_bytes));
    json!({
        "totalRamBytes": hw.total_ram_bytes,
        "availableRamBytes": hw.available_ram_bytes,
        "maxVramBytes": max_vram,
        "availableVramBytes": free_once_closed(max_vram, hw.available_vram_bytes(), loaded_model_vram),
        "gpuProbeStatus": hw.gpu_probe_status,
        "hasUnreadableVram": false,
        "fingerprintId": fp_id,
    })
}
fn free_once_closed(total: Option<u64>, free: Option<u64>, loaded_model_vram: u64) -> Option<u64> {
    Some(free?.saturating_add(loaded_model_vram).min(total?))
}
pub fn bytes(value: u64, base: f64) -> String {
    if value == 0 {
        return "0 B".into();
    }
    let units = ["B", "kB", "MB", "GB", "TB", "PB"];
    let mut amount = value as f64;
    let mut unit = 0;
    while amount >= base && unit < 5 {
        amount /= base;
        unit += 1
    }
    let digits = |n: f64, u: usize| if u == 0 || n >= 10. { 0 } else { 1 };
    let mut places = digits(amount, unit);
    let rounded = if places == 0 {
        amount.round()
    } else {
        (amount * 10.).round() / 10.
    };
    if rounded >= base && unit < 5 {
        amount /= base;
        unit += 1;
        places = digits(amount, unit)
    }
    let label = if places == 0 {
        format!("{amount:.0}")
    } else {
        let text = format!("{amount:.1}");
        text.strip_suffix(".0").unwrap_or(&text).into()
    };
    format!("{label} {}", units[unit])
}
pub fn inference(ctx: &Context) -> Value {
    use codevalanche_engine_control::windows_packs::{LLAMA, SUPPORTED};
    let progress = runtime_packs::install_progress(ctx, LLAMA);
    match crate::qualification::packs::resolve_active(ctx, LLAMA) {
        Ok((d, root)) => {
            json!({"status":"ready","engineVersion":d["engineVersion"],"packId":LLAMA,"installable":false,"entrypointPath":root.join(d["entrypoint"].as_str().unwrap_or("")),"reason":null,"candidates":[],"installProgress":progress})
        }
        Err(_) => {
            json!({"status":if SUPPORTED{"missing"}else{"unsupported"},"engineVersion":null,"packId":if SUPPORTED{json!(LLAMA)}else{Value::Null},"installable":SUPPORTED,"entrypointPath":null,"reason":"codevalanche_llama_server_executable_missing","candidates":[],"installProgress":progress})
        }
    }
}
pub fn build(
    ctx: &Context,
    runtime: Value,
    jobs: Vec<Value>,
    settings_document: &Value,
) -> Result<Value, LocalError> {
    build_with_probe(ctx, runtime, jobs, settings_document, codevalanche_engine_control::hardware::probe_system)
}

pub(super) fn build_with_probe(
    ctx: &Context,
    runtime: Value,
    jobs: Vec<Value>,
    settings_document: &Value,
    probe: impl FnOnce() -> codevalanche_engine_control::hardware::HardwareProfile,
) -> Result<Value, LocalError> {
    let store = model_store(ctx)?;
    let corrupt = || {
        LocalError::new(
            500,
            "local_models_corrupt",
            "The compiled model catalog is unreadable.",
        )
    };
    let native_catalog = load_catalog().map_err(|_| corrupt())?;
    let inventory = ModelInventory::capture(&store);
    let registry = inventory.records();
    let receipts = receipt_models_at(&store);
    let records = targets_from(&inventory, &receipts);
    let mut declarations = display_catalog();
    let models=records.iter().map(|r|json!({"name":r["tag"],"sizeLabel":bytes(r["sizeBytes"].as_u64().unwrap_or(0),1000.),"modifiedLabel":r["provenance"]["importedAt"]})).collect::<Vec<_>>();
    let ids = records
        .iter()
        .map(|r| r["modelId"].clone())
        .collect::<Vec<_>>();
    let defaults = settings_document
        .get("localAiRoleDefaults")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let sections = declarations["sections"].as_array_mut().ok_or_else(corrupt)?;
    for section in sections {
        let models = section["models"].as_array_mut().ok_or_else(corrupt)?;
        for model in models {
            model["installed"] = json!(records.iter().any(|r| r["tag"] == model["tag"]));
        }
    }
    let port = super::managed_engine_port(ctx);
    let status = json!({"provider":"creator-local","available":true,"installUrl":null,"engine":{"id":"creator-local","label":"Codevalanche Local AI Engine","available":true,"managedByCodevalanche":true,"bundledInstallerAvailable":true,"compatibilityRuntime":"codevalanche-local-http","baseUrl":format!("http://127.0.0.1:{port}"),"disclosure":{"title":"Engine details","installPath":ctx.user_data.join("codevalanche-engine"),"dataPath":store,"uninstall":"Use Uninstall engine to stop Codevalanche's managed engine and remove the engine metadata. Delete model removes GGUF files from the model store.","externalPrograms":"None installed by this action."}},"installedModels":models,"installedModelIds":ids,"defaults":defaults,"catalog":declarations["sections"]});
    let hw = probe();
    let fp = json!({
        "totalRamBytes": hw.total_ram_bytes,
        "availableRamBytes": hw.available_ram_bytes,
        "maxVramBytes": hw.max_vram_bytes(),
        "logicalCpuCount": hw.logical_cpu_count,
        "gpuProbeStatus": hw.gpu_probe_status,
        "hasUnreadableVram": false,
        "gpus": hw.gpus.iter().map(|g| json!({
            "name": g.name,
            "driverVersion": g.driver_version,
            "vramBytes": g.vram_bytes,
            "integrated": g.integrated,
        })).collect::<Vec<_>>(),
    });
    let mut judgements: BTreeMap<String, Value> = BTreeMap::new();
    let bindings = records
        .iter()
        .map(|r| json!({"modelId":r["modelId"],"artifactSha256":r["sha256"]}))
        .collect::<Vec<_>>();
    let snapshot = settings::snapshot(ctx, &bindings);
    let runtime_settings = snapshot["runtimeSettings"].clone();
    // Keep hardware estimates independent of the owner's saved load limit.
    // A recommendation needs both, including for models not installed yet.
    let load_check = |size| {
        let mode = runtime_settings["loadGuardrails"].as_str()?;
        if !runtime_settings["unavailableField"].is_null() {
            return None;
        }
        let custom = runtime_settings["customMaxModelBytes"].as_u64();
        Some(codevalanche_engine_control::hardware::enforce_load_guardrail(mode, custom, size, &hw))
    };
    // The engine catalog includes every part counted at load time, including vision adapters.
    let relaxed_budget = codevalanche_engine_control::hardware::guardrail_budget_bytes("relaxed", None, &hw);
    let agent_models = native_catalog.iter()
        .filter(|model| model.architecture_runnable && model.size_bytes > 0)
        .map(|model| {
            let mut row = json!({"modelId":model.model_id,"label":model.label});
            row["withinLoadBudget"] = json!(matches!(load_check(model.total_size_bytes()), Some(Ok(()))));
            match codevalanche_engine_control::hardware::enforce_load_guardrail(
                "relaxed", None, model.total_size_bytes(), &hw,
            ) {
                Ok(()) if relaxed_budget.is_none() => row["verdict"] = json!("unverified"),
                Ok(()) => row["verdict"] = json!("runnable"),
                Err(reason) => {
                    row["verdict"] = json!("insufficient");
                    row["reason"] = json!(reason);
                }
            }
            row
        })
        .collect::<Vec<_>>();
    let gib = 1024u64 * 1024 * 1024;
    let primary = hw.primary_gpu();
    let total_vram = hw.max_vram_bytes();
    let total_ram_gb = hw.total_ram_bytes.map(|b| (b as f64 / gib as f64).round() as u64).unwrap_or(0);
    let gpu_vram_label = total_vram.map(|b| {
        let gb = b as f64 / gib as f64;
        if (gb - gb.round()).abs() < 0.15 { format!("{:.0} GB", gb.round()) } else { format!("{gb:.1} GB") }
    });
    let hardware = json!({
        "totalRamBytes": hw.total_ram_bytes,
        "totalVramBytes": total_vram,
        "availableRamBytes": hw.available_ram_bytes,
        "availableVramBytes": hw.available_vram_bytes(),
        "relaxedBudgetBytes": relaxed_budget,
        "totalRamGb": total_ram_gb,
        "logicalCpuCount": hw.logical_cpu_count,
        "gpuName": primary.map(|g| g.name.as_str()),
        "gpuVramLabel": gpu_vram_label,
        "gpuDriverVersion": primary.and_then(|g| g.driver_version.as_deref()),
        "gpuProbeStatus": hw.gpu_probe_status,
        "gpuVramSource": hw.gpu_vram_source,
        "gpuVramUnderReportedByWindows": false,
        "agentModels": agent_models,
        "recommendedModelIds": [],
        "tier": hw.tier(),
    });
    // A passing size check alone cannot certify that a model runs. Only
    // override the unverified first-run offer on a definite load refusal.
    let starter_id = starter_model_id(&hw, &jobs);
    if records.is_empty() {
        if let Some(starter) = native_catalog.iter().find(|m| m.model_id == starter_id) {
            if let Some(Err(reason)) = load_check(starter.total_size_bytes()) {
                judgements.insert(starter.model_id.clone(),
                    json!({"verdict":"insufficient","reason":reason}));
            }
        }
    }
    let windows = engine::EngineRuntime::status_windows(
        ctx, &inventory, &native_catalog, &receipts, &records, &runtime, &hw,
    );
    let effective_tokens = |r: &Value| windows.get(r["tag"].as_str()?).copied().flatten();
    let model_settings = records.iter().enumerate().map(|(i, r)| {
        let mut row = snapshot["models"][i].clone();
        let planned = effective_tokens(r);
        row["binding"] = bindings[i].clone();
        row["label"] = r["label"].clone();
        row["tag"] = r["tag"].clone();
        row["plannedContextTokens"] = json!(planned);
        row["weightsBytes"] = r["sizeBytes"].clone();
        row["agentContextWarning"] = if planned.is_some_and(|n| n < 32768) {
            json!("This model's planned window is below 32K tokens. Agent tasks may need frequent compaction.")
        } else {
            Value::Null
        };
        row["autoResponseTokenCap"] = json!(planned);
        row
    }).collect::<Vec<_>>();
    let local_artifacts=native_catalog.iter().map(|m|{let receipt=storage::read_json(&store.join(&m.id).join("model.json")).ok().flatten();let digest=receipt.as_ref().and_then(|r|r["sha256"].as_str());let partial=fs::metadata(codevalanche_engine_control::transfer::staging_partial_path(&store,m)).ok().map(|s|s.len()).filter(|n|*n<=m.total_size_bytes());json!({"modelId":m.model_id,"updateAvailable":digest.map(|sha|sha!=m.sha256),"partialBytes":if digest.is_none(){partial}else{None}})}).collect::<Vec<_>>();
    let mut by_model = BTreeMap::new();
    for record in &records {
        if let Some(id) = record["modelId"].as_str() {
            by_model.entry(id).or_insert(record);
        }
    }
    let model_contexts = native_catalog.iter().map(|m| {
        let record = by_model.get(m.model_id.as_str()).copied();
        let effective = record.and_then(effective_tokens);
        let max = record.and_then(|r| r["contextWindowTokens"].as_u64());
        json!({"modelId":m.model_id,"modelMaximumContextTokens":max,"effectiveContextTokens":effective,"source":if effective.is_some(){"load_plan"}else{"unknown"},"agreesWithRequest":true})
    }).collect::<Vec<_>>();
    let claimed = claimed_with_receipts(ctx, native_catalog.iter().map(|m| m.id.clone()).collect(), &receipts);
    let browse=storage::read_json(&ctx.user_data.join("codevalanche-local-ai-browse-installs.json")).ok().flatten().filter(|v|v["format"]=="codevalanche-local-ai-browse-installs/v1").and_then(|v|v["installs"].as_array().cloned()).unwrap_or_default().iter().map(|s|json!({"modelId":s["modelId"],"tag":s["tag"],"label":super::browse::saved_label(s),"repoId":s["repoId"],"quant":s["quant"],"sizeBytes":s["sizeBytes"],"architecture":s["architecture"],"contextLength":s["contextLength"],"licenseId":s["licenseId"],"capabilities":s["capabilities"],"registeredAt":s["registeredAt"]})).collect::<Vec<_>>();
    let body = (
        json!({"ok":true,"status":status,"jobs":jobs,"availabilityPending":true,"localArtifacts":local_artifacts,"orphanedModelDirectories":orphans::orphans_list(&store,&claimed).iter().map(|o|o.to_json()).collect::<Vec<_>>(),"modelIndex":model_index::load(ctx),"importedInstallations":registry.iter().map(|r|json!({"tag":r.tag,"modelId":r.model_id,"label":r.label,"sizeBytes":r.size_bytes,"architecture":r.architecture,"importedAt":r.provenance.imported_at,"source":r.provenance.source})).collect::<Vec<_>>(),"browseInstalls":browse,"runtimeSettings":runtime_settings,"modelRuntimeSettings":model_settings,"inferenceRuntime":inference(ctx),"registryWriter":{"available":true,"code":null,"message":null},"modelContexts":model_contexts,"hardware":hardware,"firstRun":first_run(starter_id,&records,&jobs,&judgements),"runtime":runtime,"compatibility":records.iter().map(|r|compatibility(r["tag"].as_str().unwrap_or(""),&runtime,&fp,&json!(judgements))).collect::<Vec<_>>(),"installedLaunch":[],"error":null}),
    );
    let mut body = body.0;
    let Value::Object(usage) = super::store_usage::section(ctx, &store, &claimed) else {
        return Err(corrupt());
    };
    body.as_object_mut().ok_or_else(corrupt)?.extend(usage);
    Ok(body)
}
const STARTER_ID: &str = "creator-local:qwen3.8:27b";
const SMALL_STARTER_ID: &str = "creator-local:qwen3.5:9b";

/// The one model the first run offers. The large starter is guided at 64 GB of
/// memory (a PC sold with 64 reports a little less) or a workstation card; any
/// other computer, or one that could not be measured, is offered the small one.
/// A starter already being downloaded stays the starter.
fn starter_model_id(hw: &codevalanche_engine_control::hardware::HardwareProfile, jobs: &[Value]) -> &'static str {
    let downloading = [STARTER_ID, SMALL_STARTER_ID].into_iter().find(|id| jobs.iter().any(|job| is_starter_download(job, id)));
    downloading.unwrap_or(if hw.tier() == "workstation" || hw.total_ram_bytes.is_some_and(|ram| ram >= 58 << 30) {
        STARTER_ID
    } else {
        SMALL_STARTER_ID
    })
}
/// An unfinished download of this starter, named by its id or by its tag.
fn is_starter_download(job: &Value, id: &str) -> bool {
    job["modelId"].as_str().is_some_and(|model| model == id || Some(model) == id.strip_prefix("creator-local:"))
        && job["status"].as_str().is_some_and(|s| ["queued", "running", "paused", "failed"].contains(&s))
}

pub(super) fn first_run(
    id: &str,
    records: &[Value],
    jobs: &[Value],
    judgements: &BTreeMap<String, Value>,
) -> Value {
    let declarations = display_catalog();
    let starter = declarations["sections"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["models"].as_array().unwrap())
        .find(|m| m["modelId"] == id);
    let label = starter
        .and_then(|s| s["label"].as_str())
        .unwrap_or("the local model");
    let size = starter
        .and_then(|s| s["gguf"]["sizeBytes"].as_u64())
        .map(|n| bytes(n, 1000.))
        .or_else(|| {
            starter
                .and_then(|s| s["approximateSizeLabel"].as_str())
                .map(str::to_owned)
        })
        .unwrap_or_default();
    let judgement=judgements.get(id).cloned().unwrap_or_else(||json!({"verdict":"unverified","reason":format!("Codevalanche's Rust hardware authority did not return an admission receipt for {label}. Unverified is not a refusal - you can still install it.")}));
    let reason = judgement["reason"].as_str().unwrap_or("");
    let step = |name: &str,
                title: String,
                body: String,
                hardware: bool,
                primary: Value,
                secondary: Value,
                progress: Value| json!({"id":name,"satisfied":name=="ready","title":title,"body":body,"hardwareReason":if hardware{judgement["reason"].clone()}else{Value::Null},"hardwareVerdict":if hardware{judgement["verdict"].clone()}else{Value::Null},"primaryAction":primary,"secondaryAction":secondary,"progress":progress});
    let mut result = if !records.is_empty() {
        step(
            "ready",
            "Ready to build".into(),
            "Codevalanche has a model it can run.".into(),
            false,
            Value::Null,
            Value::Null,
            Value::Null,
        )
    } else if let Some(job) = jobs.iter().find(|job| is_starter_download(job, id)) {
        let completed = job["completedBytes"]
            .as_u64()
            .filter(|n| *n > 0)
            .map(|n| bytes(n, 1000.));
        let total = job["totalBytes"]
            .as_u64()
            .filter(|n| *n > 0)
            .map(|n| bytes(n, 1000.));
        let eta = job["etaSeconds"]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.)
            .map(|seconds| {
                if seconds < 60. {
                    format!("{:.0} sec", seconds.round())
                } else {
                    let minutes = (seconds / 60.).round() as u64;
                    if minutes < 60 {
                        format!("{minutes} min")
                    } else if minutes % 60 == 0 {
                        format!("{} hr", minutes / 60)
                    } else {
                        format!("{} hr {} min", minutes / 60, minutes % 60)
                    }
                }
            });
        let progress = json!({"status":job["status"],"percent":job["percent"],"completedLabel":completed,"totalLabel":total,"etaLabel":eta});
        let fallback = json!({"kind":"open_provider_settings","label":"Use an API key instead","modelId":null});
        match job["status"].as_str().unwrap_or("") {
            "failed" => {
                let error = job["error"]
                    .as_str()
                    .map(crate::trim_ecma)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("The download stopped before it completed.");
                let note = if job["resumable"] == true && completed.is_some() {
                    format!(" Codevalanche kept the {} it already downloaded and will continue from there.",completed.as_ref().unwrap())
                } else {
                    " Codevalanche will start the download again.".into()
                };
                step(
                    "local_model_downloading",
                    format!("{label} did not finish downloading"),
                    format!("{error}{note}"),
                    false,
                    json!({"kind":"retry_local_model","label":"Try again","modelId":job["modelId"]}),
                    fallback,
                    progress,
                )
            }
            "paused" => {
                let at = match (completed, total) {
                    (Some(done), Some(total)) => format!(" It stopped at {done} of {total}."),
                    _ => String::new(),
                };
                step("local_model_downloading",format!("{label} download is paused"),format!("Codevalanche is not downloading right now.{at} Resuming continues from where it stopped."),false,json!({"kind":"resume_local_model","label":"Resume download","modelId":job["modelId"]}),fallback,progress)
            }
            _ => {
                let measured = match (completed, total) {
                    (Some(done), Some(total)) => format!(
                        "{done} of {total} downloaded{}.",
                        eta.map(|eta| format!(", about {eta} left"))
                            .unwrap_or_default()
                    ),
                    _ => "Codevalanche is waiting for the download to report its first progress."
                        .into(),
                };
                step("local_model_downloading",format!("Downloading {label}"),format!("{measured} You can leave this page - the download continues, and Codevalanche can build as soon as it finishes."),false,Value::Null,json!({"kind":"open_local_ai_settings","label":"Manage the download","modelId":job["modelId"]}),progress)
            }
        }
    } else if starter.is_none() {
        step("connect_provider","Connect a provider to start building".into(),"Codevalanche has no local model it can offer on this version. Add an API key or sign in to a provider in Settings, then pick a model in the composer.".into(),false,json!({"kind":"open_provider_settings","label":"Open provider settings","modelId":null}),Value::Null,Value::Null)
    } else if judgement["verdict"] == "insufficient" {
        step("connect_provider","This PC cannot run Codevalanche's starter local model".into(),format!("{reason} Codevalanche will not start a {size} download it can already tell will not run. To build here, add a provider API key or sign in to a provider in Settings - a hosted model runs on the provider's hardware, not this PC."),true,json!({"kind":"open_provider_settings","label":"Open provider settings","modelId":null}),json!({"kind":"open_local_ai_settings","label":"See the full local model list","modelId":null}),Value::Null)
    } else {
        let model = starter.unwrap();
        let description = if model["agent"]["toolLoopReliable"] == true
            && model["agent"]["supportsCodeEdit"] == true
            && model["agent"]["qualityTier"]
                .as_u64()
                .is_some_and(|n| n >= 2)
        {
            "It can hold a conversation and edit files in your project."
        } else {
            "It answers questions and plans work on this PC. Editing files needs a stronger model, which Codevalanche offers once this one proves the setup works."
        };
        step("install_local_model","Install a model to build with".into(),format!("Codevalanche can install {label}, a {size} download that runs on this PC with no account and no API key. {reason} {description}"),true,json!({"kind":"install_local_model","label":format!("Install {label} ({size})"),"modelId":id}),json!({"kind":"open_provider_settings","label":"Use an API key instead","modelId":null}),Value::Null)
    };
    result["starterLaunch"] = json!({"modelId":id,"qualification":"not_required"});
    result
}
/// Every `splitParts` entry of a receipt names a plain file name beside the
/// first part whose length is its `sizeBytes`. A receipt without parts passes.
fn split_parts_complete(dir: &std::path::Path, receipt: &Value) -> bool {
    let Some(parts) = receipt.get("splitParts") else { return true };
    let Some(parts) = parts.as_array() else { return false };
    parts.iter().all(|part| {
        let (Some(file), Some(size)) = (part["file"].as_str(), part["sizeBytes"].as_u64()) else { return false };
        let plain = !file.is_empty() && !file.contains(['/', '\\']) && file != "." && file != "..";
        plain && fs::metadata(dir.join(file)).is_ok_and(|m| m.is_file() && m.len() == size)
    })
}
/// 6 Dec 2026 (1.1.79): the model folders the app still owns. Only the
/// catalog's ids were passed as "known", so every model installed from
/// Discover (`hf-*`, Qwen4 among them) was listed under "Unclaimed downloads"
/// with a Remove button that deleted it, even while it was loaded. A folder is
/// claimed by the catalog, by a valid store receipt (a finished download from
/// the catalog or Discover) or by a Discover install still on record.
pub(super) fn claimed_model_ids(ctx: &Context, catalog_ids: &[String]) -> Vec<String> {
    claimed_with_receipts(ctx, catalog_ids.to_vec(), &receipt_models(ctx))
}
fn claimed_with_receipts(ctx: &Context, mut ids: Vec<String>, receipts: &[CatalogEntry]) -> Vec<String> {
    ids.extend(receipts.iter().map(|m| m.id.clone()));
    let browse = storage::read_json(&ctx.user_data.join("codevalanche-local-ai-browse-installs.json")).ok().flatten();
    ids.extend(
        browse
            .iter()
            .flat_map(|v| v["installs"].as_array().into_iter().flatten())
            .filter_map(|install| install["id"].as_str().map(str::to_owned)),
    );
    ids.sort();
    ids.dedup();
    ids
}
pub(super) fn receipt_models(ctx: &Context) -> Vec<CatalogEntry> {
    let Ok(store) = model_store(ctx) else {
        return vec![];
    };
    receipt_models_at(&store)
}
fn receipt_models_at(store: &Path) -> Vec<CatalogEntry> {
    let mut models = Vec::new();
    for entry in fs::read_dir(store)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let Some(receipt) = storage::read_json(&path.join("model.json")).ok().flatten() else {
            continue;
        };
        let Some(model) = codevalanche_engine_control::store::read_store_receipt_entry(&path)
        else {
            continue;
        };
        let file = path.join(&model.file);
        if !matches!(storage::read_bytes(&file,0),Err(e)if e=="profile_file_too_large") {
            continue;
        }
        if fs::metadata(file).map(|m| m.len()).ok() != Some(model.size_bytes) {
            continue;
        }
        // COR-W: a split set is installed only with EVERY part at its size.
        // Only the first part was checked, so a set with a part missing or
        // cut short was offered in the composer and the engine then failed
        // with "could not start".
        if !split_parts_complete(&path, &receipt) {
            continue;
        }
        models.push(model);
    }
    models.sort_by(|a, b| a.tag.cmp(&b.tag));
    models
}
#[cfg(test)]
mod video_memory_tests {
    use super::*;
    #[test]
    fn a_loaded_model_counts_as_free_only_when_the_card_was_measured() {
        assert_eq!(free_once_closed(Some(16), Some(1), 0), Some(1));
        assert_eq!(free_once_closed(Some(16), Some(1), 12), Some(13));
        assert_eq!(free_once_closed(Some(16), Some(1), 20), Some(16));
        assert_eq!(free_once_closed(Some(16), None, 12), None);
    }
}
