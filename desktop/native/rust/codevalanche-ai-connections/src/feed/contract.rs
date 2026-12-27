//! `lib/ai/codevalancheConfiguredConnections.ts`: the zod contract the feed
//! parses its inventory with. A value that fails it never reaches the wire
//! (`invalid_snapshot`), so this checks every strict shape, length, enum and
//! the `superRefine` coherence rules of an entry.
use super::jw::{array, text};
use super::tables::{classify, is_driver_id, is_harness_id, Selection, DESCRIPTOR_SOURCES};
use crate::configured::{ojson::J, schema};
use std::collections::HashSet;

const CREDENTIAL_PROVIDERS: [&str; 11] = ["anthropic", "openai", "gemini", "openrouter", "deepseek", "grok", "zai", "moonshot", "meta", "groq", "openai-compatible-cloud"];
const SOURCE_STATES: [&str; 4] = ["current", "stale", "cold", "unavailable"];
const KINDS: [&str; 5] = ["api_key", "managed_account", "native_account", "local", "external_agent"];
const METHODS: [&str; 4] = ["api_key", "official_login", "local", "unknown"];
const FRESHNESS: [&str; 3] = ["current", "stale", "unknown"];
const REASONS: [&str; 26] = [
    "configuration_draft", "configuration_saved", "configuration_unsupported", "configuration_pending", "configuration_unreadable", "credential_saved", "credential_missing",
    "credential_metadata_unknown", "authentication_not_verified", "runtime_not_observed", "runtime_metadata_invalid", "runtime_binding_mismatch",
    "runtime_cold", "runtime_connection_missing", "runtime_loaded", "runtime_credential_missing", "runtime_fenced", "observation_stale",
    "observation_unknown", "installation_not_observed", "catalog_not_observed", "probe_not_performed", "configured_policy_allowed",
    "configured_disabled", "role_not_qualified", "owner_observation",
];

fn units(value: &str) -> usize {
    value.encode_utf16().count()
}
fn driver(value: Option<&J>) -> Option<&str> {
    value.and_then(J::as_str).filter(|d| is_driver_id(d) || CREDENTIAL_PROVIDERS.contains(d) || *d == "kimi")
}
fn string_between(value: Option<&J>, min: usize, max: usize) -> Option<&str> {
    value.and_then(J::as_str).filter(|t| (min..=max).contains(&units(t)))
}
fn one_of<'a>(value: Option<&'a J>, set: &[&str]) -> Option<&'a str> {
    value.and_then(J::as_str).filter(|t| set.contains(t))
}
fn revision(value: Option<&J>) -> Option<u64> {
    value.and_then(schema::revision)
}
fn nullable<'a, T>(value: Option<&'a J>, check: impl Fn(&'a J) -> Option<T>) -> Option<Option<T>> {
    match value? {
        J::Null => Some(None),
        other => check(other).map(Some),
    }
}
fn keys(value: &J) -> Vec<&str> {
    match value {
        J::Obj(entries) => entries.iter().map(|(k, _)| k.as_str()).collect(),
        _ => Vec::new(),
    }
}
fn strict(value: &J, required: &[&str], optional: &[&str]) -> bool {
    schema::exact(value, required, optional).is_some()
}
fn opaque_ref(value: &J) -> Option<(String, String)> {
    strict(value, &["credentialId", "version"], &[]).then_some(())?;
    Some((schema::opaque(value.get("credentialId")?)?, schema::opaque(value.get("version")?)?))
}
fn mode_text(value: &str) -> bool {
    value == crate::trim_ecma(value) && value.chars().all(|c| {
        let code = c as u32;
        code >= 32 && (code < 127 || code > 159) || code > 0xffff
    })
}

fn axis(value: Option<&J>, states: &[&str]) -> bool {
    value.is_some_and(|v| {
        strict(v, &["state", "freshness", "reason"], &[])
            && one_of(v.get("state"), states).is_some()
            && one_of(v.get("freshness"), &FRESHNESS).is_some()
            && one_of(v.get("reason"), &REASONS).is_some()
    })
}

/// `CodevalancheConfiguredConnectionStateSchema`.
fn state_vector(v: &J) -> bool {
    strict(
        v,
        &["connectionId", "providerId", "configRevision", "activationId", "credentialRef", "runtimeRevision", "mutationState", "revision", "observedAt", "freshness",
          "configuration", "install", "auth", "catalog", "probe", "policy", "role", "credential"],
        &[],
    ) && v.get("connectionId").and_then(J::as_str).is_some_and(schema::instance_id_str)
        && driver(v.get("providerId")).is_some()
        && nullable(v.get("configRevision"), schema::revision).is_some()
        && nullable(v.get("activationId"), |j| j.as_str().filter(|t| (1..=128).contains(&units(t)))).is_some()
        && nullable(v.get("credentialRef"), |j| opaque_ref(j)).is_some()
        && nullable(v.get("runtimeRevision"), schema::revision).is_some()
        && one_of(v.get("mutationState"), &["idle", "prepared", "mutation_pending"]).is_some()
        && revision(v.get("revision")).is_some()
        && v.get("observedAt").is_some_and(schema::datetime)
        && one_of(v.get("freshness"), &FRESHNESS).is_some()
        && axis(v.get("configuration"), &["draft", "saved", "invalid", "unsupported_version"])
        && axis(v.get("install"), &["unknown", "absent", "preparing", "installed", "incompatible", "update_available", "failed"])
        && axis(v.get("auth"), &["not_required", "missing", "pending", "authenticated", "expired", "unknown"])
        && axis(v.get("catalog"), &["not_loaded", "discovered", "fallback", "user_declared", "stale"])
        && axis(v.get("probe"), &["untested", "checking", "verified", "failed", "inconclusive"])
        && axis(v.get("policy"), &["unknown", "allowed", "disabled", "disabled_for_project", "revoked", "account_restricted", "temporarily_unavailable"])
        && axis(v.get("role"), &["not_qualified", "qualified", "degraded", "temporarily_unavailable"])
        && v.get("credential").is_some_and(|c| {
            strict(c, &["saved", "loaded"], &[]) && axis(c.get("saved"), &["saved", "missing", "unknown"]) && axis(c.get("loaded"), &["loaded", "not_loaded", "unknown"])
        })
}

/// `CodevalancheConfiguredConnectionVerificationSchema`.
pub fn verification_ok(v: &J) -> bool {
    let (Some(context), Some(receipt)) = (v.get("descriptiveVerificationContext"), v.get("receipt")) else { return false };
    if !strict(v, &["descriptiveVerificationContext", "receipt"], &[]) {
        return false;
    }
    let identity = |j: Option<&J>| string_between(j, 1, 128).is_some();
    let shape = strict(
        context,
        &["providerId", "connectionId", "configRevision", "credentialRef", "activationId", "storeEpoch", "runtimeRevision", "policyId", "policyRevision", "context", "authorityGeneration", "observationGeneration"],
        &[],
    ) && driver(context.get("providerId")).is_some()
        && context.get("connectionId").and_then(J::as_str).is_some_and(schema::instance_id_str)
        && nullable(context.get("configRevision"), schema::revision).is_some()
        && nullable(context.get("credentialRef"), |j| opaque_ref(j)).is_some()
        && nullable(context.get("activationId"), |j| j.as_str().filter(|t| (1..=128).contains(&units(t)))).is_some()
        && identity(context.get("storeEpoch"))
        && identity(context.get("runtimeRevision"))
        && identity(context.get("policyId"))
        && revision(context.get("policyRevision")).is_some()
        && identity(context.get("authorityGeneration"))
        && revision(context.get("observationGeneration")).is_some()
        && context.get("context").is_some_and(|c| {
            strict(c, &["routeId", "methodId", "environmentId", "accountId", "selectionId", "scopeId"], &[])
                && identity(c.get("routeId"))
                && identity(c.get("methodId"))
                && identity(c.get("environmentId"))
                && nullable(c.get("accountId"), |j| j.as_str().filter(|t| (1..=128).contains(&units(t)))).is_some()
                && nullable(c.get("selectionId"), |j| j.as_str().filter(|t| (1..=512).contains(&units(t)))).is_some()
                && identity(c.get("scopeId"))
        })
        && strict(receipt, &["state", "facet", "effects", "observedAtMs"], &[])
        && one_of(receipt.get("state"), &["untested", "checking", "verified", "failed", "inconclusive"]).is_some()
        && nullable(receipt.get("facet"), |j| j.as_str().filter(|t| ["catalog", "authentication", "execution"].contains(t))).is_some()
        && matches!(receipt.get("effects"), Some(J::Arr(items)) if items.iter().all(|e| e.as_str().is_some_and(|t| t == "network" || t == "inference")))
        && nullable(receipt.get("observedAtMs"), schema::revision).is_some();
    if !shape {
        return false;
    }
    let native = text(context.get("context").unwrap_or(&J::Null), "methodId") == Some("official_login")
        && matches!(text(context, "providerId"), Some("codex" | "anthropic-cli"))
        && matches!(context.get("credentialRef"), Some(J::Null))
        && matches!(context.get("activationId"), Some(J::Null))
        && text(receipt, "facet") == Some("authentication");
    !matches!(context.get("configRevision"), Some(J::Null)) || native
}

fn model_choice(v: &J) -> bool {
    strict(v, &["connectionId", "driverId", "modelId"], &["harnessId", "harnessConnectionId", "options"])
        && string_between(v.get("connectionId"), 1, 128).is_some()
        && driver_only(v.get("driverId"))
        && string_between(v.get("modelId"), 1, 256).is_some()
        && v.get("harnessId").is_none_or(|h| h.as_str().is_some_and(|h| is_harness_id(h)))
        && v.get("harnessConnectionId").is_none_or(|h| string_between(Some(h), 1, 128).is_some())
        && v.get("options").is_none_or(|o| matches!(o, J::Obj(_)))
}
fn driver_only(value: Option<&J>) -> bool {
    value.and_then(J::as_str).is_some_and(is_driver_id)
}
fn agent_default_choice(v: &J) -> bool {
    strict(v, &["kind", "connectionId", "driverId", "harnessId"], &["harnessConnectionId", "nativeDefaultRef", "configurationRevision", "options"])
        && text(v, "kind") == Some("agent_default")
        && string_between(v.get("connectionId"), 1, 128).is_some_and(|t| t == crate::trim_ecma(t))
        && driver_only(v.get("driverId"))
        && v.get("harnessId").and_then(J::as_str).is_some_and(|h| is_harness_id(h))
}
fn preference(v: &J) -> bool {
    strict(v, &["modelChoice", "reasoningEffort"], &[])
        && v.get("modelChoice").is_some_and(|c| agent_default_choice(c) || model_choice(c))
        && match v.get("reasoningEffort") {
            Some(J::Null) => true,
            Some(J::Str(t)) => t == crate::trim_ecma(t) && (1..=64).contains(&units(t)),
            _ => false,
        }
}
fn model_reference(v: &J) -> bool {
    let effort = |id: Option<&J>| string_between(id, 1, 64).is_some_and(|t| t == crate::trim_ecma(t));
    let efforts = v.get("reasoningEfforts").is_none_or(|e| matches!(e, J::Arr(items) if (1..=16).contains(&items.len()) && items.iter().all(|o| {
        strict(o, &["id", "label"], &[]) && effort(o.get("id")) && string_between(o.get("label"), 1, 256).is_some()
    })));
    strict(v, &["modelId", "source", "scope"], &["label", "choice", "reasoningEfforts", "defaultReasoningEffort"])
        && efforts
        && v.get("defaultReasoningEffort").is_none_or(|e| effort(Some(e)))
        && string_between(v.get("modelId"), 1, 512).is_some()
        && v.get("label").is_none_or(|l| string_between(Some(l), 1, 256).is_some())
        && one_of(v.get("source"), &DESCRIPTOR_SOURCES).is_some()
        && one_of(v.get("scope"), &["provider_catalog", "connection"]).is_some()
        && v.get("choice").is_none_or(model_choice)
}
fn cloud_config(v: &J) -> bool {
    strict(v, &["baseUrl", "protocol"], &[])
        && text(v, "protocol") == Some("chat_completions")
        && text(v, "baseUrl").and_then(schema::normalize_cloud_base_url).is_some()
}
fn external_agent(v: &J) -> bool {
    let agent = text(v, "agentId").is_some_and(|a| {
        a.split_once(':').is_some_and(|(prefix, rest)| {
            matches!(prefix, "registry" | "manual" | "dedicated") && (1..=128).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
    });
    let modes = v.get("modeOptions").is_none_or(|m| match m {
        J::Arr(items) => {
            let mut seen = HashSet::new();
            items.len() <= 128
                && items.iter().all(|o| {
                    strict(o, &["id", "label"], &[])
                        && string_between(o.get("id"), 1, 128).is_some_and(mode_text)
                        && string_between(o.get("label"), 1, 256).is_some_and(mode_text)
                        && o.get("id").and_then(J::as_str).is_some_and(|id| seen.insert(id))
                })
        }
        _ => false,
    });
    strict(v, &["agentId", "protocolVersion", "version"], &["canInitialize", "protocol", "authenticationMethods", "unavailableReason", "modeOptions"])
        && agent
        && matches!(v.get("protocolVersion"), Some(J::Null)) | matches!(v.get("protocolVersion"), Some(J::Num(n)) if *n == 1.0)
        && nullable(v.get("version"), |j| j.as_str().filter(|t| units(t) <= 128)).is_some()
        && v.get("canInitialize").is_none_or(|b| matches!(b, J::Bool(_)))
        && v.get("protocol").is_none_or(|p| p.as_str().is_some_and(|p| ["acp", "opencode_http", "pi_rpc", "muse_msp"].contains(&p)))
        && v.get("authenticationMethods").is_none_or(|a| matches!(a, J::Arr(items) if items.len() <= 8 && items.iter().all(|i| string_between(Some(i), 1, 128).is_some())))
        && v.get("unavailableReason").is_none_or(|r| r.as_str() == Some("sandbox_unavailable"))
        && modes
}
fn model_selection(v: &J) -> bool {
    match text(v, "availability") {
        Some("unqualified") => {
            strict(v, &["kind", "availability", "effectiveModelId", "reason"], &[])
                && text(v, "kind") == Some("agent_default")
                && matches!(v.get("effectiveModelId"), Some(J::Null))
                && text(v, "reason") == Some("native_default_transport_unqualified")
        }
        Some("available") => {
            strict(v, &["kind", "availability", "choice", "effectiveModelId"], &[])
                && match text(v, "kind") {
                    Some("agent_default") => v.get("choice").is_some_and(agent_default_choice),
                    Some("native_alias") => v.get("choice").is_some_and(model_choice),
                    _ => false,
                }
                && nullable(v.get("effectiveModelId"), |j| j.as_str().filter(|t| (1..=512).contains(&units(t)))).is_some()
        }
        _ => false,
    }
}

/// `CodevalancheConfiguredConnectionSchema` including its coherence rules.
pub fn entry_ok(e: &J) -> bool {
    let shape = strict(
        e,
        &["kind", "connectionId", "driverId", "label", "method", "harnessId", "profileId", "legacyConnectionId", "configurationRevision", "stateVector", "modelReferences", "modelSelection"],
        &["runConfig", "keyHint", "managedConfiguration", "externalAgent", "modelPresentation", "routeReferences", "verification"],
    ) && one_of(e.get("kind"), &KINDS).is_some()
        && e.get("connectionId").and_then(J::as_str).is_some_and(schema::instance_id_str)
        && driver(e.get("driverId")).is_some()
        && e.get("label").and_then(J::as_str).is_some_and(|l| units(l) <= 256)
        && one_of(e.get("method"), &METHODS).is_some()
        && nullable(e.get("harnessId"), |j| j.as_str().filter(|h| is_harness_id(h))).is_some()
        && nullable(e.get("profileId"), |j| j.as_str().filter(|p| p.strip_prefix("acct_").is_some_and(|h| h.len() == 8 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))))).is_some()
        && nullable(e.get("legacyConnectionId"), |j| j.as_str().filter(|p| p.len() == 32 && p.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))).is_some()
        && nullable(e.get("configurationRevision"), schema::revision).is_some()
        && e.get("runConfig").is_none_or(cloud_config)
        && e.get("managedConfiguration").is_none_or(|m| strict(m, &["revision", "enabledForNewRuns"], &[]) && revision(m.get("revision")).is_some() && matches!(m.get("enabledForNewRuns"), Some(J::Bool(_))))
        && e.get("externalAgent").is_none_or(external_agent)
        && e.get("stateVector").is_some_and(state_vector)
        && matches!(e.get("modelReferences"), Some(J::Arr(items)) if items.iter().all(model_reference))
        && e.get("modelPresentation").is_none_or(|p| {
            let list = |j: Option<&J>| matches!(j, Some(J::Arr(items)) if items.iter().all(|i| string_between(Some(i), 1, 1024).is_some()));
            strict(p, &["modelOrder", "hiddenModelIds"], &["selection"])
                && list(p.get("modelOrder"))
                && list(p.get("hiddenModelIds"))
                && p.get("selection").is_none_or(|s| matches!(s, J::Null) || preference(s))
        })
        && e.get("routeReferences").is_none_or(|r| matches!(r, J::Arr(items) if items.iter().all(|route| {
            strict(route, &["surface", "harnessId", "evidence", "qualification"], &[])
                && one_of(route.get("surface"), &["text_chat", "external_agent"]).is_some()
                && nullable(route.get("harnessId"), |j| j.as_str().filter(|h| is_harness_id(h))).is_some()
                && text(route, "evidence") == Some("descriptor")
                && text(route, "qualification") == Some("unverified")
        })))
        && e.get("verification").is_none_or(verification_ok)
        && e.get("modelSelection").is_some_and(model_selection);
    shape && coherent(e)
}

fn coherent(e: &J) -> bool {
    let kind = text(e, "kind").unwrap_or("");
    let driver = text(e, "driverId").unwrap_or("");
    let method = text(e, "method").unwrap_or("");
    let harness = text(e, "harnessId");
    let vector = e.get("stateVector").unwrap_or(&J::Null);
    let agent = e.get("externalAgent");
    let agent_id = agent.and_then(|a| text(a, "agentId"));
    let protocol = agent.and_then(|a| text(a, "protocol"));
    let protocol_version_null = agent.is_some_and(|a| matches!(a.get("protocolVersion"), Some(J::Null)));
    let protocol_version_one = agent.is_some_and(|a| matches!(a.get("protocolVersion"), Some(J::Num(n)) if *n == 1.0));
    let refs = array(e, "modelReferences");
    let routes = array(e, "routeReferences");
    let selection = e.get("modelSelection").unwrap_or(&J::Null);
    let verification = e.get("verification");
    let sel_ctx = |key: &str| selection.get("choice").and_then(|c| text(c, key));
    let revision_of = |j: Option<&J>| j.and_then(schema::revision);
    let incoherent = text(e, "connectionId") != text(vector, "connectionId")
        || Some(driver) != text(vector, "providerId")
        || e.get("runConfig").is_some() && (kind != "api_key" || driver != "openai-compatible-cloud")
        || revision_of(e.get("configurationRevision")) != revision_of(vector.get("configRevision"))
        || (kind == "managed_account") != !matches!(e.get("profileId"), Some(J::Null))
        || kind == "api_key" && method != "api_key"
        || kind == "api_key" && e.get("managedConfiguration").is_some()
        || e.get("keyHint").is_some_and(|hint| kind != "api_key" || !schema::key_hint(hint) || matches!(vector.get("credentialRef"), None | Some(J::Null)))
        || kind == "local" && method != "local"
        || (kind == "external_agent") != agent.is_some()
        || kind == "external_agent" && !{
            let dedicated_login = matches!(agent_id, Some("dedicated:grok-build" | "dedicated:kimi-code" | "dedicated:antigravity"));
            driver == "acp" && harness == Some("acp") && (method == "api_key" || method == if dedicated_login { "official_login" } else { "unknown" })
                || driver == "pi" && harness == Some("pi") && agent_id == Some("dedicated:pi") && protocol == Some("pi_rpc") && protocol_version_null && method == "api_key"
                || driver == "muse" && harness == Some("muse") && agent_id == Some("dedicated:muse") && protocol == Some("muse_msp") && protocol_version_null && method == "api_key"
                || driver == "opencode" && harness == Some("opencode") && agent_id == Some("dedicated:opencode") && protocol == Some("opencode_http") && protocol_version_null && (method == "official_login" || method == "api_key")
        }
        || driver == "kimi" && (kind != "native_account" || method != "official_login" || harness.is_some() || !matches!(e.get("profileId"), Some(J::Null)) || !refs.is_empty() || !routes.is_empty())
        || routes.iter().any(|r| (text(r, "surface") == Some("text_chat")) != matches!(r.get("harnessId"), Some(J::Null)))
        || refs.iter().map(|r| text(r, "modelId")).collect::<HashSet<_>>().len() != refs.len()
        || e.get("modelPresentation").and_then(|p| p.get("selection")).is_some_and(|s| {
            !matches!(s, J::Null) && {
                let choice = s.get("modelChoice");
                choice.and_then(|c| text(c, "connectionId")) != text(e, "connectionId") || choice.and_then(|c| text(c, "driverId")) != Some(driver)
            }
        })
        || refs.iter().any(|m| {
            let Some(choice) = m.get("choice") else { return false };
            if kind == "native_account" && (driver == "gemini" || driver == "zai-plan") {
                return true;
            }
            match classify(text(m, "modelId").unwrap_or("")) {
                Selection::Qualified { driver: d, model } => {
                    text(choice, "connectionId") != text(e, "connectionId") || text(choice, "driverId") != Some(driver) || d != driver || text(choice, "modelId") != Some(model.as_str()) || text(choice, "harnessId") != harness
                }
                Selection::Other => true,
            }
        })
        || text(selection, "availability") == Some("available")
            && (kind == "api_key"
                || kind == "local"
                || sel_ctx("connectionId") != text(e, "connectionId")
                || sel_ctx("driverId") != Some(driver)
                || sel_ctx("harnessId") != harness
                || text(selection, "kind") != Some("agent_default")
                || !(driver == "codex" && harness == Some("codex")
                    || driver == "anthropic-cli" && harness == Some("claude-code")
                    || kind == "external_agent"
                        && (driver == "acp" && harness == Some("acp") && protocol_version_one
                            || driver == "pi" && harness == Some("pi") && protocol == Some("pi_rpc")
                            || driver == "muse" && harness == Some("muse") && protocol == Some("muse_msp")
                            || driver == "opencode" && harness == Some("opencode") && protocol == Some("opencode_http"))))
        || verification.is_some_and(|v| {
            let c = v.get("descriptiveVerificationContext").unwrap_or(&J::Null);
            fn cred(j: Option<&J>) -> Option<(Option<&str>, Option<&str>)> {
                j.filter(|r| !matches!(r, J::Null)).map(|r| (text(r, "credentialId"), text(r, "version")))
            }
            text(c, "connectionId") != text(e, "connectionId")
                || revision_of(c.get("configRevision")) != revision_of(e.get("configurationRevision"))
                || text(c, "providerId") != Some(driver)
                || text(c, "activationId") != text(vector, "activationId")
                || cred(c.get("credentialRef")) != cred(vector.get("credentialRef"))
        })
        || text(vector.get("probe").unwrap_or(&J::Null), "state") == Some("verified") && verification.is_none_or(|v| text(v.get("receipt").unwrap_or(&J::Null), "state") != Some("verified"))
        || text(vector.get("auth").unwrap_or(&J::Null), "state") == Some("authenticated")
            && verification.is_none_or(|v| {
                let r = v.get("receipt").unwrap_or(&J::Null);
                text(r, "state") != Some("verified") || text(r, "facet") != Some("authentication")
            });
    !incoherent
}

/// `CodevalancheConfiguredConnectionInventorySchema`.
pub fn inventory_ok(inv: &J) -> bool {
    let J::Obj(_) = inv else { return false };
    let sources_ok = inv.get("sources").is_some_and(|s| {
        strict(s, &["apiKeys", "accounts", "local"], &["agents"])
            && ["apiKeys", "accounts", "local"].iter().all(|k| one_of(s.get(k), &SOURCE_STATES).is_some())
            && s.get("agents").is_none_or(|a| one_of(Some(a), &SOURCE_STATES).is_some())
    });
    let entries = array(inv, "entries");
    let mut seen = HashSet::new();
    strict(inv, &["schemaVersion", "generation", "observedAt", "sources", "entries"], &[])
        && matches!(inv.get("schemaVersion"), Some(J::Num(n)) if *n == 1.0)
        && string_between(inv.get("generation"), 1, 128).is_some()
        && inv.get("observedAt").is_some_and(schema::datetime)
        && sources_ok
        && entries.iter().all(entry_ok)
        && entries.iter().all(|e| text(e, "connectionId").is_some_and(|id| seen.insert(id)))
}

#[allow(dead_code)]
fn unused(v: &J) -> Vec<&str> {
    keys(v)
}

#[cfg(test)]
mod antigravity_tests {
    /// The entry the desktop projects for the Antigravity connection made from the
    /// real signed-in agy (official Google sign-in): without it in the inventory the
    /// connection was on disk but missing from the chat agent picker (1.1.72.4).
    #[test]
    fn antigravity_signed_in_with_google_is_a_coherent_inventory_entry() {
        let value: serde_json::Value = serde_json::from_str(include_str!("antigravity_entry.test.json")).unwrap();
        assert!(super::entry_ok(&super::super::jw::from_value(&value)));
    }
}
