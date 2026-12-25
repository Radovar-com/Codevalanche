use codevalanche_conversation_import::JsString;
use codevalanche_conversations::{conversations, Context, ProjectsContext};
use codevalanche_projects::registry;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    sync::Arc,
};
fn setup() -> (tempfile::TempDir, Context, String) {
    for name in ["FN4_TEST_ROOT", "CARGO_TARGET_DIR", "FN4_NODE_EXECUTABLE"] {
        assert!(std::env::var_os(name).is_some(), "Set {name}")
    }
    let base = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").unwrap())
        .canonicalize()
        .unwrap();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap();
    assert!(base.starts_with(repo.join(".fn4-tools").canonicalize().unwrap()));
    let temp = tempfile::tempdir_in(base).unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let wid = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Raw summary metadata"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let ctx = Context {
        projects: ctx.projects,
        ids: Arc::new(|| "00000000-0000-4000-8000-000000000001".into()),
    };
    (temp, ctx, wid)
}
fn oracle(raw: &str) -> Value {
    let mut child = Command::new(std::env::var_os("FN4_NODE_EXECUTABLE").unwrap())
        .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../.."))
        .args([
            "--experimental-transform-types",
            "tests/chat/fn4-summary-raw-metadata-oracle.mjs",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            serde_json::to_string(&json!({"raw":raw}))
                .unwrap()
                .as_bytes(),
        )
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    id: String,
    model_id: Option<JsString>,
    reasoning_effort: Option<JsString>,
    permission_mode: Option<JsString>,
    forked_from_run_id: Option<JsString>,
}
fn metadata(raw: &str) -> Metadata {
    serde_json::from_str(raw).unwrap()
}
fn document(ctx: &Context, wid: &str) -> String {
    std::fs::read_to_string(
        ctx.creator_root(wid, "workspace.read")
            .unwrap()
            .join("conversations.json"),
    )
    .unwrap()
}
fn assert_source(raw: &str) {
    let expected = oracle(raw);
    assert_eq!(expected["valid"], true);
    assert_eq!(
        raw,
        expected["raw"].as_str().unwrap(),
        "Summary field order/string bytes differ from actual TS schema"
    );
}

#[test]
fn raw_create_preserves_legacy_model_effort_permissions_and_fork_metadata() {
    let (_temp, ctx, wid) = setup();
    let source = r#"{"title":"Fork: source","titleSource":"user","modelId":" \ufeffopenai:legacy\ud800\u00a0","reasoningEffort":"future\udfff","permissionMode":"  mode\ud801  ","forkedFromRunId":" run\udfff "}"#;
    let raw = conversations::create_raw(&ctx, &wid, source)
        .expect("Schema-valid UTF16 metadata must be accepted losslessly");
    let row = metadata(&raw);
    assert_eq!(
        row.model_id.unwrap(),
        JsString::from_units("openai:legacy".encode_utf16().chain([0xd800]).collect())
    );
    assert_eq!(
        row.reasoning_effort.unwrap(),
        JsString::from_units("future".encode_utf16().chain([0xdfff]).collect())
    );
    assert_eq!(
        row.permission_mode.unwrap(),
        JsString::from_units("mode".encode_utf16().chain([0xd801]).collect())
    );
    assert_eq!(
        row.forked_from_run_id.unwrap(),
        JsString::from_units("run".encode_utf16().chain([0xdfff]).collect())
    );
    assert_source(&raw);
    assert_eq!(
        document(&ctx, &wid),
        oracle(&raw)["document"].as_str().unwrap()
    );
    let reopened = Context::new(ctx.projects.clone());
    assert_eq!(
        conversations::raw_get(&reopened, &wid, &row.id)
            .unwrap()
            .unwrap(),
        raw
    );
}
#[test]
fn raw_update_distinguishes_absent_null_blank_and_preserves_other_metadata() {
    let (_temp, ctx, wid) = setup();
    let raw = conversations::create_raw(
        &ctx,
        &wid,
        r#"{"modelId":"m\ud800","reasoningEffort":"e\udfff","permissionMode":"p\ud801"}"#,
    )
    .unwrap();
    let id = metadata(&raw).id;
    let renamed = conversations::update_raw(&ctx, &wid, &id, r#"{"title":"Renamed"}"#).unwrap();
    let row = metadata(&renamed);
    assert_eq!(
        row.model_id.unwrap(),
        JsString::from_units(vec![109, 0xd800])
    );
    assert_eq!(
        row.reasoning_effort.unwrap(),
        JsString::from_units(vec![101, 0xdfff])
    );
    let nulls = conversations::update_raw(
        &ctx,
        &wid,
        &id,
        r#"{"modelId":null,"reasoningEffort":"","permissionMode":" \ufeff "}"#,
    )
    .unwrap();
    let row = metadata(&nulls);
    assert!(
        row.model_id.is_none() && row.reasoning_effort.is_none() && row.permission_mode.is_none()
    );
    assert_source(&nulls);
    let next = conversations::update_raw(
        &ctx,
        &wid,
        &id,
        r#"{"modelId":" n\udfff ","reasoningEffort":" \ud800 ","permissionMode":" q\ud800 "}"#,
    )
    .unwrap();
    assert_source(&next);
    assert_eq!(
        metadata(&next).reasoning_effort.unwrap().units(),
        &[32, 0xd800, 32]
    );
    assert_eq!(
        document(&ctx, &wid),
        oracle(&next)["document"].as_str().unwrap()
    );
}
#[test]
fn raw_legacy_nullable_strings_survive_read_receipt_and_fresh_reopen() {
    let (_temp, ctx, wid) = setup();
    let created = conversations::create(&ctx, &wid, &json!({"title":"Legacy"})).unwrap();
    let id = created["id"].as_str().unwrap();
    let mut text = serde_json::to_string(&created).unwrap();
    for key in [
        "modelId",
        "reasoningEffort",
        "permissionMode",
        "lastRunId",
        "lastActivityId",
        "lastActivityOrder",
        "forkedFromConversationId",
        "forkedFromRunId",
        "forkedFromMessageId",
    ] {
        text = text.replace(
            &format!("\"{key}\":null"),
            &format!("\"{key}\":\"legacy\\ud800\""),
        );
    }
    assert_eq!(oracle(&text)["valid"], true);
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    std::fs::write(
        &file,
        format!(
            "{{\"workspaceId\":{},\"conversations\":[{}]}}",
            serde_json::to_string(&wid).unwrap(),
            text
        ),
    )
    .unwrap();
    let reopened = Context::new(ctx.projects.clone());
    let raw = conversations::raw_get(&reopened, &wid, id)
        .expect("Valid raw legacy summary must load")
        .unwrap();
    assert_source(&raw);
    let next = conversations::update_raw(
        &reopened,
        &wid,
        id,
        r#"{"readAt":"2026-10-29T00:00:00.000Z"}"#,
    )
    .unwrap();
    for key in [
        "modelId",
        "reasoningEffort",
        "permissionMode",
        "lastRunId",
        "lastActivityId",
        "lastActivityOrder",
        "forkedFromConversationId",
        "forkedFromRunId",
        "forkedFromMessageId",
    ] {
        assert!(
            next.contains(&format!("\"{key}\":\"legacy\\ud800\"")),
            "Lost raw field {key}"
        );
    }
    assert_source(&next);
    assert_eq!(
        document(&reopened, &wid),
        oracle(&next)["document"].as_str().unwrap()
    );
}
#[test]
fn ordinary_summary_field_order_and_pretty_bytes_match_actual_ts() {
    let (_temp, ctx, wid) = setup();
    let raw=conversations::create_raw(&ctx,&wid,r#"{"title":"Ordinary","modelId":" model ","reasoningEffort":"high","permissionMode":" full ","sideChat":true}"#).unwrap();
    assert_source(&raw);
    assert_eq!(
        document(&ctx, &wid),
        oracle(&raw)["document"].as_str().unwrap()
    );
}
#[test]
fn raw_metadata_keeps_source_utf16_length_limits_without_partial_persistence() {
    for (key, limit) in [("permissionMode", 256), ("reasoningEffort", 64)] {
        let (_temp, ctx, wid) = setup();
        let raw = conversations::create_raw(&ctx, &wid, r#"{"title":"Existing"}"#).unwrap();
        let id = metadata(&raw).id;
        let before = document(&ctx, &wid);
        let invalid = format!("{{\"{key}\":\"{}\"}}", "\\ud800".repeat(limit + 1));
        assert!(conversations::update_raw(&ctx, &wid, &id, &invalid).is_err());
        assert_eq!(document(&ctx, &wid), before);
    }
}

#[test]
fn raw_internal_parent_remains_hidden_and_legacy_title_source_keeps_ts_order() {
    let (_temp, ctx, wid) = setup();
    let source = format!(
        r#"{{"id":"legacy","workspaceId":{},"title":"New conversation","createdAt":"2026-10-29T00:00:00.000Z","updatedAt":"2026-10-29T00:00:00.000Z","internalVoiceParentConversationId":"\ud800","modelId":"legacy\udfff"}}"#,
        serde_json::to_string(&wid).unwrap()
    );
    let expected = oracle(&source);
    assert_eq!(expected["valid"], true);
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(
        &file,
        format!(
            "{{\"workspaceId\":{},\"conversations\":[{}]}}",
            serde_json::to_string(&wid).unwrap(),
            source
        ),
    )
    .unwrap();
    let reopened = Context::new(ctx.projects.clone());
    assert_eq!(
        conversations::raw_get(&reopened, &wid, "legacy")
            .unwrap()
            .unwrap(),
        expected["raw"].as_str().unwrap()
    );
    assert_eq!(
        conversations::raw_list(&reopened, &wid, "include").unwrap(),
        "[]"
    );
    assert!(conversations::auto_title(
        &reopened,
        &wid,
        "legacy",
        "Would replace a visible default"
    )
    .unwrap()
    .is_none());
    assert!(conversations::apply_generated_title(
        &reopened,
        &wid,
        "legacy",
        &JsString::from("Would replace")
    )
    .unwrap()
    .is_none());
    assert!(conversations::create_internal_voice(
        &reopened,
        &wid,
        "cwv_00000000-0000-4000-8000-000000000001",
        "legacy",
        "model"
    )
    .is_err());
    conversations::create_raw(&reopened, &wid, r#"{"title":"Other"}"#).unwrap();
    let raw = conversations::raw_get(&reopened, &wid, "legacy")
        .unwrap()
        .unwrap();
    assert_eq!(
        raw,
        oracle(expected["raw"].as_str().unwrap())["raw"]
            .as_str()
            .unwrap()
    );
    assert!(raw.contains(r#""modelId":"legacy\udfff""#));
}

#[test]
fn activity_touch_compares_raw_legacy_order_as_utf16_without_overwriting_it() {
    let (_temp, ctx, wid) = setup();
    let created = conversations::create(&ctx, &wid, &json!({"title":"Legacy activity"})).unwrap();
    let id = created["id"].as_str().unwrap();
    let raw = serde_json::to_string(&created)
        .unwrap()
        .replace(
            r#""lastActivityOrder":null"#,
            r#""lastActivityOrder":"\ud800""#,
        )
        .replace(r#""lastRunId":null"#, r#""lastRunId":"run\udfff""#);
    assert_eq!(oracle(&raw)["valid"], true);
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    std::fs::write(
        file,
        format!(
            "{{\"workspaceId\":{},\"conversations\":[{}]}}",
            serde_json::to_string(&wid).unwrap(),
            raw
        ),
    )
    .unwrap();
    let message=serde_json::from_value(json!({"id":"new-message","conversationId":id,"role":"user","title":"New","body":"New body","modelId":"model","createdAt":"2026-10-29T01:00:00.000Z"})).unwrap();
    conversations::touch(
        &ctx.with_now("2026-10-29T01:00:00.000Z"),
        &wid,
        id,
        &message,
    )
    .unwrap();
    let next = conversations::raw_get(&ctx, &wid, id).unwrap().unwrap();
    assert_eq!(next,raw,"JS UTF16 old order sorts after the new ASCII timestamp; no activity metadata may be overwritten");
}

/// Schema gate (INVENTAR §12.5): a row with every key the TS schema declares
/// (`fn4-summary-schema-gate-oracle.mjs`) is read and rewritten by the native
/// ledger exactly as the TS ledger writes it: same keys, shape order.
/// `coordinatorIntent` was dropped here before. A key the schema does not
/// declare is the one difference: TS strips it, the native ledger writes it back
/// unchanged after the known ones, so an older app loses nothing a newer one wrote.
#[test]
fn every_ts_schema_key_round_trips_through_a_native_rewrite() {
    let (_temp, ctx, wid) = setup();
    let gate = |others: &[String]| -> Value {
        let others: Vec<Value> = others
            .iter()
            .map(|raw| serde_json::from_str(raw).unwrap())
            .collect();
        let mut child = Command::new(std::env::var_os("FN4_NODE_EXECUTABLE").unwrap())
            .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../.."))
            .args([
                "--experimental-transform-types",
                "tests/chat/fn4-summary-schema-gate-oracle.mjs",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(
                json!({"workspaceId":wid,"others":others})
                    .to_string()
                    .as_bytes(),
            )
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    };
    let expected = gate(&[]);
    // The committed vector is the same oracle run; a drift in either side fails.
    let vector: Value = serde_json::from_str(
        &std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(
            "../../../../tests/fixtures/conversation-summary-full-row-node.json",
        ))
        .unwrap()
        .replace("__WORKSPACE_ID__", &wid),
    )
    .unwrap();
    assert_eq!(
        vector["keys"], expected["keys"],
        "Re-run tests/chat/fn4-summary-schema-gate-oracle.mjs --write"
    );
    assert_eq!(
        vector["raw"], expected["raw"],
        "Re-run tests/chat/fn4-summary-schema-gate-oracle.mjs --write"
    );
    let source = expected["source"].as_str().unwrap();
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(
        &file,
        format!(
            "{{\"workspaceId\":{},\"conversations\":[{source}]}}",
            serde_json::to_string(&wid).unwrap()
        ),
    )
    .unwrap();
    let reopened = Context::new(ctx.projects.clone());
    assert_eq!(
        conversations::raw_get(&reopened, &wid, "cwc_schema_gate")
            .unwrap()
            .unwrap(),
        format!("{},\"notInSchema\":{{\"kept\":false}}}}", expected["raw"].as_str().unwrap().strip_suffix('}').unwrap()),
        "Native read differs from the TS schema parse"
    );
    // Any native write rewrites every row of the ledger.
    let other = conversations::create_raw(&ctx, &wid, r#"{"title":"Other"}"#).unwrap();
    let written = document(&ctx, &wid);
    let undeclared = ",\n      \"notInSchema\": {\"kept\":false}";
    assert_eq!(written.matches(undeclared).count(), 1, "the undeclared key is written back once: {written}");
    assert_eq!(
        written.replace(undeclared, ""),
        gate(&[other])["document"].as_str().unwrap(),
        "Native rewrite differs from the TS ledger bytes"
    );
    assert!(document(&ctx, &wid).contains("\"admittedRunId\": \"run_admitted\""));
}

#[test]
fn coordinator_intent_is_validated_like_the_strict_ts_object() {
    let (_temp, ctx, wid) = setup();
    let created = conversations::create(&ctx, &wid, &json!({"title":"Lead"})).unwrap();
    let base = serde_json::to_string(&created).unwrap();
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    for (intent, valid) in [
        (r#"{"admittedRunId":null}"#, true),
        (r#"{"admittedRunId":"run_1"}"#, true),
        (r#"{"admittedRunId":""}"#, false),
        (r#"{}"#, false),
        (r#"{"admittedRunId":null,"extra":1}"#, false),
        (r#"{"admittedRunId":7}"#, false),
        ("true", false),
        ("null", false),
    ] {
        let row = base.replacen('{', &format!("{{\"coordinatorIntent\":{intent},"), 1);
        assert_eq!(oracle(&row)["valid"], valid, "TS verdict for {intent}");
        std::fs::write(
            &file,
            format!(
                "{{\"workspaceId\":{},\"conversations\":[{row}]}}",
                serde_json::to_string(&wid).unwrap()
            ),
        )
        .unwrap();
        let read = conversations::raw_get(
            &Context::new(ctx.projects.clone()),
            &wid,
            created["id"].as_str().unwrap(),
        );
        assert_eq!(read.is_ok(), valid, "Native verdict for {intent}");
        if valid {
            assert_eq!(
                read.unwrap().unwrap(),
                oracle(&row)["raw"].as_str().unwrap()
            );
        }
    }
}

/// The line under a task's title (Maintainer, 8 Nov 2026; 1.1.36, bug 11): only a
/// model-written recap of the agent's reply, written after it for the run that
/// is still the latest. A reply alone never writes a sentence of its own; a
/// person's message and an app status line leave the line alone; the TS schema
/// reads the row byte for byte.
#[test]
fn only_the_model_recap_of_an_agent_reply_lands_on_the_summary() {
    let (_temp, ctx, wid) = setup();
    let created = conversations::create(&ctx, &wid, &json!({"title":"Recap"})).unwrap();
    let id = created["id"].as_str().unwrap();
    let read = || {
        let raw = conversations::raw_get(&ctx, &wid, id).unwrap().unwrap();
        let row: Value = serde_json::from_str(&raw).unwrap();
        (raw, row)
    };
    let touch = |at: &str, message: Value| {
        let message = serde_json::from_value(message).unwrap();
        conversations::touch(&ctx.with_now(at), &wid, id, &message).unwrap();
        read()
    };
    let (_, row) = touch("2026-10-29T01:00:00.000Z", json!({"id":"u1","conversationId":id,"role":"user","title":"You","body":"Fix the export button please","modelId":"m","createdAt":"2026-10-29T01:00:00.000Z","runId":"run1"}));
    assert!(row.get("lastReplyRecap").is_none(), "a person's message is not a reply");
    let (_, row) = touch("2026-10-29T01:01:00.000Z", json!({"id":"desktop-run-assistant:run1","conversationId":id,"role":"assistant","title":"Agent","body":"Done.

**Fixed** the export button on Safari; tests pass.

```
log
```","modelId":"m","createdAt":"2026-10-29T01:01:00.000Z","runId":"run1"}));
    assert!(row.get("lastReplyRecap").is_none(), "the reply's own sentences are never the line");
    assert!(conversations::apply_reply_recap(&ctx, &wid, id, "run1", "Export button fixed on Safari; tests pass").unwrap());
    let (raw, row) = read();
    assert_eq!(row["lastReplyRecap"], "Export button fixed on Safari; tests pass");
    assert_source(&raw);
    let (_, row) = touch("2026-10-29T01:02:00.000Z", json!({"id":"u2","conversationId":id,"role":"user","title":"You","body":"Thanks","modelId":"m","createdAt":"2026-10-29T01:02:00.000Z","runId":"run2"}));
    assert_eq!(row["lastReplyRecap"], "Export button fixed on Safari; tests pass", "kept until the next model recap");
    let (_, row) = touch("2026-10-29T01:03:00.000Z", json!({"id":"status","conversationId":id,"role":"assistant","title":"App","body":"Stopped","statusLabel":"Stopped","modelId":"m","createdAt":"2026-10-29T01:03:00.000Z"}));
    assert_eq!(row["lastReplyRecap"], "Export button fixed on Safari; tests pass", "an app status line is not the agent's reply");
    let (_, row) = touch("2026-10-29T01:04:00.000Z", json!({"id":"desktop-run-assistant:run2","conversationId":id,"role":"assistant","title":"Agent","body":"```
only code
```","modelId":"m","createdAt":"2026-10-29T01:04:00.000Z","runId":"run2"}));
    assert_eq!(row["lastReplyRecap"], "Export button fixed on Safari; tests pass", "a new reply keeps the line until its own model recap");
}

#[test]
fn restored_summary_rejects_late_activity_and_reply_recap() {
    let (temp, ctx, wid) = setup();
    let chat = conversations::create(&ctx, &wid, &json!({"title":"Before deletion"})).unwrap();
    let cid = chat["id"].as_str().unwrap();
    let message = serde_json::from_value(json!({
        "id":"desktop-run-assistant:run1", "conversationId":cid, "role":"assistant",
        "title":"Agent", "body":"Synthetic reply", "modelId":"m",
        "createdAt":"2026-10-29T01:01:00.000Z", "runId":"run1"
    })).unwrap();
    conversations::touch(&ctx, &wid, cid, &message).unwrap();
    let creator = ctx.creator_root(&wid, "workspace.read").unwrap();
    let file = creator.join("conversations.json");
    let before = std::fs::read(&file).unwrap();
    codevalanche_conversations::archive::erase::erase(&ctx, &wid, cid).unwrap();
    std::fs::rename(creator.join("archive-deletions.json"), temp.path().join("after-delete.json")).unwrap();
    std::fs::write(&file, &before).unwrap();

    let fresh = Context::new(ctx.projects.clone());
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    assert!(!conversations::apply_reply_recap(&fresh, &wid, cid, "run1", &marker).unwrap());
    assert_eq!(conversations::touch(&fresh, &wid, cid, &message).unwrap_err().status, 410);
    assert_eq!(std::fs::read(&file).unwrap(), before);
    assert_eq!(conversations::raw_get(&fresh, &wid, cid).unwrap_err().status, 410);
}
