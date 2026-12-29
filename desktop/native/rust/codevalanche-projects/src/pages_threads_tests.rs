//! Comment threads survive a repeated request, follow the person's and the agent's actions, and stay per page.
use super::super::publish;
use super::*;
use crate::registry;
use std::collections::BTreeMap;

struct Fixture {
    _temp: tempfile::TempDir,
    ctx: ProjectsContext,
    workspace: String,
    page: String,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ProjectsContext {
            storage_root: temp.path().join("registry"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-11-27T01:00:00.000Z".into(),
            authorization: None,
        };
        std::fs::create_dir_all(&ctx.home_dir).unwrap();
        let workspace: String = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Reports","fidelityMode":"close"}))
            .unwrap()["workspace"]["id"].as_str().unwrap().into();
        let run_root = temp.path().join("agent-copy");
        std::fs::create_dir_all(&run_root).unwrap();
        std::fs::write(run_root.join("report.html"), "<p>Venituri totale</p>").unwrap();
        let receipt = publish(&ctx, &workspace, "chat", "codex", "run-1", "call-1", &run_root,
            json!({"title":"Weekly figures","path":"report.html"}).as_object().unwrap()).unwrap();
        let page = receipt["page_id"].as_str().unwrap().to_owned();
        Self { _temp: temp, ctx, workspace, page }
    }
    fn act(&self, request: Value) -> ProjectsResult<Value> {
        person_action(&self.ctx, &self.workspace, &self.page, request.as_object().unwrap())
    }
    fn threads(&self) -> Vec<Value> {
        threads(&self.ctx, &self.workspace, &self.page).unwrap()["threads"].as_array().unwrap().clone()
    }
}

fn create(thread: &str, text: &str) -> Value {
    json!({"action":"create","threadId":thread,"commentId":format!("{thread}-1"),"tag":"p","text":text,
        "anchor":{"version":1,"anchorId":null,"selector":"body > p:nth-of-type(1)","quote":null,"prefix":null,"suffix":null,
            "elementText":"Venituri totale","htmlExcerpt":"<p>Venituri totale</p>"}})
}

#[test]
fn a_repeated_create_changes_nothing_and_another_thread_under_the_same_id_is_refused() {
    let f = Fixture::new();
    f.act(create("t1", "Fă-l mai scurt")).unwrap();
    f.act(create("t1", "Fă-l mai scurt")).unwrap();
    assert_eq!(f.threads().len(), 1);
    assert_eq!(f.act(create("t1", "Alt text")).unwrap_err().status, 400);
    let mut bad = create("t2", "Text");
    bad["anchor"]["version"] = json!(9);
    assert_eq!(f.act(bad).unwrap_err().status, 400);
    assert_eq!(f.act(create("t3", " ")).unwrap_err().status, 400);
    assert_eq!(f.threads().len(), 1);
}

#[test]
fn send_reply_resolve_and_reopen_follow_the_person_and_the_agent() {
    let f = Fixture::new();
    f.act(create("t1", "Fă-l mai scurt")).unwrap();
    f.act(json!({"action":"markSent","threadIds":["t1"],"conversationId":"chat","turnId":"turn-1"})).unwrap();
    f.act(json!({"action":"markSent","threadIds":["t1"],"conversationId":"chat","turnId":"turn-2"})).unwrap();
    assert_eq!(f.threads()[0]["sent"]["turnId"], "turn-1");
    let reply = json!({"threadId":"t1","text":"Am scurtat paragraful.","resolve":true});
    agent_reply(&f.ctx, &f.workspace, "Codex", &f.page, reply.as_object().unwrap()).unwrap();
    agent_reply(&f.ctx, &f.workspace, "Codex", &f.page, reply.as_object().unwrap()).unwrap();
    let thread = &f.threads()[0];
    assert_eq!(thread["comments"].as_array().unwrap().len(), 2);
    assert_eq!(thread["comments"][1]["agentLabel"], "Codex");
    assert_eq!((thread["status"].as_str(), thread["resolvedBy"].as_str()), (Some("resolved"), Some("agent")));
    // A new word from the person reopens the thread and makes it something to send again.
    f.act(json!({"action":"reply","threadId":"t1","commentId":"t1-2","text":"Și titlul"})).unwrap();
    f.act(json!({"action":"reply","threadId":"t1","commentId":"t1-2","text":"Și titlul"})).unwrap();
    let thread = &f.threads()[0];
    assert_eq!(thread["comments"].as_array().unwrap().len(), 3);
    assert_eq!((thread["status"].as_str(), thread["sent"].is_null()), (Some("open"), true));
    f.act(json!({"action":"resolve","threadId":"t1"})).unwrap();
    assert_eq!(f.threads()[0]["resolvedBy"], "person");
    f.act(json!({"action":"reopen","threadId":"t1"})).unwrap();
    assert!(f.threads()[0]["resolvedBy"].is_null());
    assert_eq!(f.act(json!({"action":"publish"})).unwrap_err().status, 400);
    assert_eq!(f.act(json!({"action":"resolve","threadId":"nope"})).unwrap_err().status, 404);
}

#[test]
fn a_deleted_thread_is_gone_the_page_card_counts_open_threads_and_a_damaged_row_is_skipped() {
    let f = Fixture::new();
    f.act(create("t1", "Unu")).unwrap();
    f.act(create("t2", "Doi")).unwrap();
    f.act(json!({"action":"resolve","threadId":"t2"})).unwrap();
    let root = open_store(&f.ctx, &f.workspace).unwrap().unwrap();
    let page = Uuid::parse_str(&f.page).unwrap();
    assert_eq!(open_count(&root, page), 1);
    let listed = super::super::list(&f.ctx, &f.workspace).unwrap();
    assert_eq!(listed[0]["openThreads"], 1);
    f.act(json!({"action":"delete","threadId":"t1"})).unwrap();
    f.act(json!({"action":"delete","threadId":"t1"})).unwrap();
    assert_eq!(f.threads().len(), 1);
    let path = root.join(format!("{page}/threads.json"));
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["threads"].as_array_mut().unwrap().push(json!({"id":"broken"}));
    std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    assert_eq!(f.threads().len(), 1);
}

#[test]
fn deleting_a_page_also_removes_its_comment_threads() {
    let f = Fixture::new();
    f.act(create("t1", "Unu")).unwrap();
    let root = open_store(&f.ctx, &f.workspace).unwrap().unwrap();
    assert!(root.join(format!("{}/threads.json", f.page)).exists());
    super::super::delete_page(&f.ctx, &f.workspace, &f.page).unwrap();
    assert!(!root.join(&f.page).exists());
    assert_eq!(threads(&f.ctx, &f.workspace, &f.page).unwrap_err().status, 404);
}

#[test]
fn page_issue_distinguishes_comment_failures_without_mutating_the_page() {
    let f = Fixture::new();
    let mut stale = create("t1", "Check");
    stale["anchor"]["version"] = json!(2);
    for (request, issue, legacy) in [
        (create("t1", &"x".repeat(4001)), "comment_text", "Write a comment of at most 4000 characters."),
        (stale, "comment_anchor", "The comment's place on the page is not valid."),
        (create("", "Check"), "comment_request", "The comment request is not valid."),
    ] {
        let response = crate::http::error_response(f.act(request).unwrap_err());
        assert_eq!(response.status, 400);
        assert_eq!(response.body, json!({"ok":false,"code":"invalid_publication","error":legacy,"pageIssue":issue}));
    }
    assert!(f.threads().is_empty());
}

#[test]
fn one_comment_keeps_all_selected_elements_on_the_same_version() {
    let f = Fixture::new();
    let mut request = create("t1", "Blue");
    let mut chart = request["anchor"].clone();
    chart["selector"] = json!("body > svg");
    chart["elementText"] = json!("Chart");
    chart["htmlExcerpt"] = json!("<svg></svg>");
    request["additionalAnchors"] = json!([{"tag":"svg","anchor":chart}]);
    f.act(request.clone()).unwrap();
    f.act(request.clone()).unwrap();
    let threads = f.threads();
    assert_eq!(threads.len(), 1);
    assert_eq!(threads[0]["comments"].as_array().unwrap().len(), 1);
    assert_eq!(threads[0]["additionalAnchors"], request["additionalAnchors"]);
    assert_eq!(f.act(create("t1", "Blue")).unwrap_err().status, 400);

    request["threadId"] = json!("t2");
    let extra = request["additionalAnchors"][0].clone();
    request["additionalAnchors"] = json!(vec![extra.clone(); 8]);
    assert_eq!(f.act(request.clone()).unwrap_err().status, 400);
    request["additionalAnchors"] = json!([extra]);
    request["additionalAnchors"][0]["anchor"]["version"] = json!(2);
    assert_eq!(f.act(request.clone()).unwrap_err().status, 400);
    request["additionalAnchors"][0]["anchor"] = request["anchor"].clone();
    assert_eq!(f.act(request).unwrap_err().status, 400);
    assert_eq!(f.threads().len(), 1);
}
