use super::evidence::Observation;
use crate::{
    accounts::{
        self,
        profiles::{self, Provider},
    },
    Context,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
pub fn qualification_harness_proof(harness: &str, row: &Value) -> Value {
    let reason = match row["state"].as_str() {
        Some("missing") => Some("absent"),
        Some("unsupported") => Some("unsupported_platform"),
        Some("installed" | "auth_required" | "ready") => {
            if row["executablePath"].as_str().is_none_or(str::is_empty) {
                Some("not_executable")
            } else {
                match row["compatibility"]["kind"].as_str() {
                    Some("supported" | "not_asserted") => None,
                    Some("unsupported") => Some("stale"),
                    _ => Some("not_executable"),
                }
            }
        }
        _ => Some("not_executable"),
    };
    json!({"harnessId":harness,"executable":reason.is_none(),"reason":reason})
}
pub fn withdraw_catalog_misses(
    model_id: &str,
    availability: &[Value],
    codex_catalog: &[String],
    qualified_api: bool,
) -> Vec<Value> {
    let Some((driver, slug)) = model_id.split_once(':') else {
        return availability.to_vec();
    };
    if !["codex", "openai"].contains(&driver)
        || slug == "codevalanche-harness-default"
        || codex_catalog.is_empty()
        || qualified_api && model_id == "openai:gpt-6.1-sol"
    {
        return availability.to_vec();
    }
    let slug = crate::trim_ecma(slug).to_lowercase();
    let named = codex_catalog.iter().any(|id| {
        crate::trim_ecma(id.split_once(':').map(|(_, slug)| slug).unwrap_or(id)).to_lowercase()
            == slug
    });
    availability.iter().map(|row|if !named&&row["harnessId"]=="codex"&&row["executable"]==true{json!({"harnessId":"codex","executable":false,"reason":"model_not_in_harness_catalog"})}else{row.clone()}).collect()
}
pub fn qualified_openai_runtime(inventory: Option<&Value>) -> bool {
    let Some(cli) = inventory
        .and_then(|v| v["providers"].as_array())
        .and_then(|rows| {
            rows.iter()
                .find_map(|r| (r["cli"]["cliId"] == "codex").then_some(&r["cli"]))
        })
    else {
        return false;
    };
    if qualification_harness_proof("codex", cli)["executable"] != true {
        return false;
    }
    let Some(version) = cli["detectedVersion"].as_str() else {
        return false;
    };
    let version = crate::trim_ecma(version)
        .strip_prefix('v')
        .unwrap_or(crate::trim_ecma(version));
    let mut rest = version;
    let mut triple = [0u64; 3];
    for (index, part) in triple.iter_mut().enumerate() {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 6 {
            return false;
        }
        let Ok(value) = rest[..digits].parse() else {
            return false;
        };
        *part = value;
        rest = &rest[digits..];
        if index < 2 {
            let Some(next) = rest.strip_prefix('.') else {
                return false;
            };
            rest = next;
        }
    }
    !rest.starts_with('.') && triple >= [0, 160, 0]
}

pub(super) fn native_harness_proof(ctx: &Context, harness: &str, provider: Provider) -> Value {
    let executable = accounts::process::executable(ctx, provider).is_some();
    json!({"harnessId":harness,"executable":executable,"reason":if executable{Value::Null}else{json!("absent")}})
}
#[cfg(feature = "qualification")]
fn owned_claude_qualification_proof(row: &Value, matched_executable: bool) -> Value {
    let proof = qualification_harness_proof("claude-code", row);
    if proof["executable"] == true && !matched_executable {
        return qualification_harness_proof("claude-code", &Value::Null);
    }
    proof
}
#[cfg(feature = "qualification")]
pub(super) fn selected_claude_harness_proof(ctx: &Context, current: Option<Value>) -> Value {
    use crate::qualification::{discovery::REPORT_BUDGET, qualify_cli};
    use std::{path::Path, sync::atomic::AtomicBool, time::Instant};

    let owned = accounts::process::owned_executable(ctx, Provider::Claude);
    let row = match (current, owned.as_ref()) {
        (Some(row), _) => row,
        (None, None) => return qualification_harness_proof("claude-code", &json!({"state":"missing"})),
        (None, Some(_)) => {
            let deadline = Instant::now() + REPORT_BUDGET;
            let cancelled = AtomicBool::new(false);
            match qualify_cli(ctx, "claude", &cancelled, deadline) {
                Ok(row) if Instant::now() < deadline => row,
                _ => return qualification_harness_proof("claude-code", &Value::Null),
            }
        }
    };
    let declared = row["executablePath"].as_str().map(Path::new);
    let matched = matches!(
        (
            declared.and_then(|path| path.canonicalize().ok()),
            owned.as_ref().and_then(|executable| executable.path.canonicalize().ok()),
        ),
        (Some(candidate), Some(expected)) if candidate == expected
    );
    owned_claude_qualification_proof(&row, matched)
}
#[cfg(not(feature = "qualification"))]
pub(super) fn selected_claude_harness_proof(ctx: &Context) -> Value {
    native_harness_proof(ctx, "claude-code", Provider::Claude)
}
#[cfg(all(test, feature = "qualification"))]
#[test]
fn scoped_claude_rejects_unqualified_or_different_executable() {
    let row = |state: &str, compatibility: &str| {
        json!({"state":state,"executablePath":"synthetic-claude","compatibility":{"kind":compatibility}})
    };
    for (state, compatibility) in [
        ("error", "not_asserted"),
        ("unsupported", "unsupported"),
        ("ready", "unsupported"),
    ] {
        let proof = owned_claude_qualification_proof(&row(state, compatibility), true);
        assert_eq!(proof["executable"], false);
    }
    let row = row("auth_required", "not_asserted");
    assert_eq!(owned_claude_qualification_proof(&row, false)["executable"], false);
    assert_eq!(owned_claude_qualification_proof(&row, true)["executable"], true);
}

// The session and admission layer have already agreed on these descriptors.
// Never fill missing rows, limits or effort choices from the shipped catalog.
pub(super) fn coding_plan_rows(models: &[super::zcode::shared::ConfirmedModel]) -> Vec<Value> {
    let mut counts = BTreeMap::new();
    for model in models {
        *counts.entry(model.model_id.as_str()).or_insert(0usize) += 1;
    }
    models
        .iter()
        .filter_map(|model| {
            let id = model.model_id.as_str();
            if counts.get(id) != Some(&1)
                || id.is_empty()
                || id.contains(':')
                || model.native_id.to_ascii_lowercase() != id
                || model.context_window == 0
                || model.max_output_tokens == 0
                || model.default_reasoning_effort.as_ref().is_some_and(|default| {
                    !model.reasoning_efforts.contains(default)
                })
            {
                return None;
            }
            let mut row = json!({
                "providerId":"zai-plan",
                "id":format!("zai-plan:{id}"),
                "label":format!("{} (Coding Plan)", model.native_id),
                "declaredWindowTokens":model.context_window
            });
            if !model.reasoning_efforts.is_empty() {
                row["reasoningEfforts"] = json!(model.reasoning_efforts);
            }
            if let Some(default) = &model.default_reasoning_effort {
                row["defaultReasoningEffort"] = json!(default);
            }
            Some(row)
        })
        .collect()
}

pub(super) fn coding_plan_runnable(item: &Observation) -> bool {
    item.id() == "zai-plan"
        && item.definition["kind"] == "remote_subscription"
        && item.activation != "disabled"
        && item.effective_enabled
        && !item.discovered.is_empty()
        && item.status["status"] == "ready"
        && item.status["connection"]["kind"] == "runnable"
        && item.runtime["providerId"] == "zai-plan"
        && item.runtime["status"] == "ready"
        && item.runtime["connection"]["kind"] == "runnable"
        && item.runtime["connection"]["providerId"] == "zai-plan"
        && item.runtime["accountRef"].is_null()
        && item.runtime["capabilities"]["textChat"] == true
        && item.runtime["capabilities"]["externalAgent"] == true
}

// The inventory runtime and its private evidence must come from the same
// observation. An expired or startup entry cannot authorize a model.
pub(super) fn restore_coding_plan(item: &mut Observation, rows: Option<&[Value]>) {
    if item.id() != "zai-plan" || item.status["status"] != "ready" {
        return;
    }
    if let Some(rows) = rows {
        item.discovered = rows.to_vec();
        item.status["modelCount"] = json!(rows.len());
    } else {
        item.status["status"] = json!("degraded");
        item.status["connection"] = json!({
            "kind":"checking","providerId":"zai-plan","reason":"no-evidence"
        });
    }
}

pub fn harness_proofs(
    ctx: &Context,
    inventory: Option<&Value>,
    items: &[Observation],
) -> BTreeMap<String, Value> {
    let mut proofs = BTreeMap::new();
    for (harness, provider) in [
        ("codex", Provider::Codex),
        ("claude-code", Provider::Claude),
    ] {
        proofs.insert(harness.to_string(), native_harness_proof(ctx, harness, provider));
    }
    #[cfg(feature = "qualification")]
    let report=inventory.map(|v|json!({"clis":v["providers"].as_array().into_iter().flatten().filter_map(|row|row.get("cli")).filter(|cli|cli.is_object()).cloned().collect::<Vec<_>>()})).or_else(||crate::qualification::qualify_all(ctx).ok());
    #[cfg(feature = "qualification")]
    if let Some(report) = report {
        if let Some(clis) = report["clis"].as_array() {
            for (harness, cli) in [
                ("codex", "codex"),
                ("claude-code", "claude"),
                ("gemini-cli", "gemini"),
            ] {
                if let Some(row) = clis.iter().find(|r| r["cliId"] == cli) {
                    proofs.insert(harness.into(), qualification_harness_proof(harness, row));
                }
            }
        }
    }
    #[cfg(not(feature = "qualification"))]
    let _ = inventory;
    let zcode = items.iter().any(coding_plan_runnable);
    proofs.insert("zcode".into(),json!({"harnessId":"zcode","executable":zcode,"reason":if zcode{Value::Null}else{json!("not_executable")}}));
    proofs
}
pub fn availability(
    ctx: &Context,
    id: &str,
    declarations: &Value,
    proofs: &BTreeMap<String, Value>,
) -> Vec<Value> {
    let packaged = ctx
        .env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
        .is_some_and(|s| !crate::trim_ecma(s).is_empty());
    declarations["harnesses"][id][if packaged { "packaged" } else { "development" }]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|h| {
            proofs
                .get(h)
                .cloned()
                .unwrap_or_else(|| json!({"harnessId":h,"executable":false,"reason":"absent"}))
        })
        .collect()
}
pub fn binding(memory: Option<&Value>, id: &str, declared: &Value, available: &[Value]) -> Option<String> {
    let registry = declared["harnesses"][id]["default"].as_str()?;
    let remembered = memory
        .filter(|m| m["format"] == "codevalanche.desktop.harness_choice_memory.v1")
        .and_then(|m| m["choices"].as_array())
        .and_then(|rows| rows.iter().take(64).find(|r| r["driverId"] == id))
        .and_then(|r| r["harnessId"].as_str());
    let executable = available
        .iter()
        .filter(|r| r["executable"] == true)
        .collect::<Vec<_>>();
    remembered
        .and_then(|h| executable.iter().find(|r| r["harnessId"] == h))
        .or_else(|| executable.iter().find(|r| r["harnessId"] == registry))
        .or(executable.first())
        .and_then(|r| r["harnessId"].as_str())
        .or(Some(registry))
        .map(str::to_string)
}
pub fn peers(ctx: &Context, item: &Observation, connection: &str) -> Option<Value> {
    let provider = match item.id() {
        "codex" => Provider::Codex,
        "anthropic-cli" => Provider::Claude,
        _ => return None,
    };
    let alias = item.runtime["accountRef"]
        .as_str()
        .filter(|s| !crate::trim_ecma(s).is_empty())
        .unwrap_or("Default account");
    let mut peers = vec![
        json!({"connectionId":connection,"profileId":"default","alias":alias,"isActive":true}),
    ];
    #[cfg(all(test, feature = "connections"))]
    super::metadata_tests::PEER_READS.set(super::metadata_tests::PEER_READS.get() + 1);
    for row in profiles::list(ctx, provider) {
        if let Some(id) = row["connectionId"].as_str() {
            if peers.iter().any(|r| r["connectionId"] == id) {
                continue;
            }
            peers.push(json!({"connectionId":id,"profileId":row["profileId"],"alias":row["alias"],"isActive":false}));
        }
    }
    Some(json!(peers))
}
/// The newest known version of the same Claude family, for a version this build
/// does not know: its window stands until the first run reports the real one.
fn claude_relative<'a>(rows: &'a [Value], id: &str) -> Option<&'a Value> {
    let named = |id: &str| -> Option<(String, Vec<u32>)> {
        let mut parts = id.strip_prefix("claude:claude-")?.split('-');
        let family = parts.next()?.to_owned();
        let version = parts.map_while(|part| (part.len() < 8).then(|| part.parse().ok())?).collect::<Vec<_>>();
        (!version.is_empty()).then_some((family, version))
    };
    let (family, _) = named(id)?;
    rows.iter()
        .filter_map(|row| Some((named(row["id"].as_str()?)?, row)))
        .filter(|((other, _), _)| *other == family)
        .max_by(|((_, a), _), ((_, b), _)| a.cmp(b))
        .map(|(_, row)| row)
}
#[cfg(test)]
#[test]
fn a_claude_version_this_build_does_not_know_takes_its_familys_newest_window() {
    let rows = [("claude:claude-opus-5", 200_000), ("claude:claude-opus-5-5", 1_000_000), ("claude:claude-haiku-4-5-20251001", 200_000)]
        .map(|(id, tokens)| json!({"id":id,"declaredWindowTokens":tokens}));
    let tokens = |id: &str| claude_relative(&rows, id).map(|row| row["declaredWindowTokens"].clone());
    assert_eq!(tokens("claude:claude-opus-9"), Some(json!(1_000_000)));
    assert_eq!(tokens("claude:claude-haiku-9-1"), Some(json!(200_000)));
    assert_eq!(tokens("claude:claude-newfamily-1"), None);
    assert_eq!(tokens("codex:gpt-9"), None);
}
pub fn window(
    ctx: &Context,
    windows: &std::cell::OnceCell<Option<Value>>,
    id: &str,
    harness: Option<&str>,
    declarations: &Value,
) -> Option<Value> {
    #[cfg(feature = "local-ai")]
    if let Some(tag) = id.strip_prefix("creator-local:") {
        if let Some(mut window) = crate::local_ai::model_window(ctx, tag) {
            window["format"] = json!("codevalanche.local_engine.context_window.v1");
            window["selectedModelId"] = json!(id);
            return Some(window);
        }
    }
    let driver = id.split_once(':')?.0;
    let canonical = if driver == "claude" {
        id.replacen("claude:", "anthropic-cli:", 1)
    } else {
        id.to_string()
    };
    let native = (harness == Some("codex") && ["codex", "openai"].contains(&driver))
        || (harness == Some("claude-code")
            && ["claude", "anthropic-cli", "anthropic"].contains(&driver));
    let learned = native
        .then(|| windows.get_or_init(|| profiles::read(&ctx.user_data.join("learned-model-windows.json"))))
        .and_then(Option::as_ref)
        .filter(|d| d["format"] == "codevalanche.desktop.learned_model_windows.v1")
        .and_then(|d| d["entries"].as_array())
        .and_then(|rows| {
            rows.iter().take(64).find(|r| {
                r["modelId"] == canonical
                    && r["harnessId"].as_str() == harness
                    && r["observedAt"]
                        .as_str()
                        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                        .is_some()
            })
        })
        .and_then(|r| r["windowTokens"].as_u64())
        .filter(|n| *n > 0 && *n <= 100_000_000);
    let rows = declarations["models"].as_array()?;
    let declared = rows
        .iter()
        .find(|r| r["id"] == id)
        .or_else(|| claude_relative(rows, id))
        .and_then(|r| r["declaredWindowTokens"].as_u64());
    let tokens = if native {
        learned.or(declared)
    } else {
        declared
    }
    .or_else(|| {
        if ["creator-local", "lmstudio", "openai-compatible-local"].contains(&driver) {
            None
        } else if id.to_ascii_lowercase().ends_with("[1m]") {
            Some(1_000_000)
        } else {
            match harness {
                Some("codex") => Some(258_400),
                Some("claude-code") => Some(200_000),
                _ => None,
            }
        }
    })?;
    Some(declared_window(id, tokens))
}

pub(super) fn declared_window(id: &str, tokens: u64) -> Value {
    json!({"format":"codevalanche.local_engine.context_window.v1","selectedModelId":id,"maxTokens":tokens,"effectiveTokens":null,"effectiveSource":null,"effectiveLimitedBy":null,"modelWindowOnly":true})
}
