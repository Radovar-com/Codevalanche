use codevalanche_conversations::{
    archive::{
        self,
        deletion::{Reference, Request},
        Admission, ArchiveEvidence, ArchivePolicy, ArchiveSettings, AutomationRun,
    },
    Context, ProjectsContext, Result,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};
fn temp() -> tempfile::TempDir {
    tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
        .unwrap()
}
fn ctx(root: &Path) -> Context {
    Context::with_ids(
        ProjectsContext {
            storage_root: root.join("projects"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "tenant".into(),
            owner_id: "owner".into(),
            now: "2026-01-01T00:00:00.000Z".into(),
            authorization: None,
        },
        Arc::new(|| uuid::Uuid::new_v4().to_string()),
    )
}
struct Reserved;
impl Admission for Reserved {
    fn check_current(&self) -> Result<()> {
        Ok(())
    }
}
#[derive(Default)]
struct Evidence {
    active: Vec<String>,
    queued: Vec<String>,
    /// The conversations whose other owners were told they are erased.
    erased: std::sync::Mutex<Vec<(String, String)>>,
}
impl ArchiveEvidence for Evidence {
    fn reserve(&self, _: &Context, _: &str, _: &str) -> Result<Box<dyn Admission>> {
        Ok(Box::new(Reserved))
    }
    fn active_conversation_ids(&self, _: &Context, _: &Value) -> Result<Vec<String>> {
        Ok(self.active.clone())
    }
    fn queued_conversation_ids(&self, _: &Context, _: &Value, _: &[String]) -> Result<Vec<String>> {
        Ok(self.queued.clone())
    }
    fn remove_purged_queue(&self, _: &Context, _: &Value, _: &str) -> Result<()> {
        Ok(())
    }
    fn erased(&self, _: &Context, workspace_id: &str, conversation_id: &str) {
        self.erased.lock().unwrap().push((workspace_id.into(), conversation_id.into()));
    }
}
struct Policy;
impl ArchivePolicy for Policy {
    fn settings(&self, _: &Context) -> Result<ArchiveSettings> {
        Ok(ArchiveSettings {
            auto_archive_inactive_conversations: true,
            archive_after_days: 7,
        })
    }
    fn automation_runs(&self, _: &Context, _: &Value) -> Result<Vec<AutomationRun>> {
        Ok(Vec::new())
    }
}
fn project(ctx: &Context) -> Value {
    codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Archive fixture","templateId":"general_code_project"}),
    )
    .unwrap()["workspace"]
        .clone()
}
fn create(ctx: &Context, wid: &str, title: &str) -> String {
    codevalanche_conversations::conversations::create(ctx, wid, &json!({"title":title})).unwrap()
        ["id"]
        .as_str()
        .unwrap()
        .into()
}
fn all_files(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(base: &Path, root: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in std::fs::read_dir(root).unwrap() {
            let p = entry.unwrap().path();
            if p.is_dir() {
                walk(base, &p, out)
            } else {
                out.insert(
                    p.strip_prefix(base).unwrap().to_path_buf(),
                    std::fs::read(p).unwrap(),
                );
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}
#[test]
fn tombstones_erase_only_the_deleted_conversation_and_refuse_live_rows() {
    let root = temp();
    let ctx = ctx(root.path());
    let m = project(&ctx);
    let wid = m["id"].as_str().unwrap();
    let purge = create(&ctx, wid, "Purge");
    let active = create(&ctx, wid, "Active");
    let live = create(&ctx, wid, "Live");
    for cid in [&purge, &active] {
        codevalanche_conversations::conversations::update(
            &ctx,
            wid,
            cid,
            &json!({"archived":true}),
        )
        .unwrap();
    }
    let msg = codevalanche_conversations::messages::Message {
        id: "retained".into(),
        conversation_id: purge.clone(),
        role: "user".into(),
        title: "Saved".into(),
        body: "signed journal survives".into(),
        created_at: ctx.now().unwrap(),
        model_id: "".into(),
        origin_conversation_id: None,
        run_id: None,
        run_status: None,
        steer_segment_lead: None,
        extra: Default::default(),
    };
    codevalanche_conversations::messages::append(
        &ctx,
        wid,
        &purge,
        &[msg],
        codevalanche_conversations::messages::AppendAuthority::Client,
    )
    .unwrap();
    let registry = ctx.projects.workspace_dir(wid).unwrap();
    std::fs::write(registry.join("keep-code.txt"), b"project code").unwrap();
    let before = all_files(&registry);
    let refs = vec![
        Reference {
            workspace_id: wid.into(),
            conversation_id: purge.clone(),
        },
        Reference {
            workspace_id: wid.into(),
            conversation_id: active.clone(),
        },
        Reference {
            workspace_id: wid.into(),
            conversation_id: live.clone(),
        },
    ];
    let request = Request {
        project_id: wid.into(),
        conversation_ids: refs,
    };
    let evidence = Evidence {
        active: vec![active.clone()],
        queued: Vec::new(),
        ..Default::default()
    };
    let result = archive::deletion::delete(&ctx, &request, &evidence).unwrap();
    assert_eq!(result["deleted"].as_array().unwrap().len(), 1);
    // 24 Nov 2026: a delete from the archive tells the conversation's other
    // owners (the agent journal, the AI tool's own record) exactly as Delete
    // chat does, and only for what was really deleted.
    assert_eq!(*evidence.erased.lock().unwrap(), vec![(wid.to_owned(), purge.clone())]);
    let reasons = result["failed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["reason"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(reasons.contains(&"running"));
    assert!(reasons.contains(&"changed"));
    let after = all_files(&registry);
    // Delete is permanent (Maintainer, 13 Nov 2026): the deleted conversation's own
    // message store is erased; every other byte (project code, the other
    // conversations, their journals) stays as it was.
    let erased_key = codevalanche_conversations::messages::journal::key(&purge);
    let is_erased = |path: &std::path::Path| {
        path.components().any(|part| part.as_os_str() == "conversation-messages-v2")
            && path.components().any(|part| part.as_os_str() == erased_key.as_str())
    };
    let mut erased = 0;
    for (path, bytes) in before {
        if is_erased(&path) {
            assert!(after.get(&path).is_none(), "the deleted conversation's file stays: {}", path.display());
            erased += 1;
            continue;
        }
        // The conversation index loses exactly the deleted row; every other row stays byte-identical.
        if path.ends_with(std::path::Path::new(".creator").join("conversations.json")) {
            let rows = |bytes: &[u8]| -> Vec<serde_json::Value> {
                let doc: serde_json::Value = serde_json::from_slice(bytes).unwrap();
                doc["conversations"].as_array().unwrap().clone()
            };
            let mut expected = rows(&bytes);
            expected.retain(|row| row["id"] != purge.as_str());
            assert_eq!(rows(after.get(&path).unwrap()), expected, "only the deleted row leaves the index");
            assert!(rows(&bytes).len() == expected.len() + 1, "the deleted row was listed before");
            continue;
        }
        assert_eq!(
            after.get(&path),
            Some(&bytes),
            "existing file changed: {}",
            path.display()
        );
    }
    assert!(erased > 0, "the deleted conversation's messages are erased");
    assert!(codevalanche_conversations::messages::list(&ctx, wid, &purge).is_err());
    let repeated = archive::deletion::delete(
        &ctx,
        &Request {
            project_id: wid.into(),
            conversation_ids: vec![Reference {
                workspace_id: wid.into(),
                conversation_id: purge,
            }],
        },
        &Evidence::default(),
    )
    .unwrap();
    assert_eq!(repeated["deleted"].as_array().unwrap().len(), 1);
}
#[test]
fn projectless_scope_is_taken_from_archive_provenance() {
    let root = temp();
    let ctx = ctx(root.path());
    let m = project(&ctx);
    let wid = m["id"].as_str().unwrap();
    let cid = create(&ctx, wid, "Projectless record");
    codevalanche_conversations::conversations::update(
        &ctx,
        wid,
        &cid,
        &json!({"archived":true,"archiveOriginProjectless":true}),
    )
    .unwrap();
    let result = archive::deletion::delete(
        &ctx,
        &Request {
            project_id: archive::PROJECTLESS_SCOPE.into(),
            conversation_ids: vec![Reference {
                workspace_id: wid.into(),
                conversation_id: cid,
            }],
        },
        &Evidence::default(),
    )
    .unwrap();
    assert_eq!(result["deleted"].as_array().unwrap().len(), 1);
}
#[test]
fn sweep_plan_matches_actual_ts_and_uses_persisted_activity_not_rename_time() {
    let root = temp();
    let base = ctx(root.path());
    let m = project(&base);
    let wid = m["id"].as_str().unwrap();
    let old = create(&base, wid, "Old conversation");
    let active = create(&base, wid, "Active conversation");
    let queued = create(&base, wid, "Queued conversation");
    let now = base.with_now("2026-10-29T00:00:00.000Z");
    codevalanche_conversations::conversations::update(
        &now,
        wid,
        &old,
        &json!({"title":"Renamed a moment ago"}),
    )
    .unwrap();
    let evidence = Evidence {
        active: vec![active.clone()],
        queued: vec![queued.clone()],
        ..Default::default()
    };
    let settings = Policy.settings(&now).unwrap();
    let (plan, unevaluated) = archive::sweep::build(&now, &settings, &evidence, &Policy).unwrap();
    assert!(unevaluated.is_empty());
    assert_eq!(plan.eligible_count, 1);
    let rows = codevalanche_conversations::conversations::list(&now, wid, "exclude").unwrap();
    let candidates=rows.into_iter().map(|row|json!({"workspaceId":wid,"workspaceName":m["name"],"workspaceRootDir":m["rootDir"],"conversationId":row["id"],"title":row["title"],"pinned":row["pinned"],"archived":row["archived"],"deletedAt":row["deletedAt"],"lastActivityOrder":row["lastActivityOrder"],"lastActivityId":row["lastActivityId"],"readAt":row["readAt"],"createdAt":row["createdAt"],"updatedAt":row["updatedAt"],"hasActiveRun":row["id"]==active,"hasQueuedPrompts":row["id"]==queued,"hasPendingDecision":false,"ownership":{"kind":"none"},"projectless":false})).collect::<Vec<_>>();
    let input = json!({"command":"archive-plan","roots":{"profile":root.path().join("profile"),"claude":root.path().join("claude"),"codex":root.path().join("codex"),"cursor":root.path().join("cursor")},"input":{"candidates":candidates,"settings":settings,"nowMs":chrono::DateTime::parse_from_rfc3339(&now.now().unwrap()).unwrap().timestamp_millis()}});
    let node = std::env::var_os("FN4_NODE_EXECUTABLE").expect("FN4_NODE_EXECUTABLE required");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/chat/fn4-import-oracle.mjs");
    let mut child = Command::new(node)
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(serde_json::to_value(plan).unwrap(), expected);
    let (_, unevaluated) =
        archive::sweep::build(&now, &settings, &archive::UnavailableArchiveOwners, &Policy)
            .unwrap();
    assert_eq!(unevaluated, vec![wid]);
}

#[test]
fn census_reads_sidecar_authority_when_adopted_code_folder_is_offline() {
    let root = temp();
    let ctx = ctx(root.path());
    let external = root.path().join("external-code");
    std::fs::create_dir(&external).unwrap();
    let m=codevalanche_projects::registry::handle(&ctx.projects,"POST",None,&Default::default(),&json!({"name":"Offline adopted project","rootDir":external,"templateId":"general_code_project"})).unwrap()["workspace"].clone();
    let wid = m["id"].as_str().unwrap();
    let registry = ctx.projects.workspace_dir(wid).unwrap();
    let cid = create(&ctx, wid, "Archived before offline");
    codevalanche_conversations::conversations::update(&ctx, wid, &cid, &json!({"archived":true}))
        .unwrap();
    std::fs::write(registry.join("registry-removed.json"),json!({"workspaceId":wid,"tenantId":"tenant","removedAt":"2026-10-28T00:00:00.000Z","removedBy":"owner","note":"Fixture removal"}).to_string()).unwrap();
    let moved = root.path().join("moved-code");
    assert!(external.starts_with(root.path()) && moved.starts_with(root.path()));
    std::fs::rename(&external, &moved).unwrap();
    let (removed, unlisted) = archive::census::list(&ctx).unwrap();
    assert!(unlisted.is_empty());
    assert_eq!(removed.len(), 1);
    assert_eq!(removed[0]["workspaceId"], wid);
    assert_eq!(removed[0]["kind"], "adopted");
    assert_eq!(
        removed[0]["codeFolder"],
        external.to_string_lossy().as_ref()
    );
    let result = archive::deletion::delete(
        &ctx,
        &Request {
            project_id: wid.into(),
            conversation_ids: vec![Reference {
                workspace_id: wid.into(),
                conversation_id: cid,
            }],
        },
        &Evidence::default(),
    )
    .unwrap();
    assert_eq!(result["deleted"].as_array().unwrap().len(), 1);
    assert!(!external.exists());
    assert!(moved.exists());
}

#[test]
fn census_lists_missing_and_unreadable_projects_and_corrupt_incomplete_cleanup() {
    let root = temp();
    let ctx = ctx(root.path());
    let m = project(&ctx);
    let wid = m["id"].as_str().unwrap();
    let registry = ctx.projects.workspace_dir(wid).unwrap();
    let gone = root.path().join("gone-code");
    std::fs::write(
        registry.join("registry-missing.json"),
        json!({"rootDir":gone,"firstSeenMissingAt":"2026-10-20T00:00:00.000Z"}).to_string(),
    )
    .unwrap();
    let incomplete = ctx.projects.workspace_dir("incomplete").unwrap();
    std::fs::create_dir(&incomplete).unwrap();
    std::fs::write(
        incomplete.join("registry-deletion-intent.json"),
        b"{malformed",
    )
    .unwrap();
    let (removed, unlisted) = archive::census::list(&ctx).unwrap();
    assert_eq!(removed.len(), 1);
    assert_eq!(removed[0]["workspaceId"], "incomplete");
    assert_eq!(removed[0]["cleanupIncomplete"], true);
    assert_eq!(unlisted.len(), 1);
    assert_eq!(unlisted[0]["kind"], "folder_missing");
    assert_eq!(unlisted[0]["path"], gone.to_string_lossy().as_ref());
    std::fs::create_dir(&gone).unwrap();
    std::fs::write(
        registry.join("registry-unreadable.json"),
        json!({"reason":"  Fixture refusal  ","firstSeenUnreadableAt":"2026-10-21T00:00:00.000Z"})
            .to_string(),
    )
    .unwrap();
    // A present missing marker keeps precedence over unreadable, as in TS.
    assert!(archive::census::list(&ctx).unwrap().1.is_empty());
}

#[test]
fn old_archive_reopens_without_deleted_rows_and_keeps_skipped_chats() {
    use codevalanche_conversations::conversations;
    let root = temp();
    let first = ctx(root.path());
    let m = project(&first);
    let wid = m["id"].as_str().unwrap();
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    let gone = create(&first, wid, &marker);
    let active = create(&first, wid, "Working");
    let queued = create(&first, wid, "Queued");
    let retained = create(&first, wid, "Retained");
    for cid in [&gone, &active, &queued] {
        conversations::update(&first, wid, cid, &json!({"archived":true})).unwrap();
    }
    let creator = first.creator_root(wid, "workspace.read").unwrap();
    let snapshot = std::fs::read(creator.join("conversations.json")).unwrap();
    let request = Request {
        project_id: wid.to_owned(),
        conversation_ids: [&gone, &active, &queued, &retained].into_iter()
            .map(|cid| Reference { workspace_id: wid.to_owned(), conversation_id: cid.clone() })
            .collect(),
    };
    let evidence = Evidence {
        active: vec![active.clone()], queued: vec![queued.clone()], ..Default::default()
    };
    let result = archive::deletion::delete(&first, &request, &evidence).unwrap();
    assert_eq!(result["deleted"].as_array().unwrap().len(), 1);
    assert_eq!(result["failed"].as_array().unwrap().len(), 3);
    std::fs::write(creator.join("conversations.json"), &snapshot).unwrap();
    std::fs::write(creator.join("archive-deletions.json"), "[]").unwrap();
    drop(first);
    let reopened = ctx(root.path());
    let listed = conversations::raw_list(&reopened, wid, "include").unwrap();
    assert!(!listed.contains(&marker));
    for cid in [&active, &queued, &retained] {
        assert!(listed.contains(cid));
        assert!(conversations::get_import(&reopened, wid, cid).unwrap().is_some());
    }
    assert_eq!(conversations::get_import(&reopened, wid, &gone).unwrap_err().status, 410);
    assert_eq!(archive::deletion::deleted_by_project(&reopened)[wid].len(), 1);
}
