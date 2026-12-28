//! The vocabularies the inventory projection reads, as Node declares them:
//! `lib/ai/providerIdentity.ts` (driver ids and aliases),
//! `codevalancheProviderContracts.ts` (`classifyCodevalancheModelSelection`),
//! `codevalancheHarnessRegistry.ts` (the integrated harnesses a route may name),
//! `codevalancheHarnessDefaultModel.ts` and `codevalancheDedicatedAcpAgent.ts`.
//! The oracle pins every table by running Node's own functions over it.
use super::jw::{obj, s};
use crate::configured::ojson::J;
use crate::trim_ecma;

/// The driver and harness vocabularies come from the one registry
/// (`codevalanche-harness-registry`); this module keeps no copy of them.
use crate::harness;

/// `CODEVALANCHE_HARNESS_IDS`: whether `value` names a declared harness.
pub fn is_harness_id(value: &str) -> bool {
    harness::ids().iter().any(|id| id == value)
}
pub const DESCRIPTOR_SOURCES: [&str; 4] = ["static-snapshot", "live-discovery", "custom", "unavailable"];
const HARNESS_DEFAULT_MODEL_ID: &str = "codevalanche-harness-default";

pub fn is_driver_id(value: &str) -> bool {
    harness::is_provider_driver_id(value)
}

/// `resolveCodevalancheProviderDriverAlias`: canonical, model-prefix or persisted spelling.
pub fn resolve_driver(value: &str) -> Option<&'static str> {
    harness::driver_alias(value)
}

/// `classifyCodevalancheModelSelection`, as far as the projection reads it.
#[derive(Debug, PartialEq, Eq)]
pub enum Selection {
    Qualified { driver: &'static str, model: String },
    Other,
}
pub fn classify(value: &str) -> Selection {
    match harness::classify_selection(value) {
        harness::Selection::Qualified { driver_id, model_id } => match resolve_driver(&driver_id) {
            Some(driver) => Selection::Qualified { driver, model: model_id },
            None => Selection::Other,
        },
        _ => Selection::Other,
    }
}

/// `isCodevalancheHarnessDefaultModelId`: the bare id or any `<driver>:` spelling.
pub fn is_harness_default_model_id(value: &str) -> bool {
    let trimmed = trim_ecma(value);
    if trimmed.is_empty() {
        return false;
    }
    let bare = trimmed.split_once(':').map_or(trimmed, |(_, bare)| bare);
    bare.to_lowercase() == HARNESS_DEFAULT_MODEL_ID
}

/// The integrated, packaged harnesses of `CODEVALANCHE_HARNESS_REGISTRY` in
/// registry order, with the drivers each binds locally and as a cloud route.
fn packaged_harnesses() -> impl Iterator<Item = &'static harness::Descriptor> {
    harness::descriptors().iter().filter(|d| d.integrated() && d.packaged_availability != "development_only")
}

/// `codevalancheConfiguredRouteReferences`.
pub fn route_references(driver_id: &str, kind: &str, harness: Option<&str>) -> Vec<J> {
    let Some(driver) = resolve_driver(driver_id) else { return Vec::new() };
    let mut routes = Vec::new();
    let route = |surface: &str, harness: J| obj(vec![("surface", s(surface)), ("harnessId", harness), ("evidence", s("descriptor")), ("qualification", s("unverified"))]);
    if kind == "api_key" || kind == "local" {
        routes.push(route("text_chat", J::Null));
    }
    for d in packaged_harnesses() {
        let declared = match harness {
            Some(harness) => d.id == harness,
            None if kind == "local" => d.local_dispatch_driver_ids.iter().any(|id| id == driver),
            None => d.compatible_cloud_driver_ids.iter().any(|id| id == driver),
        };
        if declared {
            routes.push(route("external_agent", s(&d.id)));
        }
    }
    routes
}

/// `codevalancheDedicatedAcpAgentOffered`: Muse Code is never offered on Windows.
pub fn acp_agent_offered(agent_id: &str, platform: &str) -> bool {
    !(platform == "win32" && (agent_id == "muse" || agent_id == "dedicated:muse"))
}

/// `codevalancheExternalAgentRoute(agentId).driverId`.
pub fn external_agent_driver(agent_id: &str) -> &'static str {
    match agent_id {
        "dedicated:pi" => "pi",
        "dedicated:muse" => "muse",
        "dedicated:opencode" => "opencode",
        _ => "acp",
    }
}

/// The slot each driver's managed configuration is keyed by.
pub fn managed_slot(driver: &str) -> Option<&'static str> {
    Some(match driver {
        "codex" => "codex-primary",
        "anthropic-cli" => "claude-primary",
        "gemini" => "gemini-primary",
        "zai-plan" => "zcode-primary",
        "kimi" => "kimi-primary",
        "creator-local" => "creator-local",
        "lmstudio" => "lmstudio",
        "openai-compatible-local" => "openai-compatible-local",
        _ => return None,
    })
}

#[cfg(test)]
mod registry_tables {
    //! The tables this module used to declare by hand (1.1.36), kept here only
    //! as evidence that reading them from the registry changed no answer.
    use super::*;

    const DRIVER_IDS_1_1_36: [&str; 20] = [
        "openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai", "zai-plan", "moonshot", "meta", "openrouter", "creator-local",
        "lmstudio", "openai-compatible-local", "openai-compatible-cloud", "acp", "opencode", "pi", "muse",
    ];
    const HARNESS_IDS_1_1_36: [&str; 10] = ["claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode", "grok", "acp", "opencode", "pi", "muse"];
    const HARNESSES_1_1_36: [(&str, &[&str], &[&str]); 8] = [
        ("opencode", &[], &["opencode"]),
        ("pi", &[], &["pi"]),
        ("muse", &[], &["muse"]),
        ("acp", &[], &["acp"]),
        ("zcode", &[], &["zai-plan"]),
        ("claude-code", &["creator-local", "lmstudio", "openai-compatible-local"], &["anthropic-cli", "anthropic", "deepseek", "zai", "moonshot"]),
        ("codex", &["creator-local", "lmstudio", "openai-compatible-local"], &["codex", "openai", "grok", "meta", "openrouter"]),
        ("gemini-cli", &[], &["gemini"]),
    ];
    fn old_resolve(value: &str) -> Option<&'static str> {
        let normalized = trim_ecma(value).to_lowercase();
        if let Some(id) = DRIVER_IDS_1_1_36.iter().find(|id| **id == normalized) {
            return Some(id);
        }
        match normalized.as_str() {
            "claude" | "claude-cli" => Some("anthropic-cli"),
            "codevalanche-local" => Some("creator-local"),
            _ => None,
        }
    }
    const PROBES: [&str; 16] = ["", "unknown", "CODEX", " codex ", "claude", "Claude-CLI", "codevalanche-local", "creator-local", "grok-build", "kimi", "acp", "dedicated:pi", "ZAI-PLAN", "\u{feff}meta", "openai-compatible-cloud", "muse "];

    #[test]
    fn driver_and_harness_ids_match_the_registry() {
        for id in DRIVER_IDS_1_1_36.iter().chain(PROBES.iter()) {
            assert_eq!(is_driver_id(id), DRIVER_IDS_1_1_36.contains(id), "{id:?}");
            assert_eq!(resolve_driver(id), old_resolve(id), "{id:?}");
        }
        for id in HARNESS_IDS_1_1_36.iter().chain(PROBES.iter()) {
            assert_eq!(is_harness_id(id), HARNESS_IDS_1_1_36.contains(id), "{id:?}");
        }
    }

    #[test]
    fn classification_is_unchanged() {
        for value in ["auto", " Codevalanche-Auto ", "codex:gpt-5", "CLAUDE:opus", "claude-cli:sonnet", "codevalanche-local:qwen", "nope:x", "codex:", "plain", ":x", "openai:gpt:5"] {
            let old = {
                let trimmed = trim_ecma(value);
                if matches!(trimmed.to_lowercase().as_str(), "auto" | "codevalanche-auto") {
                    Selection::Other
                } else if let Some(sep) = trimmed.find(':') {
                    match old_resolve(&trimmed[..sep]) {
                        Some(driver) if !trimmed[sep + 1..].is_empty() => Selection::Qualified { driver, model: trimmed[sep + 1..].to_owned() },
                        _ => Selection::Other,
                    }
                } else {
                    Selection::Other
                }
            };
            assert_eq!(classify(value), old, "{value:?}");
        }
    }

    #[test]
    fn route_references_are_unchanged() {
        let old = |driver_id: &str, kind: &str, harness: Option<&str>| -> Vec<String> {
            let Some(driver) = old_resolve(driver_id) else { return Vec::new() };
            HARNESSES_1_1_36
                .iter()
                .filter(|(id, local, cloud)| match harness {
                    Some(h) => *id == h,
                    None if kind == "local" => local.contains(&driver),
                    None => cloud.contains(&driver),
                })
                .map(|(id, _, _)| id.to_string())
                .collect()
        };
        let agents = |routes: Vec<J>| -> Vec<String> {
            routes.iter().filter_map(|r| match r {
                J::Obj(fields) => fields.iter().find(|(k, _)| k == "harnessId").and_then(|(_, v)| if let J::Str(s) = v { Some(s.clone()) } else { None }),
                _ => None,
            }).collect()
        };
        for driver in DRIVER_IDS_1_1_36.iter().chain(PROBES.iter()) {
            for kind in ["api_key", "local", "managed_account"] {
                assert_eq!(agents(route_references(driver, kind, None)), old(driver, kind, None), "{driver:?} {kind}");
                for harness in HARNESS_IDS_1_1_36 {
                    assert_eq!(agents(route_references(driver, kind, Some(harness))), old(driver, kind, Some(harness)), "{driver:?} {kind} {harness}");
                }
            }
        }
    }
}
