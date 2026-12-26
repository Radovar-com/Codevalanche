//! L5d item 2: the setup-only probe against a scripted ACP agent child
//! (`examples/fn3_acp_agent_probe.rs`): initialize, an allowed sign-in, and
//! `session/new`, never a prompt. Needs FN3_ACTOR_FIXTURE (the probe is built
//! beside it, or FN3_ACP_FIXTURE).
use codevalanche_agent_runtime::acp_setup::probe::{probe, Input};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf, sync::atomic::AtomicBool};

fn agent() -> PathBuf {
    match std::env::var_os("FN3_ACP_FIXTURE") {
        Some(path) => path.into(),
        None => PathBuf::from(std::env::var_os("FN3_ACTOR_FIXTURE").expect("build and set FN3_ACTOR_FIXTURE"))
            .with_file_name(format!("fn3_acp_agent_probe{}", std::env::consts::EXE_SUFFIX)),
    }
}
struct Run {
    result: Result<Value, String>,
    frames: Vec<Value>,
}
fn run(environment: Value, launch_extra: Value, check_session: bool, authentication: Option<(&str, &str)>) -> Run {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let log = temp.path().join("frames.log");
    let mut environment = environment;
    environment["FN3_FIXTURE_LOG"] = log.to_string_lossy().into_owned().into();
    let mut launch = json!({"command":agent().to_string_lossy(),"args":[],"environment":environment,"credentialConnectionId":null});
    for (key, value) in launch_extra.as_object().into_iter().flatten() {
        launch[key] = value.clone();
    }
    let source: BTreeMap<String, String> = BTreeMap::new();
    let cancelled = AtomicBool::new(false);
    let home = temp.path().join("home");
    let result = probe(&launch, &Input { home: &home, source: &source, check_session, authentication, cancelled: &cancelled, open_authentication_url: None });
    let frames = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    Run { result, frames }
}
fn methods(run: &Run) -> Vec<String> {
    run.frames.iter().filter_map(|f| f["method"].as_str().map(str::to_owned)).collect()
}

#[test]
fn the_probe_observes_the_agent_and_opens_one_session() {
    let seen = run(json!({}), json!({}), true, None);
    let record = seen.result.clone().unwrap();
    assert_eq!(methods(&seen), ["initialize", "session/new"]);
    assert_eq!(record["protocolVersion"], 1);
    assert_eq!(record["agentInfo"], json!({"name":"fixture-agent","version":"1"}));
    assert_eq!(record["agentCapabilities"], json!({"loadSession":true}));
    assert_eq!(record["authMethods"], json!([]));
    assert_eq!(record["sessionCreated"], true);
    assert!(record["observedAt"].as_u64().unwrap() > 1_000_000_000_000);
    assert_eq!(seen.frames[0]["params"]["clientInfo"]["name"], "codevalanche");
    // Without the session check the agent is only initialized.
    let initialized = run(json!({}), json!({}), false, None);
    assert_eq!(methods(&initialized), ["initialize"]);
    assert_eq!(initialized.result.unwrap()["sessionCreated"], false);
}

#[test]
fn what_the_agent_reports_is_kept() {
    let auth = json!([{"id":"login","name":"Log in","type":"agent"},{"id":"plain"}]).to_string();
    let extra = json!({"models":{"availableModels":[{"modelId":"m1"}],"currentModelId":"m1"},"modes":{"availableModes":[{"id":"plan"}]},"configOptions":[{"id":"model","type":"select"}]}).to_string();
    let seen = run(json!({"FN3_ACP_AUTH":auth,"FN3_ACP_SESSION_EXTRA":extra}), json!({}), true, None).result.unwrap();
    assert_eq!(seen["authMethods"], json!([{"id":"login","name":"Log in","type":"agent"},{"id":"plain","name":null}]));
    assert_eq!(seen["models"]["currentModelId"], "m1");
    assert_eq!(seen["modes"]["availableModes"][0]["id"], "plan");
    assert_eq!(seen["configOptions"][0]["id"], "model");
    // A refused session is a recorded observation, not a failed probe.
    let refused = run(json!({"FN3_ACP_RPC_ERROR":"1"}), json!({}), true, None).result.unwrap();
    assert_eq!(refused["sessionCreated"], false);
    assert_eq!(refused["sessionError"], "acp_rpc_error");
}

#[test]
fn a_vendor_sign_in_is_limited_to_the_allowed_methods() {
    let auth = json!([{"id":"grok.com","name":"Grok","type":"agent"},{"id":"other","name":"Other","type":"agent"}]).to_string();
    let signed = run(json!({"FN3_ACP_AUTH":auth}), json!({}), true, Some(("dedicated:grok-build", "grok.com")));
    assert_eq!(methods(&signed), ["initialize", "authenticate", "session/new"]);
    let record = signed.result.unwrap();
    assert_eq!(record["authenticatedMethodId"], "grok.com");
    assert_eq!(record["sessionCreated"], true);
    let forbidden = run(json!({"FN3_ACP_AUTH":auth}), json!({}), true, Some(("dedicated:grok-build", "other")));
    assert_eq!(forbidden.result.clone().unwrap_err(), "acp_auth_method_forbidden");
    assert!(!methods(&forbidden).contains(&"authenticate".to_owned()));
}

#[test]
fn launches_the_probe_cannot_run_are_refused_with_nodes_codes() {
    assert_eq!(run(json!({}), json!({"command":"relative-agent"}), true, None).result.unwrap_err(), "acp_probe_launch_invalid");
    assert_eq!(run(json!({}), json!({"command":"/nonexistent/agent"}), true, None).result.unwrap_err(), "acp_probe_launch_invalid");
    assert_eq!(run(json!({}), json!({"credentialConnectionId":"cvconn_00000000-0000-4000-8000-000000000001","credentialProviderId":"openai"}), true, None).result.unwrap_err(), "acp_key_binding_unqualified");
    assert_eq!(run(json!({}), json!({"protocol":"pi_rpc","dedicatedAgent":"pi"}), true, None).result.unwrap_err(), "acp_probe_launch_invalid");
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let cancelled = AtomicBool::new(true);
    let launch = json!({"command":agent().to_string_lossy(),"args":[],"environment":{},"credentialConnectionId":null});
    let source = BTreeMap::new();
    assert_eq!(probe(&launch, &Input { home: temp.path(), source: &source, check_session: true, authentication: None, cancelled: &cancelled, open_authentication_url: None }).unwrap_err(), "acp_authentication_cancelled");
}

/// 26 Dec 2026: the picker had no reasoning levels for the connected agents.
/// An agent names only those of the model in use, so the check asks for each.
#[test]
fn the_levels_of_every_model_are_read_from_the_agent_without_a_prompt() {
    let agent = json!([["fast", ["high", "low"]], ["plain", []], ["deep", ["xhigh", "high", "low"]]]).to_string();
    let seen = run(json!({"FN3_ACP_LEVELS": agent}), json!({}), true, None);
    let record = seen.result.clone().unwrap();
    let named = |ids: &[&str]| ids.iter().map(|id| json!({"value":id,"name":format!("{id} by the agent")})).collect::<Vec<_>>();
    assert_eq!(record["thoughtLevels"], json!({
        "fast": {"current": "high", "options": named(&["high", "low"])},
        "deep": {"current": "xhigh", "options": named(&["xhigh", "high", "low"])},
    }));
    assert!(!methods(&seen).contains(&"session/prompt".to_owned()));
    // The session ends as it opened: its own model, then its own level.
    let set: Vec<_> = seen.frames.iter().filter(|f| f["method"] == "session/set_config_option").map(|f| f["params"]["value"].clone()).collect();
    assert_eq!(set, ["plain", "deep", "fast", "high"]);
    let agent = json!([["plain", []], ["deep", ["high", "low"]]]).to_string();
    let unknown = run(json!({"FN3_ACP_LEVELS": agent}), json!({}), true, None);
    assert_eq!(methods(&unknown), ["initialize", "session/new"], "an unknown agent without levels is left alone");
}

/// An agent that takes too long over one model is not asked about the rest, and
/// its session still goes back to the model it opened with: some agents keep the
/// last model chosen as their own default.
#[test]
fn a_model_that_does_not_answer_ends_the_round_and_the_first_model_returns() {
    let agent = json!([["fast", ["high", "low"]], ["stuck", []], ["deep", ["high", "low"]]]).to_string();
    let seen = run(json!({"FN3_ACP_LEVELS": agent, "FN3_ACP_LEVELS_SILENT": "stuck"}), json!({}), true, None);
    let levels = seen.result.clone().unwrap()["thoughtLevels"].clone();
    assert_eq!(levels.as_object().unwrap().keys().collect::<Vec<_>>(), ["fast"]);
    let set: Vec<_> = seen.frames.iter().filter(|f| f["method"] == "session/set_config_option").map(|f| f["params"]["value"].clone()).collect();
    assert_eq!(set, ["stuck", "fast", "high"]);
}
