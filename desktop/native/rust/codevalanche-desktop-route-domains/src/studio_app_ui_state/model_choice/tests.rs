//! Mirrors the 1.1.0 Node contract for `lastModelChoicePreference` and the
//! harness-default legacy scalar
//! (tests/codevalanche-connections-ai-app-preference-writers.test.mts,
//! tests/codevalanche-connections-ai-rollback-dual-write.test.mts).

use super::super::*;
use super::*;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const NOW: &str = "2026-10-25T12:34:56.789Z";
const SEEDED: &str = "2026-10-01T10:00:00.000Z";
const HD: &str = "claude:codevalanche-harness-default";
static NEXT: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!(
            "studio-model-choice-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )))
    }
    fn raw(&self, user: &str, method: &str, body: &str) -> Value {
        super::super::handle(
            &self.0,
            &units("tenant"),
            &units(user),
            method,
            body,
            NOW,
            WritePathState::default(),
        )
    }
    fn send_as(&self, user: &str, method: &str, body: Value) -> (u64, Value) {
        let frame = self.raw(user, method, &body.to_string());
        let parsed = serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap();
        (frame["status"].as_u64().unwrap(), parsed)
    }
    fn patch(&self, body: Value) -> (u64, Value) {
        self.send_as("user", "PATCH", body)
    }
    fn get(&self) -> Value {
        let (status, body) = self.send_as("user", "GET", Value::Null);
        assert_eq!(status, 200);
        body["studioUiState"].clone()
    }
    fn path(&self) -> PathBuf {
        self.0.join(RELATIVE_FILE)
    }
    fn disk(&self) -> String {
        fs::read_to_string(self.path()).unwrap()
    }
    fn seed_text(&self, text: &str) {
        fs::create_dir_all(self.path().parent().unwrap()).unwrap();
        fs::write(self.path(), text).unwrap();
    }
    /// `seedHistoricalPreference`: a saved legacy default from an older build.
    fn seed_historical(&self, model_id: &str) {
        self.seed_text(
            &json!({
                "schemaVersion":1,"tenantId":"tenant","userId":"user",
                "lastModelPreference":{"modelId":model_id,"reasoningEffort":"low"},
                "lastModelChoicePreference":null,"collapsedProjectIds":[],"sidebarCollapsed":null,
                "sidebarOrganizerState":null,"rendererPreferences":{},"updatedAt":SEEDED
            })
            .to_string(),
        );
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn native() -> Value {
    json!({"modelChoice":{"kind":"agent_default","connectionId":"synthetic-claude-A","driverId":"anthropic-cli","harnessId":"claude-code"},"reasoningEffort":"high"})
}
fn exact() -> Value {
    json!({"modelChoice":{"connectionId":"synthetic-claude-A","driverId":"anthropic-cli","harnessId":"claude-code","modelId":"opus[1m]"},"reasoningEffort":null})
}
fn refused(code: &str) -> (u64, Value) {
    (400, json!({"ok":false,"error":code,"code":code}))
}
fn lmp(model_id: &str, effort: Value) -> Value {
    json!({"lastModelPreference":{"modelId":model_id,"reasoningEffort":effort}})
}

#[test]
fn fresh_local_and_qualified_legacy_defaults_are_refused_without_changing_disk() {
    let f = Fixture::new();
    assert_eq!(f.patch(lmp("claude:opus[1m]", Value::Null)).0, 200);
    let before = f.disk();
    for model_id in [
        "codevalanche-harness-default",
        HD,
        "codex:codevalanche-harness-default",
        "creator-local:codevalanche-harness-default",
        "claude:CODEVALANCHE-Harness-Default",
    ] {
        assert_eq!(
            f.patch(lmp(model_id, Value::Null)),
            refused("native_default_attestation_required")
        );
        assert_eq!(f.disk(), before);
    }
}

#[test]
fn subjects_keep_separate_bindings_and_cannot_borrow_a_historical_default() {
    let f = Fixture::new();
    let other = Fixture::new();
    let mut other_preference = native();
    other_preference["modelChoice"]["connectionId"] = json!("second-connection");
    assert_eq!(
        f.patch(json!({"lastModelChoicePreference":native()})).0,
        200
    );
    assert_eq!(
        other
            .patch(json!({"lastModelChoicePreference":other_preference.clone()}))
            .0,
        200
    );
    assert_eq!(f.patch(json!({"sidebarCollapsed":true})).0, 200);
    assert_eq!(f.get()["lastModelChoicePreference"], native());
    assert_eq!(other.get()["lastModelChoicePreference"], other_preference);
    f.seed_historical(HD);
    let before = f.disk();
    let (status, foreign) = f.send_as("another-user", "GET", Value::Null);
    assert_eq!(
        (status, &foreign["studioUiState"]["lastModelPreference"]),
        (200, &Value::Null)
    );
    assert_eq!(
        f.send_as("another-user", "PATCH", lmp(HD, Value::Null)),
        refused("native_default_attestation_required")
    );
    assert_eq!(f.disk(), before);
    assert_eq!(other.get()["lastModelChoicePreference"], other_preference);
}

#[test]
fn historical_default_survives_unrelated_and_effort_only_updates() {
    let f = Fixture::new();
    f.seed_historical(HD);
    assert_eq!(
        f.get()["lastModelPreference"],
        json!({"modelId":HD,"reasoningEffort":"low"})
    );
    assert_eq!(f.patch(json!({"sidebarCollapsed":true})).0, 200);
    assert_eq!(f.patch(lmp(HD, json!("high"))).0, 200);
    let saved = f.get();
    assert_eq!(
        saved["lastModelPreference"],
        json!({"modelId":HD,"reasoningEffort":"high"})
    );
    assert_eq!(saved["sidebarCollapsed"], true);
    assert_eq!(saved["lastModelChoicePreference"], Value::Null);
    let before = f.disk();
    assert_eq!(
        f.patch(lmp("codex:codevalanche-harness-default", json!("high"))),
        refused("native_default_attestation_required")
    );
    assert_eq!(f.disk(), before);
}

#[test]
fn saved_default_bytes_stay_historical_and_compare_before_trimming() {
    let f = Fixture::new();
    let padded = " claude:codevalanche-harness-default ";
    f.seed_historical(padded);
    // Reads normalize; writes keep the original bytes.
    assert_eq!(f.get()["lastModelPreference"]["modelId"], HD);
    let (status, body) = f.patch(json!({"sidebarCollapsed":true}));
    assert_eq!(status, 200);
    assert_eq!(
        body["studioUiState"]["lastModelPreference"]["modelId"],
        padded
    );
    let disk: Value = serde_json::from_str(&f.disk()).unwrap();
    assert_eq!(disk["lastModelPreference"]["modelId"], padded);
    assert_eq!(f.patch(lmp(padded, json!("high"))).0, 200);
    assert_eq!(
        f.patch(lmp(HD, json!("high"))),
        refused("native_default_attestation_required")
    );
}

#[test]
fn canonical_intent_survives_restart_and_omission_while_explicit_arms_replace_it() {
    let f = Fixture::new();
    f.seed_historical(HD);
    assert_eq!(
        f.patch(json!({"lastModelChoicePreference":native()})).0,
        200
    );
    assert_eq!(f.patch(json!({"sidebarCollapsed":false})).0, 200);
    let saved = f.get();
    assert_eq!(saved["lastModelChoicePreference"], native());
    assert_eq!(saved["lastModelPreference"], Value::Null);
    assert!(!saved.to_string().contains("codevalanche-harness-default"));
    assert!(saved["lastModelChoicePreference"]["modelChoice"]
        .get("modelId")
        .is_none());
    assert_eq!(f.patch(lmp("gemini:auto", Value::Null)).0, 200);
    let saved = f.get();
    assert_eq!(saved["lastModelChoicePreference"], Value::Null);
    assert_eq!(
        saved["lastModelPreference"],
        json!({"modelId":"gemini:auto","reasoningEffort":null})
    );
    assert_eq!(f.patch(json!({"lastModelChoicePreference":exact()})).0, 200);
    assert_eq!(f.get()["lastModelChoicePreference"], exact());
    assert_eq!(f.patch(json!({"lastModelChoicePreference":null})).0, 200);
    let saved = f.get();
    assert_eq!(saved["lastModelChoicePreference"], Value::Null);
    assert_eq!(saved["lastModelPreference"], Value::Null);
}

#[test]
fn conflicting_arms_and_malformed_canonical_choices_are_refused_atomically() {
    let f = Fixture::new();
    assert_eq!(
        f.patch(json!({"lastModelChoicePreference":native()})).0,
        200
    );
    let before = f.disk();
    assert_eq!(
        f.patch(json!({"lastModelPreference":{"modelId":"claude:opus[1m]","reasoningEffort":null},"lastModelChoicePreference":native()})),
        refused("conflicting_model_preferences")
    );
    assert_eq!(f.disk(), before);
    let base = native()["modelChoice"].clone();
    let variants = [
        ("modelId", json!("opus[1m]")),
        ("selectedModelId", json!("claude:opus[1m]")),
        ("configurationRevision", json!(0)),
        ("nativeDefaultRef", json!("")),
        ("driverId", json!("creator-local")),
    ];
    for (key, value) in variants {
        let mut choice = base.clone();
        choice[key] = value;
        let (status, _) = f.patch(
            json!({"lastModelChoicePreference":{"modelChoice":choice,"reasoningEffort":null}}),
        );
        assert_eq!(status, 400, "{key}");
        assert_eq!(f.disk(), before);
    }
    let mut unqualified = base.clone();
    unqualified["driverId"] = json!("creator-local");
    assert_eq!(
        f.patch(
            json!({"lastModelChoicePreference":{"modelChoice":unqualified,"reasoningEffort":null}})
        ),
        refused("native_default_route_unqualified")
    );
    for (model, code) in [
        (
            "codevalanche-harness-default",
            "native_default_attestation_required",
        ),
        ("codex:codevalanche-harness-default", "invalid_model_choice"),
        (" AUTO ", "invalid_model_choice"),
        ("codevalanche-auto", "invalid_model_choice"),
    ] {
        assert_eq!(
            f.patch(json!({"lastModelChoicePreference":{"modelChoice":{"connectionId":"c","driverId":"codex","modelId":model},"reasoningEffort":null}})),
            refused(code),
            "{model}"
        );
    }
    assert_eq!(f.disk(), before);
    // Gemini's own `--model auto` is a genuine native alias.
    assert_eq!(
        f.patch(json!({"lastModelChoicePreference":{"modelChoice":{"connectionId":"c","driverId":"gemini","harnessId":"gemini-cli","modelId":"auto"},"reasoningEffort":null}})).0,
        200
    );
}

#[test]
fn a_legacy_default_cannot_return_after_another_write_replaced_its_model() {
    let f = Fixture::new();
    f.seed_historical(HD);
    assert_eq!(f.patch(lmp("claude:opus[1m]", Value::Null)).0, 200);
    assert_eq!(
        f.patch(lmp(HD, json!("high"))),
        refused("native_default_attestation_required")
    );
    assert_eq!(f.get()["lastModelPreference"]["modelId"], "claude:opus[1m]");
}

#[test]
fn public_route_contract_round_trips_canonical_intent() {
    let f = Fixture::new();
    assert_eq!(f.patch(lmp(HD, Value::Null)).0, 400);
    f.seed_historical(HD);
    assert_eq!(
        f.patch(lmp(" claude:codevalanche-harness-default ", json!("high")))
            .0,
        400,
        "route normalization cannot disguise a changed legacy spelling"
    );
    let (status, body) = f.patch(json!({"lastModelChoicePreference":native()}));
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        f.patch(json!({"lastModelPreference":{"modelId":"claude:opus[1m]","reasoningEffort":null},"lastModelChoicePreference":native()})).0,
        400
    );
    assert_eq!(f.get()["lastModelChoicePreference"], native());
    // Duplicate keys: the last one wins, as in JSON.parse.
    let frame = f.raw("user", "PATCH", r#"{"lastModelChoicePreference":null,"lastModelChoicePreference":{"modelChoice":{"kind":"agent_default","connectionId":"c","driverId":"pi","harnessId":"pi"},"reasoningEffort":null}}"#);
    assert_eq!(
        (frame["status"].as_u64(), &frame["noStore"]),
        (Some(200), &json!(true))
    );
    assert_eq!(
        f.get()["lastModelChoicePreference"]["modelChoice"]["driverId"],
        "pi"
    );
}

#[test]
fn rollback_dual_write_mirrors_an_exact_choice_into_the_legacy_scalar() {
    let f = Fixture::new();
    let id = "a".repeat(32);
    let exact = json!({"modelChoice":{"connectionId":id,"driverId":"codex","harnessId":"codex","modelId":"gpt-5.6"},"reasoningEffort":"high"});
    let automatic = json!({"modelChoice":{"kind":"agent_default","connectionId":id,"driverId":"codex","harnessId":"codex"},"reasoningEffort":null});
    assert_eq!(f.patch(json!({"lastModelChoicePreference":exact})).0, 200);
    let disk: Value = serde_json::from_str(&f.disk()).unwrap();
    assert_eq!(
        disk["lastModelPreference"],
        json!({"modelId":"codex:gpt-5.6","reasoningEffort":"high"})
    );
    assert_eq!(disk["lastModelChoicePreference"], exact);
    assert_eq!(
        f.patch(json!({"lastModelChoicePreference":automatic})).0,
        200
    );
    let disk: Value = serde_json::from_str(&f.disk()).unwrap();
    assert_eq!(disk["lastModelPreference"], Value::Null);
    assert_eq!(disk["lastModelChoicePreference"], automatic);
}

#[test]
fn stored_choices_normalize_like_the_tolerant_document_schema() {
    let f = Fixture::new();
    let document = |choice: &str| {
        format!(
            r#"{{"schemaVersion":1,"tenantId":"tenant","userId":"user","lastModelPreference":null,"lastModelChoicePreference":{choice},"collapsedProjectIds":[],"sidebarCollapsed":null,"sidebarOrganizerState":null,"rendererPreferences":{{}},"updatedAt":"{SEEDED}","unknownField":1}}"#
        )
    };
    let body = |frame: Value| frame["bodyJson"].as_str().unwrap().to_owned();
    let prefix = r#"{"ok":true,"studioUiState":{"schemaVersion":1,"tenantId":"tenant","userId":"user","lastModelPreference":null,"#;
    let suffix = format!(
        r#""collapsedProjectIds":[],"sidebarCollapsed":null,"sidebarOrganizerState":null,"rendererPreferences":{{}},"updatedAt":"{SEEDED}"}}}}"#
    );
    for (stored, read) in [
        // The agent default keeps only its tuple, without a door check on read.
        (
            r#"{"reasoningEffort":" high ","modelChoice":{"options":{"z":1,"__proto__":2,"a":[{}]},"configurationRevision":3,"nativeDefaultRef":"r","harnessConnectionId":"c","harnessId":"claude-code","driverId":"creator-local","connectionId":"c","kind":"agent_default"}}"#,
            r#""lastModelChoicePreference":{"modelChoice":{"kind":"agent_default","connectionId":"c","driverId":"creator-local","harnessId":"claude-code","options":{"z":1,"a":[{}]}},"reasoningEffort":"high"},"#,
        ),
        // Exact choices come back in schema order, strings untrimmed.
        (
            r#"{"reasoningEffort":null,"modelChoice":{"options":{"b":1,"a":2},"modelId":" claude:codevalanche-harness-default ","driverId":"codex","connectionId":" c "}}"#,
            r#""lastModelChoicePreference":{"modelChoice":{"connectionId":" c ","driverId":"codex","modelId":" claude:codevalanche-harness-default ","options":{"b":1,"a":2}},"reasoningEffort":null},"#,
        ),
        // Unreadable values cost the field, never the document.
        (
            r#"{"modelChoice":{"connectionId":"c","driverId":"codex","modelId":"m"}}"#,
            r#""lastModelChoicePreference":null,"#,
        ),
        (
            r#"{"modelChoice":{"connectionId":"c"},"reasoningEffort":null}"#,
            r#""lastModelChoicePreference":null,"#,
        ),
        (r#""x""#, r#""lastModelChoicePreference":null,"#),
        ("null", r#""lastModelChoicePreference":null,"#),
    ] {
        f.seed_text(&document(stored));
        assert_eq!(
            body(f.raw("user", "GET", "")),
            format!("{prefix}{read}{suffix}"),
            "{stored}"
        );
    }
    // An absent field stays absent; unknown fields are dropped, as Node does.
    f.seed_text(&format!(r#"{{"schemaVersion":1,"tenantId":"tenant","userId":"user","updatedAt":"{SEEDED}","unknownField":1}}"#));
    assert_eq!(body(f.raw("user", "GET", "")), format!("{prefix}{suffix}"));
    // A write that sets it on such a document appends it, as the Node spread does.
    assert_eq!(
        f.patch(json!({"lastModelPreference":{"modelId":"m"}})).0,
        200
    );
    assert!(f.disk().ends_with(&format!(
        "\"updatedAt\": \"{NOW}\",\n  \"lastModelChoicePreference\": null\n}}\n"
    )));
    // An unrelated write keeps a stored choice and never invents an absent one.
    f.seed_text(&format!(
        r#"{{"schemaVersion":1,"tenantId":"tenant","userId":"user","updatedAt":"{SEEDED}"}}"#
    ));
    assert_eq!(f.patch(json!({"sidebarCollapsed":true})).0, 200);
    assert!(!f.disk().contains("lastModelChoicePreference"));
    // A coercion exception in the stored choice fails the read like Node's.
    f.seed_text(&document(r#"{"modelChoice":{"connectionId":{"length":{"toString":null}},"driverId":"codex","modelId":"m"},"reasoningEffort":null}"#));
    assert_eq!(
        f.raw("user", "GET", ""),
        response(500, true, error(SCHEMA_TYPE_ERROR))
    );
}

#[test]
fn patch_validation_issues_match_the_route_schema() {
    let f = Fixture::new();
    let n = || native()["modelChoice"].clone();
    let p = |rest: &[&str]| {
        let mut path = vec![json!("lastModelChoicePreference")];
        path.extend(rest.iter().map(|segment| json!(segment)));
        path
    };
    let union =
        json!({"code":"invalid_union","path":p(&["modelChoice"]),"message":"Invalid input"});
    let effort_missing = json!({"code":"invalid_type","path":p(&["reasoningEffort"]),"message":"Invalid input: expected string, received undefined"});
    let cases = vec![
        (
            json!("x"),
            json!([{"code":"invalid_type","path":p(&[]),"message":"Invalid input: expected object, received string"}]),
        ),
        (
            json!([]),
            json!([{"code":"invalid_type","path":p(&[]),"message":"Invalid input: expected object, received array"}]),
        ),
        (json!({}), json!([union.clone(), effort_missing.clone()])),
        (json!({"modelChoice":n()}), json!([effort_missing.clone()])),
        (
            json!({"x":1}),
            json!([union.clone(), effort_missing, {"code":"unrecognized_keys","path":p(&[]),"message":"Unrecognized key: \"x\""}]),
        ),
        (
            json!({"modelChoice":{"connectionId":"c"},"reasoningEffort":null}),
            json!([union.clone()]),
        ),
        (
            json!({"modelChoice":null,"reasoningEffort":null}),
            json!([union.clone()]),
        ),
        (
            json!({"modelChoice":{"connectionId":"c","driverId":"nope","modelId":"m"},"reasoningEffort":null}),
            json!([union.clone()]),
        ),
        (
            json!({"modelChoice":{"connectionId":"c","driverId":"codex","modelId":"m","harnessId":null},"reasoningEffort":null}),
            json!([union.clone()]),
        ),
        (
            json!({"modelChoice":{"connectionId":"c","driverId":"codex","modelId":"m","options":[]},"reasoningEffort":null}),
            json!([union.clone()]),
        ),
        (
            json!({"modelChoice":{"connectionId":"😀".repeat(65),"driverId":"codex","harnessId":"codex","kind":"agent_default"},"reasoningEffort":null}),
            json!([union]),
        ),
        (
            json!({"modelChoice":n(),"reasoningEffort":"  "}),
            json!([{"code":"too_small","path":p(&["reasoningEffort"]),"message":"Too small: expected string to have >=1 characters"}]),
        ),
        (
            json!({"modelChoice":n(),"reasoningEffort":"e".repeat(65)}),
            json!([{"code":"too_big","path":p(&["reasoningEffort"]),"message":"Too big: expected string to have <=64 characters"}]),
        ),
        (
            json!({"modelChoice":{"aa":1,"connectionId":"c","driverId":"codex","modelId":"m","zz":2},"reasoningEffort":null}),
            json!([{"code":"unrecognized_keys","path":p(&["modelChoice"]),"message":"Unrecognized keys: \"aa\", \"zz\""}]),
        ),
        (
            json!({"modelChoice":{"connectionId":"😀".repeat(129),"driverId":"codex","modelId":"m"},"reasoningEffort":null}),
            json!([{"code":"too_big","path":p(&["modelChoice","connectionId"]),"message":"Too big: expected string to have <=128 characters"}]),
        ),
        (
            json!({"modelChoice":{"connectionId":"c","driverId":"codex","modelId":"m","harnessConnectionId":""},"reasoningEffort":null}),
            json!([{"code":"too_small","path":p(&["modelChoice","harnessConnectionId"]),"message":"Too small: expected string to have >=1 characters"}]),
        ),
        (
            json!({"modelChoice":{"connectionId":"","driverId":"codex","modelId":"","q":1},"reasoningEffort":3}),
            json!([
                {"code":"too_small","path":p(&["modelChoice","connectionId"]),"message":"Too small: expected string to have >=1 characters"},
                {"code":"too_small","path":p(&["modelChoice","modelId"]),"message":"Too small: expected string to have >=1 characters"},
                {"code":"unrecognized_keys","path":p(&["modelChoice"]),"message":"Unrecognized key: \"q\""},
                {"code":"invalid_type","path":p(&["reasoningEffort"]),"message":"Invalid input: expected string, received number"}
            ]),
        ),
        (
            json!({"modelChoice":{"connectionId":"c","driverId":"codex","harnessId":"codex","kind":"agent_default","modelId":"m"},"reasoningEffort":null}),
            json!([{"code":"unrecognized_keys","path":p(&["modelChoice"]),"message":"Unrecognized key: \"kind\""}]),
        ),
    ];
    for (value, issues) in cases {
        assert_eq!(
            f.patch(json!({"lastModelChoicePreference":value.clone()})),
            (
                400,
                json!({"ok":false,"error":"Invalid Studio UI state update.","issues":issues})
            ),
            "{value}"
        );
    }
    // Unrecognized keys are named in their request order.
    assert_eq!(
        f.raw("user", "PATCH", r#"{"lastModelChoicePreference":{"b":1,"modelChoice":{"kind":"agent_default","connectionId":"c","driverId":"pi","harnessId":"pi"},"reasoningEffort":null,"a":2}}"#)["bodyJson"],
        r#"{"ok":false,"error":"Invalid Studio UI state update.","issues":[{"code":"unrecognized_keys","path":["lastModelChoicePreference"],"message":"Unrecognized keys: \"b\", \"a\""}]}"#
    );
    // The route bounds a long unrecognized-key message to 200 UTF-16 units.
    let (status, body) = f.patch(json!({"lastModelChoicePreference":{"modelChoice":n(),"reasoningEffort":null,"k".repeat(300):1}}));
    assert_eq!(status, 400);
    let message = body["issues"][0]["message"].as_str().unwrap();
    assert_eq!(message, format!("Unrecognized key: \"{}…", "k".repeat(181)));
    // Accepted values are normalized as the route schema outputs them.
    let (status, body) = f.patch(json!({"lastModelChoicePreference":{"reasoningEffort":" hi ","modelChoice":{"options":{"x":{}},"configurationRevision":2,"nativeDefaultRef":"r","harnessConnectionId":"c","harnessId":"codex","driverId":"codex","connectionId":"c","kind":"agent_default"}}}));
    assert_eq!(status, 200);
    assert_eq!(
        body["studioUiState"]["lastModelChoicePreference"],
        json!({"modelChoice":{"kind":"agent_default","connectionId":"c","driverId":"codex","harnessId":"codex","options":{"x":{}}},"reasoningEffort":"hi"})
    );
    // A coercion exception inside the exact attempt keeps the TypeError boundary.
    let frame = f.raw("user", "PATCH", r#"{"lastModelChoicePreference":{"modelChoice":{"connectionId":{"length":{"toString":null}},"driverId":"codex","modelId":"m"},"reasoningEffort":null}}"#);
    assert_eq!(frame["status"], 500);
    assert_eq!(frame["schemaException"], "type_error");
}

#[test]
fn deeply_nested_opaque_options_do_not_use_the_call_stack() {
    let f = Fixture::new();
    let depth = 200_000;
    let deep = format!("{}null{}", "[".repeat(depth), "]".repeat(depth));
    let choice = |driver: &str| {
        format!(
            r#"{{"modelChoice":{{"kind":"agent_default","connectionId":"c","driverId":"{driver}","harnessId":"codex","options":{{"deep":{deep}}}}},"reasoningEffort":null}}"#
        )
    };
    // A compact stored document (Node reads one) is read, cloned and answered.
    f.seed_text(&format!(r#"{{"schemaVersion":1,"tenantId":"tenant","userId":"user","lastModelChoicePreference":{},"updatedAt":"{SEEDED}"}}"#, choice("codex")));
    let read = f.raw("user", "GET", "");
    assert_eq!(read["status"], 200);
    assert!(read["bodyJson"].as_str().unwrap().contains(&deep));
    // Refused writes dispose of the validated payload iteratively too.
    let unqualified = format!(
        r#"{{"lastModelChoicePreference":{}}}"#,
        choice("creator-local")
    );
    assert_eq!(
        f.raw("user", "PATCH", &unqualified)["bodyJson"],
        r#"{"ok":false,"error":"native_default_route_unqualified","code":"native_default_route_unqualified"}"#
    );
    let invalid = unqualified.replace(r#""reasoningEffort":null"#, r#""reasoningEffort":7"#);
    assert_eq!(f.raw("user", "PATCH", &invalid)["status"], 400);
}

#[test]
fn harness_default_spellings_follow_the_typescript_predicate() {
    for (value, expected) in [
        ("codevalanche-harness-default", true),
        (" codex:CODEVALANCHE-HARNESS-DEFAULT\u{feff}", true),
        ("a:b:codevalanche-harness-default", false),
        (":codevalanche-harness-default", true),
        ("codevalanche-harness-default:x", false),
        ("", false),
    ] {
        assert_eq!(
            is_harness_default_model_id(&units(value)),
            expected,
            "{value:?}"
        );
    }
}
