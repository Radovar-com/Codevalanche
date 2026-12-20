#[path = "support/profil.rs"]
mod profil;

use codevalanche_conversations::{conversations, messages::Message};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn touch_duplicate_ledger(history: usize) -> Duration {
    let temp = tempfile::tempdir().unwrap();
    let context = profil::context(temp.path(), profil::TENANT, profil::OWNER);
    let workspace = codevalanche_projects::registry::handle(
        &context.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Conversation order fixture"}),
    )
    .unwrap();
    let workspace = workspace["workspace"]["id"].as_str().unwrap();
    let file = context
        .metadata_root(workspace, "workspace.read")
        .unwrap()
        .join(".creator/conversations.json");
    let row = |id: &str, title: &str| json!({"id":id,"workspaceId":workspace,"title":title,"createdAt":profil::NOW,"updatedAt":profil::NOW});
    let history_ids: Vec<_> = (0..history)
        .map(|i| format!("conversation_history_{i:06}"))
        .collect();
    let mut rows = vec![
        row("first", "First"),
        row("alpha", "Older alpha"),
        row("beta", "Older beta"),
    ];
    rows.extend(history_ids.iter().map(|id| row(id, "History")));
    let mut newest_beta = row("beta", "Latest beta");
    newest_beta["forNewerApp"] = json!({"flag":true});
    rows.extend([
        newest_beta,
        row("touched", "Touched"),
        row("alpha", "Latest alpha"),
    ]);
    std::fs::write(
        &file,
        serde_json::to_vec(&json!({"workspaceId":workspace,"conversations":rows})).unwrap(),
    )
    .unwrap();

    let message: Message = serde_json::from_value(json!({
        "id":"message_fixture","conversationId":"touched","role":"user","title":"Prompt",
        "body":"Synthetic prompt","createdAt":profil::NOW,"runId":"run_fixture"
    }))
    .unwrap();
    let start = Instant::now();
    conversations::touch(&context, workspace, "touched", &message).unwrap();
    let elapsed = start.elapsed();

    // Rust's incumbent retain/push and TypeScript's remove/push both put the
    // surviving value at the last occurrence, independent of title or activity.
    let persisted: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let persisted = persisted["conversations"].as_array().unwrap();
    let expected_order: Vec<_> = std::iter::once("first")
        .chain(history_ids.iter().map(String::as_str))
        .chain(["beta", "touched", "alpha"])
        .collect();
    let actual_order: Vec<_> = persisted
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(actual_order, expected_order);
    assert_eq!(persisted[history + 1]["title"], "Latest beta");
    assert_eq!(persisted[history + 1]["forNewerApp"], json!({"flag":true}));
    assert_eq!(persisted[history + 2]["lastRunId"], "run_fixture");
    assert_eq!(persisted[history + 3]["title"], "Latest alpha");
    elapsed
}

#[test]
fn touch_persists_last_duplicate_values_in_last_occurrence_order() {
    touch_duplicate_ledger(3);
}

#[test]
fn touch_wide_ledger_scales_with_conversations() {
    let narrow = touch_duplicate_ledger(4_000);
    let wide = touch_duplicate_ledger(24_000);
    let scale = wide.as_secs_f64() / narrow.as_secs_f64();
    println!(
        "B2 touch rows=4000 ms={:.3} rows=24000 ms={:.3} ratio={scale:.3}",
        narrow.as_secs_f64() * 1_000.0,
        wide.as_secs_f64() * 1_000.0
    );
    assert!(
        scale < 8.0,
        "a sixfold larger ledger took {scale:.2} times as long"
    );
}

#[test]
fn touch_resolves_one_authorized_manifest_and_preserves_adopted_index_on_refusal() {
    use codevalanche_projects::{
        ProjectsContext, ProjectsError, ProjectsResult, WorkspaceAuthorization,
    };
    use std::fs;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    struct CountingAuthorization {
        workspace: String,
        root: Value,
        checks: AtomicUsize,
        allowed_checks: AtomicUsize,
    }

    impl WorkspaceAuthorization for CountingAuthorization {
        fn authorize(
            &self,
            ctx: &ProjectsContext,
            manifest: &Value,
            action: &str,
        ) -> ProjectsResult<()> {
            assert_eq!(action, "workspace.read");
            assert_eq!(manifest["id"], self.workspace);
            assert_eq!(manifest["rootDir"], self.root);
            assert_eq!(manifest["ownerId"], ctx.owner_id);
            assert_eq!(manifest["tenantId"], ctx.tenant_id);
            if self.checks.fetch_add(1, Ordering::Relaxed)
                < self.allowed_checks.load(Ordering::Relaxed)
            {
                Ok(())
            } else {
                Err(ProjectsError::new(
                    403,
                    "fixture_refused",
                    "Workspace access denied.",
                ))
            }
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mut ctx = profil::context(temp.path(), profil::TENANT, profil::OWNER);
    let adopted = temp.path().join("adopted-project");
    fs::create_dir(&adopted).unwrap();
    let created = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Adopted project", "rootDir":adopted}),
    )
    .unwrap();
    let workspace = created["workspace"]["id"].as_str().unwrap();
    let conversation =
        conversations::create(&ctx, workspace, &json!({"title":"Activity fixture"})).unwrap();
    let cid = conversation["id"].as_str().unwrap();
    conversations::update(&ctx, workspace, cid, &json!({"readAt":profil::NOW})).unwrap();
    let root = ctx.metadata_root(workspace, "workspace.read").unwrap();
    assert_ne!(
        root.canonicalize().unwrap(),
        adopted.canonicalize().unwrap()
    );
    assert_eq!(root, ctx.projects.workspace_dir(workspace).unwrap());
    let index = root.join(".creator/conversations.json");
    let adopted_index = adopted.join(".creator/conversations.json");
    assert!(!adopted_index.exists());

    let auth = Arc::new(CountingAuthorization {
        workspace: workspace.into(),
        root: created["workspace"]["rootDir"].clone(),
        checks: AtomicUsize::new(0),
        allowed_checks: AtomicUsize::new(usize::MAX),
    });
    ctx.projects.authorization = Some(auth.clone());
    let message: Message = serde_json::from_value(json!({
        "id":"touch_message","conversationId":cid,"role":"user","title":"Prompt",
        "body":"A new prompt","createdAt":profil::NOW,"runId":"accepted_run"
    }))
    .unwrap();
    conversations::touch(&ctx, workspace, cid, &message).unwrap();
    let accepted_checks = auth.checks.swap(0, Ordering::Relaxed);
    let durable_bytes = fs::read(&index).unwrap();
    let persisted: Value = serde_json::from_slice(&durable_bytes).unwrap();
    let row = &persisted["conversations"][0];
    assert_eq!(row["id"], cid);
    assert_eq!(row["title"], "Activity fixture");
    assert_eq!(row["lastRunId"], "accepted_run");
    assert!(row["readAt"].is_null());
    assert!(row["lastActivityId"].as_str().unwrap().starts_with("cwa_"));
    assert!(!adopted_index.exists());

    // Permit the registry's check but refuse the conversation action check.
    auth.allowed_checks.store(1, Ordering::Relaxed);
    let refused = Message {
        run_id: Some("refused_run".into()),
        ..message
    };
    let error = conversations::touch(&ctx, workspace, cid, &refused).unwrap_err();
    assert_eq!(error.status, 403);
    assert_eq!(error.code, "fixture_refused");
    assert_eq!(auth.checks.load(Ordering::Relaxed), 2);
    assert_eq!(fs::read(&index).unwrap(), durable_bytes);
    assert!(!adopted_index.exists());

    // Each resolution performs a registry authorization and the context's
    // requested workspace action. One resolution has exactly two checks.
    assert_eq!(
        accepted_checks, 2,
        "touch resolved the authorized project twice"
    );
}
