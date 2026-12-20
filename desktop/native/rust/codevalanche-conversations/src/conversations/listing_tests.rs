use super::*;
use crate::{dispatch, http::{Request, Response}, services::NativeServices};
use std::{cell::Cell, collections::BTreeMap, path::PathBuf, sync::{Arc, atomic::AtomicBool}};

thread_local! {
    static AFTER_READ: Cell<Option<Box<dyn FnOnce()>>> = const { Cell::new(None) };
    static READS: Cell<(usize, usize)> = const { Cell::new((0, 0)) };
}

pub(super) fn observe_read(bytes: usize) {
    if let Some(hook) = AFTER_READ.with(Cell::take) { hook(); }
    READS.with(|count| {
        let (reads, total) = count.get();
        count.set((reads + 1, total + bytes));
    });
}

fn reads() -> (usize, usize) {
    READS.with(|count| count.replace((0, 0)))
}

struct Services(bool);
impl NativeServices for Services {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(codevalanche_projects::OwnerUnboundAuthorization)
    }
    fn authorize(&self, _: &Context, action: &str) -> Result<()> {
        assert_eq!(action, "workspace.read");
        Ok(())
    }
    fn conversation_history_paging_enabled(&self, _: &Context) -> Result<bool> { Ok(self.0) }
    fn upload_admission(&self, _: &Context) -> Result<Option<Response>> { unreachable!() }
    fn projection(&self) -> &dyn crate::projection::ProjectionOwner { unreachable!() }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence { unreachable!() }
    fn goal_evidence(&self) -> Option<&dyn crate::goals::GoalEvidence> { unreachable!() }
    fn conversation_mutation(&self) -> &dyn crate::services::ConversationMutation { unreachable!() }
    fn import_service(&self, _: &Context) -> Result<Arc<crate::imports::ImportService>> { unreachable!() }
    fn archive_services(&self) -> crate::archive::http::ArchiveServices<'_> { unreachable!() }
    fn voice(&self, _: &Context, _: &Request<'_>, _: &AtomicBool) -> Result<Response> { unreachable!() }
}

const WID: &str = "cws_listing";
const NOW: &str = "2026-12-19T00:00:00.000Z";

fn fixture() -> (tempfile::TempDir, Context, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(crate::ProjectsContext {
        storage_root: dir.path().join("storage"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: NOW.into(),
        authorization: None,
    });
    let root = ctx.projects.workspace_dir(WID).unwrap();
    let meta = root.join(".creator");
    std::fs::create_dir_all(&meta).unwrap();
    codevalanche_projects::fs::write_json(&meta.join("workspace.json"), &json!({
        "id": WID, "name": WID, "slug": WID, "rootDir": root,
        "ownerId": ctx.projects.owner_id, "tenantId": ctx.projects.tenant_id,
        "templateId": "general_code_project", "gitManagement": "codevalanche",
        "gitInitialized": false, "createdAt": NOW, "updatedAt": NOW
    })).unwrap();
    (dir, ctx, meta.join("conversations.json"))
}

fn row(i: usize) -> Value {
    json!({"workspaceId":WID,"id":format!("c_{i:04}"),"title":"Legacy","createdAt":NOW,"updatedAt":NOW})
}

fn publish(file: &Path, rows: &[Value]) {
    codevalanche_projects::fs::write_json(file, &json!({"workspaceId":WID,"conversations":rows})).unwrap();
}

fn get(ctx: &Context, paging: bool, params: &[(&str, &str)]) -> Response {
    let query = params.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let request = Request {
        method: "GET", path: &format!("/api/codevalanche/workspaces/{WID}/conversations"),
        query: &query, headers: &BTreeMap::new(), body: &[],
    };
    dispatch::handle(ctx, &request, &Services(paging), &AtomicBool::new(false))
        .unwrap_or_else(Response::from_error)
}

fn body(response: &Response) -> Value {
    assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn sidebar_read_cost() {
    let mut warm = Vec::new();
    for n in [1, 1000] {
        let (_dir, ctx, file) = fixture();
        publish(&file, &(0..n).rev().map(row).collect::<Vec<_>>());
        let bytes = std::fs::metadata(&file).unwrap().len() as usize;
        reads();
        let first = get(&ctx, true, &[("archived", "include"), ("limit", "200")]);
        let cold = reads();
        let page = body(&first);
        assert_eq!(page["totalCount"], n);
        assert_eq!(page["conversations"].as_array().unwrap().len(), n.min(200));
        assert_eq!(page["nextCursor"].is_string(), n > 200);
        let full = get(&ctx, true, &[("archived", "include")]);
        let follow = reads();
        assert_eq!(body(&full)["conversations"].as_array().unwrap().len(), n);
        assert_eq!(full.headers["x-codevalanche-conversation-list-revision"].len(), 64);
        let cursor = page["nextCursor"].as_str();
        let mut query = vec![("archived", "include"), ("limit", "1")];
        if let Some(value) = cursor { query.push(("cursor", value)); }
        let next = body(&get(&ctx, true, &query));
        let repeat = reads();
        assert_eq!(next["conversations"][0]["id"], if n == 1 { "c_0000" } else { "c_0799" });
        println!("ledger rows={n} (payload reads, bytes) first={cold:?} full={follow:?} next={repeat:?}");
        assert_eq!(cold, (1, bytes));
        warm.push((follow, repeat));
    }
    #[cfg(windows)]
    assert_eq!(warm, [((0, 0), (0, 0)); 2]);
}

#[test]
fn same_timestamp_cursor_visits_every_visible_row_once() {
    let (_dir, ctx, file) = fixture();
    let mut rows: Vec<_> = (0..9).map(row).collect();
    rows[2]["pinned"] = json!(true);
    rows[5]["pinned"] = json!(true);
    rows[1]["archived"] = json!(true);
    rows[3]["deletedAt"] = json!(NOW);
    rows[4]["internalVoiceParentConversationId"] = json!("c_0000");
    rows[7]["updatedAt"] = json!("2026-12-18T00:00:00.000Z");
    rows[8]["futureField"] = json!({"retained":true});
    publish(&file, &rows);
    let mut ids = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..4 {
        let mut query = vec![("limit", "2")];
        if let Some(value) = cursor.as_deref() { query.push(("cursor", value)); }
        let page = body(&get(&ctx, true, &query));
        assert_eq!(page["totalCount"], 6);
        for item in page["conversations"].as_array().unwrap() {
            ids.push(item["id"].as_str().unwrap().to_owned());
            assert_eq!(item["titleSource"], "user");
            if item["id"] == "c_0008" { assert_eq!(item["futureField"]["retained"], true); }
        }
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() { break; }
    }
    assert!(cursor.is_none());
    assert_eq!(ids, ["c_0005", "c_0002", "c_0008", "c_0006", "c_0000", "c_0007"]);
    let only = body(&get(&ctx, true, &[("archived", "1"), ("limit", "2")]));
    assert_eq!(only["conversations"][0]["id"], "c_0001");
    assert_eq!(only["totalCount"], 1);
    let disabled = body(&get(&ctx, false, &[("limit", "1")]));
    assert_eq!(disabled["paged"], false);
    assert!(disabled["nextCursor"].is_null());
    assert_eq!(disabled["conversations"], body(&get(&ctx, true, &[]))["conversations"]);
    assert_eq!(disabled["conversations"][0]["id"], "c_0002");
    assert_eq!(get(&ctx, true, &[("cursor", "!")]).status, 400);
    assert_eq!(get(&ctx, true, &[("limit", "1001")]).status, 400);
}

#[test]
fn warm_list_rechecks_authorization_ledger_and_tombstones() {
    let (_dir, mut ctx, file) = fixture();
    let params = [("archived", "include"), ("limit", "1")];
    publish(&file, &[row(1)]);
    assert_eq!(body(&get(&ctx, true, &params))["totalCount"], 1);
    let complete = [("archived", "include")];
    let header = "x-codevalanche-conversation-list-revision";
    let before = get(&ctx, true, &complete).headers[header].clone();
    ctx.projects.owner_id = "different".into();
    assert_eq!(get(&ctx, true, &params).status, 403);
    ctx.projects.owner_id = "local-user".into();

    let original = std::fs::metadata(&file).unwrap();
    publish(&file, &[row(2)]);
    let handle = std::fs::OpenOptions::new().write(true).open(&file).unwrap();
    handle.set_modified(original.modified().unwrap()).unwrap();
    assert_eq!(handle.metadata().unwrap().len(), original.len());
    drop(handle);
    assert_eq!(body(&get(&ctx, true, &params))["conversations"][0]["id"], "c_0002");
    assert_ne!(before, get(&ctx, true, &complete).headers[header]);
    let tombstones = file.with_file_name("archive-deletions.json");
    codevalanche_projects::fs::write_json(&tombstones, &json!([{
        "conversationId":"c_0002", "projectId":WID, "deletedAt":NOW, "runIds":[]
    }])).unwrap();
    assert_eq!(body(&get(&ctx, true, &params))["totalCount"], 0);
    let mut invalid = row(9);
    invalid["updatedAt"] = json!("invalid");
    publish(&file, &[row(1), invalid]);
    assert_ne!(get(&ctx, true, &params).status, 200);
}

#[test]
fn concurrent_replacement_cannot_publish_stale_rows_under_the_new_revision() {
    let (_dir, ctx, file) = fixture();
    publish(&file, &[row(1)]);
    let params = [("archived", "include"), ("limit", "1")];
    let writer = file.clone();
    AFTER_READ.with(|hook| hook.set(Some(Box::new(move || {
        std::thread::spawn(move || publish(&writer, &[row(2)])).join().unwrap();
    }))));
    let first = body(&get(&ctx, true, &params));
    assert_eq!(first["conversations"][0]["id"], "c_0001");
    let next = body(&get(&ctx, true, &params));
    assert_eq!(next["conversations"][0]["id"], "c_0002");
}

#[test]
fn legacy_escaped_title_survives_the_http_page_and_complete_follow_up() {
    let (_dir, ctx, file) = fixture();
    let mut retired = row(9);
    retired["id"] = json!("default");
    let ledger = json!({"workspaceId":WID,"conversations":[row(1),retired]});
    let raw = ledger.to_string().replace("Legacy", "A\\ud800B");
    std::fs::write(&file, raw).unwrap();
    for params in [vec![("archived", "include"), ("limit", "1")], vec![("archived", "include")]] {
        let response = get(&ctx, true, &params);
        assert_eq!(response.status, 200);
        let text = String::from_utf8(response.body).unwrap().to_ascii_lowercase();
        assert!(text.contains("a\\ud800b"), "{text}");
        assert!(!text.contains("\"id\":\"default\""));
    }
}

#[test]
fn parallel_pages_keep_independent_boundaries() {
    let (_dir, ctx, file) = fixture();
    publish(&file, &(0..8).rev().map(row).collect::<Vec<_>>());
    let first = body(&get(&ctx, true, &[("limit", "3")]));
    let cursor = first["nextCursor"].as_str().unwrap();
    std::thread::scope(|scope| {
        let a = scope.spawn(|| body(&get(&ctx, true, &[("limit", "2")])));
        let b = scope.spawn(|| body(&get(&ctx, true, &[("limit", "1"), ("cursor", cursor)])));
        assert_eq!(a.join().unwrap()["conversations"][0]["id"], "c_0007");
        assert_eq!(b.join().unwrap()["conversations"][0]["id"], "c_0004");
    });
}

#[test]
fn typed_page_and_http_use_the_same_verified_order_and_revision() {
    let (_dir, ctx, file) = fixture();
    publish(&file, &[row(1), row(3), row(2)]);
    let typed = page(&ctx, WID, "include", 2, None).unwrap();
    let first = get(&ctx, true, &[("archived", "include"), ("limit", "2")]);
    assert!(!first.headers.contains_key("x-codevalanche-conversation-list-revision"));
    for key in ["conversations", "totalCount", "nextCursor"] {
        assert_eq!(typed[key], body(&first)[key]);
    }
    let next = page(&ctx, WID, "include", 2, typed["nextCursor"].as_str()).unwrap();
    assert_eq!(next["conversations"][0]["id"], "c_0001");
    assert!(next["nextCursor"].is_null());
    let full = get(&ctx, true, &[("archived", "include")]);
    let hash = messages::journal::hash(std::fs::read(&file).unwrap());
    assert_eq!(full.headers["x-codevalanche-conversation-list-revision"],
        list_revision(&ctx, WID, &BTreeSet::new(), &hash).unwrap());
    assert_eq!(body(&full)["conversations"], Value::Array(list(&ctx, WID, "include").unwrap()));
    assert!(page(&ctx, WID, "include", 0, None).is_err());
    assert!(page(&ctx, WID, "include", 1, Some("bad!")).is_err());
}

#[test]
fn oversized_ledger_still_pages_but_does_not_stay_cached() {
    let (_dir, ctx, file) = fixture();
    let mut large = row(1);
    large["futureField"] = json!("x".repeat(4 * 1024 * 1024));
    publish(&file, &[large, row(2)]);
    let params = [("limit", "1")];
    reads();
    for _ in 0..2 {
        let response = get(&ctx, true, &params);
        let page = body(&response);
        assert_eq!(page["totalCount"], 2);
        assert_eq!(page["conversations"][0]["id"], "c_0002");
        assert!(response.body.len() < 2048);
        assert_eq!(reads().0, 1);
    }
}
