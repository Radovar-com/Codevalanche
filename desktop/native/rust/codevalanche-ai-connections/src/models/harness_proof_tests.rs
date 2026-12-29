//! Which harness this PC is said to be able to run: an app that is missing,
//! too old, not runnable or not readable is subtracted, with its reason.
use super::{fixture, ModelsService};
use crate::models::details;
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn row(state: &str, path: Option<&str>, compatibility: Value) -> Value {
    json!({"state":state,"executablePath":path,"compatibility":compatibility})
}

#[test]
fn an_app_runs_only_with_a_readable_yes_and_every_no_says_why() {
    const PATH: Option<&str> = Some("/usr/local/bin/claude");
    let kind = |kind: &str| json!({"kind":kind});
    for (name, row, reason) in [
        ("ready", row("ready", PATH, kind("supported")), None),
        ("no minimum to enforce", row("ready", PATH, kind("not_asserted")), None),
        // Signing in is the next step inside the app: the way in stays.
        ("signed out", row("auth_required", PATH, kind("supported")), None),
        ("missing", row("missing", None, kind("supported")), Some("absent")),
        ("other platform", row("unsupported", PATH, kind("supported")), Some("unsupported_platform")),
        ("nothing to run", row("installed", None, kind("supported")), Some("not_executable")),
        ("too old", row("ready", PATH, kind("unsupported")), Some("stale")),
        ("failed probe", row("error", PATH, kind("supported")), Some("not_executable")),
        ("version not read", row("ready", PATH, kind("version_unreadable")), Some("not_executable")),
        ("unknown verdict", row("ready", PATH, kind("future_compatibility_kind")), Some("not_executable")),
        ("no verdict", row("ready", PATH, Value::Null), Some("not_executable")),
        ("unknown state", row("some_state_invented_later", PATH, kind("supported")), Some("not_executable")),
    ] {
        let proof = details::qualification_harness_proof("claude-code", &row);
        // Nothing else travels: the screen gets no path of this PC.
        assert_eq!(
            proof,
            json!({"harnessId":"claude-code","executable":reason.is_none(),"reason":reason}),
            "{name}"
        );
    }
}

#[test]
fn an_installed_app_offers_no_development_harness_and_no_proof_is_a_no() {
    let (_dir, mut ctx) = fixture();
    let service = ModelsService::new();
    let declared = service.shipped().unwrap().clone();
    let yes = |harness: &str| (harness.to_string(), json!({"harnessId":harness,"executable":true,"reason":null}));
    let all = BTreeMap::from([yes("claude-code"), yes("codex"), yes("deepseek-harness"), yes("gemini-cli")]);
    let offered = |ctx: &crate::Context, driver: &str, proofs: &BTreeMap<String, Value>| {
        details::availability(ctx, driver, &declared, proofs)
            .iter()
            .filter(|row| row["executable"] == true)
            .map(|row| row["harnessId"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    assert_eq!(offered(&ctx, "creator-local", &all), ["claude-code", "codex", "deepseek-harness"]);
    // A proof subtracts from what a driver declares; it never adds to it.
    assert_eq!(offered(&ctx, "lmstudio", &all), ["claude-code", "codex"]);
    assert_eq!(offered(&ctx, "zai", &all), ["claude-code"]);
    assert_eq!(offered(&ctx, "groq", &all), Vec::<String>::new());
    assert_eq!(offered(&ctx, "gemini", &all), ["gemini-cli"]);
    // The row still names the harness that is not there, and why.
    assert_eq!(
        details::availability(&ctx, "gemini", &declared, &BTreeMap::new()),
        [json!({"harnessId":"gemini-cli","executable":false,"reason":"absent"})]
    );
    ctx.env.insert("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(), "/opt/app/resources".into());
    let installed = details::availability(&ctx, "creator-local", &declared, &all);
    assert_eq!(installed.iter().map(|row| row["harnessId"].as_str().unwrap()).collect::<Vec<_>>(), ["claude-code", "codex"]);
}
