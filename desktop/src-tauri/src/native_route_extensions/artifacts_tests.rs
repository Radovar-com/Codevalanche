use super::*;
use crate::proxy::http_ingress::session::SessionSource;
use ::http::{HeaderMap, Uri};
use codevalanche_projects::{registry, ProjectsResult, WorkspaceAuthorization};

#[path = "artifacts_media_tests.rs"]
mod media_tests;

struct Admin;
impl WorkspaceAuthorization for Admin {
    fn authorize(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        Ok(())
    }
}

fn session(tenant: &str) -> AdmittedSession {
    AdmittedSession {
        tenant_id: tenant.into(),
        user_id: "local-user".into(),
        provider: "local".into(),
        source: SessionSource::LocalDev,
        jti: "jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    base: ProjectsContext,
    workspace: String,
    root: PathBuf,
    metadata: PathBuf,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let real = dunce::canonicalize(dir.path()).unwrap();
    let mut ctx = ProjectsContext {
        storage_root: real.join("storage"),
        profile_dir: real.join("profile"),
        home_dir: real.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-04T10:00:00.000Z".into(),
        authorization: Some(Arc::new(Admin)),
    };
    let root = ctx.home_dir.join("site");
    std::fs::create_dir_all(root.join("docs")).unwrap();
    let workspace = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name": "Site", "rootDir": root})).unwrap()["workspace"].clone();
    let manifest = registry::read_manifest(&ctx, workspace["id"].as_str().unwrap()).unwrap();
    let metadata = ctx.metadata_root(&manifest).unwrap();
    let base = ProjectsContext { tenant_id: String::new(), owner_id: String::new(), authorization: None, ..ctx.clone() };
    ctx.authorization = None;
    Fixture { _dir: dir, base, workspace: workspace["id"].as_str().unwrap().to_owned(), root: dunce::canonicalize(root).unwrap(), metadata }
}

fn turn(path: &str, created_at: &str) -> Value {
    json!({"id": format!("turn-{created_at}"), "conversationId": "conv-a", "prompt": "Write it", "summary": "Wrote it", "changedPaths": [path],
        "fileChanges": [{"path": path, "changeType": "created", "previousLineCount": 0, "nextLineCount": 2, "lineDelta": 2}],
        "modelId": "claude", "fallbackUsed": false, "createdAt": created_at})
}

fn serve(handler: &Artifacts, method: Method, uri: &str, body: &[u8], tenant: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let uri: Uri = uri.parse().unwrap();
    let admitted = session(tenant);
    let headers = HeaderMap::new();
    let served = handler.serve(&ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "x", session: &admitted, body }).unwrap();
    (served.status, served.headers, served.body)
}

#[test]
fn capture_page_returns_the_requested_saved_version_at_exact_size_and_scroll() {
    use base64::{engine::general_purpose::STANDARD,Engine};
    let f=fixture();
    let host=ProjectsContext { tenant_id:"local-dev".into(),owner_id:"local-user".into(),
        authorization:Some(Arc::new(Admin)),..f.base.clone() };
    let file=f.root.join("report.html");
    // Both axes must scroll before the green square comes into view. The script runs only in the page.
    std::fs::write(&file,r#"<!doctype html><style>body{margin:0;background:red;width:1600px;height:1800px}
      div{position:absolute;left:540px;top:800px;width:460px;height:400px}</style>
      <div></div><script>document.querySelector("div").style.background = matchMedia("(prefers-color-scheme: dark)").matches ? "lime" : "blue"</script>"#).unwrap();
    let mut args=json!({"title":"Test capture","path":"report.html"});
    let publish=|args:&Value,call:&str|codevalanche_projects::pages::publish(
        &host,&f.workspace,"chat","codex","run-01",call,&f.root,args.as_object().unwrap()).unwrap();
    let first=publish(&args,"call-01");
    let id=first["page_id"].as_str().unwrap();
    args["page_id"]=json!(id);args["base_version"]=json!(1);
    std::fs::write(&file,"<style>body{background:blue}</style>").unwrap();
    publish(&args,"call-02");
    let handler=Artifacts::new(f.base.clone());
    let uri=format!("/api/codevalanche/workspaces/{}/artifacts",f.workspace);
    let post=|v:&Value|serve(&handler,Method::POST,&uri,&serde_json::to_vec(v).unwrap(),"local-dev");
    let mut request=json!({"action":"capturePage","expectedWorkspaceId":f.workspace,"pageId":id,
        "version":1,"width":199,"height":201,"scrollX":540,"scrollY":800,"theme":"dark"});
    for (field,bad) in [("width",json!(0)),("height",json!(2401)),("theme",json!("custom")),("scrollX",json!(-1)),
        ("version",json!(3)),("source",json!("injected")),("expectedWorkspaceId",json!("another"))] {
        let mut wrong=request.clone();wrong[field]=bad;
        assert_ne!(post(&wrong).0,200,"{field}");
    }
    let pixel=|request:&Value| {
        let (status,_,bytes)=post(request);
        assert_eq!(status,200,"{}",String::from_utf8_lossy(&bytes));
        let answer:Value=serde_json::from_slice(&bytes).unwrap();
        assert_eq!(answer["pageId"],id);assert_eq!(answer["version"],request["version"]);
        let bytes=STANDARD.decode(answer["png"].as_str().unwrap()).unwrap();
        let mut png=png::Decoder::new(std::io::Cursor::new(bytes)).read_info().unwrap();
        let mut pixels=vec![0;png.output_buffer_size()];
        let frame=png.next_frame(&mut pixels).unwrap();
        assert_eq!(request["width"],frame.width);assert_eq!(request["height"],frame.height);
        let start=frame.height as usize/2*frame.line_size+frame.width as usize/2*frame.color_type.samples();
        pixels[start..start+3].to_vec()
    };
    assert_eq!(pixel(&request),[0,255,0]);
    request=json!({"action":"capturePage","expectedWorkspaceId":f.workspace,"pageId":id,"version":2,"width":390,"height":844});
    assert_eq!(pixel(&request),[0,0,255]);
}

#[test]
fn a_page_without_a_style_is_pictured_with_the_reading_style_and_the_apps_colours() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let f = fixture();
    let host = ProjectsContext { tenant_id: "local-dev".into(), owner_id: "local-user".into(),
        authorization: Some(Arc::new(Admin)), ..f.base.clone() };
    std::fs::write(f.root.join("notes.html"), "<!doctype html><p>Notes</p>").unwrap();
    let args = json!({"title":"Meeting notes","path":"notes.html"});
    let page = codevalanche_projects::pages::publish(&host, &f.workspace, "chat", "codex", "run-01", "call-01", &f.root, args.as_object().unwrap()).unwrap();
    // The app's colours were sent for another project; this one was never opened.
    let tokens: Value = serde_json::from_str(include_str!("../../../../lib/desktop/codevalanchePageTokens.json")).unwrap();
    let colours: serde_json::Map<String, Value> = tokens.as_object().unwrap().keys().map(|key| (key.clone(), json!("rgb(18, 52, 86)"))).collect();
    assert!(crate::native_composition::page_checker::set_themes("another-project", &json!({"light": colours.clone(), "dark": colours})));
    let uri = format!("/api/codevalanche/workspaces/{}/artifacts", f.workspace);
    let request = json!({"action":"capturePage","expectedWorkspaceId":f.workspace,"pageId":page["page_id"],"version":1,"width":400,"height":400});
    let (status, _, bytes) = serve(&Artifacts::new(f.base.clone()), Method::POST, &uri, &serde_json::to_vec(&request).unwrap(), "local-dev");
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&bytes));
    let answer: Value = serde_json::from_slice(&bytes).unwrap();
    let picture = STANDARD.decode(answer["png"].as_str().unwrap()).unwrap();
    let mut png = png::Decoder::new(std::io::Cursor::new(picture)).read_info().unwrap();
    let mut pixels = vec![0; png.output_buffer_size()];
    png.next_frame(&mut pixels).unwrap();
    assert_eq!(pixels[..3], [18, 52, 86], "the page has the app's background");
}

#[test]
fn board_roundtrip_in_artifacts_is_scoped_and_keeps_each_page_alive() {
    let f = fixture();
    let handler = Artifacts::new(f.base.clone());
    let route = format!("/api/codevalanche/workspaces/{0}/artifacts?expectedWorkspaceId={0}", f.workspace);
    let create = json!({"action":"saveBoard","expectedWorkspaceId":f.workspace,"requestId":"board-0001",
        "board":{"boardId":"","version":0,"title":"Screens","frames":[
            {"pageId":"","version":0,"x":1,"y":0,"width":390,"height":750,"name":"A","locked":false}],"notes":[]},
        "createPage":{"title":"First screen","source":"<p>First</p><script>window.count=1</script>"}});
    let post = |body:&Value| serve(&handler,Method::POST,&route,&serde_json::to_vec(body).unwrap(),"local-dev");
    let (status,_,bytes) = post(&create);
    assert_eq!(status,200,"{}",String::from_utf8_lossy(&bytes));
    let result:Value = serde_json::from_slice(&bytes).unwrap();
    let board = &result["board"];
    let id = board["boardId"].as_str().unwrap();
    let page = board["frames"][0]["pageId"].as_str().unwrap();
    assert_eq!(board["version"],1);
    let reopening = Artifacts::new(f.base.clone());
    let get = |suffix:&str| {
        let (status,_,data) = serve(&reopening,Method::GET,&format!("{route}&{suffix}"),b"","local-dev");
        assert_eq!(status,200);
        serde_json::from_slice::<Value>(&data).unwrap()
    };
    assert_eq!(get(&format!("boardId={id}"))["board"],*board);
    assert_eq!(get("includePages=1")["boards"][0],*board);
    assert_eq!(get("includePages=only")["boards"][0],*board);
    assert_eq!(get(&format!("pageId={page}"))["source"],create["createPage"]["source"]);
    let mut wrong = create.clone();
    wrong["expectedWorkspaceId"] = json!("foreign");
    assert_ne!(post(&wrong).0,200);
    assert_ne!(serve(&handler, Method::GET,&format!("{route}&boardId={id}&pageId={page}"),b"","local-dev").0,200);
}

#[test]
fn edit_page_version_checks_the_envelope_scope_and_latest_version() {
    let f = fixture();
    let host = ProjectsContext {
        tenant_id: "local-dev".into(), owner_id: "local-user".into(),
        authorization: Some(Arc::new(Admin)), ..f.base.clone()
    };
    std::fs::write(f.root.join("report.html"), "<p>First</p>").unwrap();
    let args = json!({"title":"Weekly report","path":"report.html"});
    let published = codevalanche_projects::pages::publish(
        &host, &f.workspace, "chat", "codex", "run-01", "call-01", &f.root, args.as_object().unwrap(),
    ).unwrap();
    let id = published["page_id"].as_str().unwrap();
    let route = format!("/api/codevalanche/workspaces/{}/artifacts", f.workspace);
    let handler = Artifacts::new(f.base.clone());
    let save = |body: &Value, tenant: &str| {
        serve(&handler, Method::POST, &route, &serde_json::to_vec(body).unwrap(), tenant)
    };
    let mut edit = json!({
        "action":"editPageVersion", "expectedWorkspaceId":f.workspace, "pageId":id,
        "version":1, "requestId":"edit-0001", "source":"<p>New</p>"
    });
    for (field, invalid) in [
        ("unexpected", json!(1)), ("expectedWorkspaceId", json!("wrong")),
        ("version", json!(0)), ("version", json!(1.5)), ("requestId", json!("bad")),
        ("source", Value::Null), ("source", json!(" ")),
    ] {
        let mut malformed = edit.clone();
        malformed[field] = invalid;
        assert_eq!(save(&malformed, "local-dev").0, 400, "{field}");
    }
    assert_ne!(save(&edit, "acct-0000000000000000").0, 200);
    let large_other_action = format!(
        r#"{{"action":"deletePage","expectedWorkspaceId":"{}","pageId":"{}"}}{}"#,
        f.workspace, id, " ".repeat(BODY_LIMIT),
    );
    assert_eq!(serve(&handler, Method::POST, &route, large_other_action.as_bytes(), "local-dev").0, 400);

    // A real page can exceed the old 64 KiB action budget. Only the edit
    // envelope is allowed through, and the checker receives the full HTML.
    let source = format!("<!doctype html><title>Weekly report</title><p>Tampere</p><!--{}-->", "x".repeat(BODY_LIMIT));
    edit["source"] = json!(source);
    assert!(handler.max_body(&Method::POST, "workspace.edit") >= serde_json::to_vec(&edit).unwrap().len());
    let (status, _, body) = save(&edit, "local-dev");
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"ok":true,"workspaceId":f.workspace,"pageId":id,"version":2}));
    assert_eq!(save(&edit, "local-dev").2, body);
    edit["requestId"] = json!("edit-0002");
    let (status, _, body) = save(&edit, "local-dev");
    assert_eq!(status, 409);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["code"], "page_version_conflict");
    let page = codevalanche_projects::pages::detail(&host, &f.workspace, id, None).unwrap();
    assert_eq!(page["source"], source);
    assert_eq!(page["page"]["versions"][1]["checks"]["bytes"], source.len());

    // A competing edit of the same version is a draft conflict, not a newer page.
    let mut draft = json!({
        "action":"savePageDraft", "expectedWorkspaceId":f.workspace, "pageId":id,
        "version":2, "requestId":"edit-0003", "source":"<p>First draft</p>"
    });
    assert_eq!(save(&draft, "local-dev").0, 200);
    draft["requestId"] = json!("edit-0004");
    draft["source"] = json!("<p>Second draft</p>");
    let (status, _, body) = save(&draft, "local-dev");
    assert_eq!(status, 409);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["code"], "page_draft_conflict");
    let stored = codevalanche_projects::pages::read_draft(&host, &f.workspace, id).unwrap().unwrap();
    assert_eq!(stored["source"], "<p>First draft</p>");
}

#[test]
fn published_pages_are_listed_after_restart_and_read_only_as_project_json() {
    let f = fixture();
    let host = ProjectsContext { tenant_id: "local-dev".into(), owner_id: "local-user".into(), authorization: Some(Arc::new(Admin)), ..f.base.clone() };
    let html = "<!doctype html><h1>Weekly report</h1><button>Details</button>";
    std::fs::write(f.root.join("report.html"), html).unwrap();
    let args = json!({"title":"Weekly report","path":"report.html"});
    let receipt = codevalanche_projects::pages::publish(&host, &f.workspace, "chat", "codex", "run-01", "call-01", &f.root, args.as_object().unwrap()).unwrap();
    let id = receipt["page_id"].as_str().unwrap();
    let route = format!("/api/codevalanche/workspaces/{0}/artifacts?expectedWorkspaceId={0}", f.workspace);
    let handler = Artifacts::new(f.base.clone());
    let (status, _, bytes) = serve(&handler, Method::GET, &format!("{route}&includePages=1"), b"", "local-dev");
    assert_eq!(status, 200);
    let listed: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(listed["documents"], json!([]));
    assert_eq!(listed["pages"][0]["pageId"], id);
    assert_eq!(listed["pages"][0]["createdByRunId"],"run-01");
    assert_eq!(listed["pagesAtLimit"],false);
    // The Pages screen reads the same pages and boards, without the project's files.
    let (status, _, bytes) = serve(&handler, Method::GET, &format!("{route}&includePages=only"), b"", "local-dev");
    assert_eq!(status, 200);
    let only: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!((&only["pages"], &only["boards"], &only["documents"]), (&listed["pages"], &listed["boards"], &json!([])));
    let args2=json!({"title":"Weekly report","path":"report.html","page_id":id,"base_version":1,"summary":"New figures"});
    std::fs::write(f.root.join("report.html"),"<h1>New figures</h1>").unwrap();
    let v2=codevalanche_projects::pages::publish_checked(&host,&f.workspace,"chat","codex","run-02","call-02",&f.root,args2.as_object().unwrap(),
        |s| Ok(json!({"bytes":s.len(),"emptyBody":false,"ok":true}))).unwrap();
    assert_eq!(v2["version"],2);
    // The installed route starts with roots only. Each request supplies its session and clock.
    let environment = HashMap::from([
        ("CODEVALANCHE_WORKSPACE_ROOT", f.base.storage_root.to_str().unwrap()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", f.base.profile_dir.to_str().unwrap()),
        (if cfg!(windows) { "USERPROFILE" } else { "HOME" }, f.base.home_dir.to_str().unwrap()),
    ]);
    let reopened = Artifacts::new(super::super::agents::base_context(&environment).unwrap());
    let uri = format!("{route}&pageId={id}");
    let (status, headers, body) = serve(&reopened, Method::GET, &uri, b"", "local-dev");
    assert_eq!(status, 200);
    assert!(headers.contains(&("content-type".into(), "application/json".into())));
    let current:Value=serde_json::from_slice(&body).unwrap();
    assert_eq!(current["source"],"<h1>New figures</h1>");
    assert_eq!(current["version"],2);
    assert_eq!(current["page"]["versions"][1]["summary"],"New figures");
    let (old_status,_,old_body)=serve(&reopened,Method::GET,&format!("{uri}&version=1"),b"","local-dev");
    assert_eq!(old_status,200);
    assert_eq!(serde_json::from_slice::<Value>(&old_body).unwrap()["source"],html);
    for bad in ["0","-1","2.5","01","4294967296"]{
        assert_eq!(serve(&reopened,Method::GET,&format!("{uri}&version={bad}"),b"","local-dev").0,400);
    }
    assert_ne!(serve(&reopened, Method::GET, &uri, b"", "acct-0000000000000000").0, 200);
    assert_eq!(serve(&reopened, Method::GET, &format!("{uri}&view=html"), b"", "local-dev").0, 400);
    let path=format!("{route}&path=report.html&pageSource=1");
    let (status,headers,body)=serve(&reopened,Method::GET,&path,b"","local-dev");
    assert_eq!(status,200);assert!(headers.contains(&("content-type".into(),"application/json".into())));
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["source"],"<h1>New figures</h1>");
    assert_eq!(serve(&reopened,Method::GET,&format!("{path}&view=html"),b"","local-dev").0,400);
    let post=format!("/api/codevalanche/workspaces/{}/artifacts",f.workspace);
    let ask=|action:&str,expected:&str| serde_json::to_vec(&json!({"action":action,"expectedWorkspaceId":expected,"pageId":id})).unwrap();
    // Comment threads: the person's click reaches the store through this route; the list shows the count.
    let thread=|request:Value| serde_json::to_vec(&json!({"action":"pageThread","expectedWorkspaceId":f.workspace,"pageId":id,"request":request})).unwrap();
    let create=json!({"action":"create","threadId":"t1","commentId":"t1-1","tag":"h1","text":"Mai scurt",
        "anchor":{"version":2,"anchorId":null,"selector":"body > h1:nth-of-type(1)","quote":null,"prefix":null,"suffix":null,"elementText":"New figures","htmlExcerpt":"<h1>New figures</h1>"}});
    let (status,_,body)=serve(&reopened,Method::POST,&post,&thread(create.clone()),"local-dev");
    assert_eq!(status,200,"{}",String::from_utf8_lossy(&body));
    assert_ne!(serve(&reopened,Method::POST,&post,&thread(create),"acct-0000000000000000").0,200);
    let mut extra:Value=serde_json::from_slice(&thread(json!({"action":"resolve","threadId":"t1"}))).unwrap();
    extra["more"]=json!(1);
    assert_eq!(serve(&reopened,Method::POST,&post,&serde_json::to_vec(&extra).unwrap(),"local-dev").0,400);
    let (status,_,body)=serve(&reopened,Method::GET,&format!("{uri}&threads=1"),b"","local-dev");
    assert_eq!(status,200);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["threads"][0]["comments"][0]["text"],"Mai scurt");
    assert_eq!(serve(&reopened,Method::GET,&format!("{uri}&threads=1&version=1"),b"","local-dev").0,400);
    let (_,_,listed)=serve(&reopened,Method::GET,&format!("{route}&includePages=1"),b"","local-dev");
    assert_eq!(serde_json::from_slice::<Value>(&listed).unwrap()["pages"][0]["openThreads"],1);
    // "Restore this version": a new version by the person, the old content, a click replayed once.
    let restore=|version:Value,request:&str| serde_json::to_vec(&json!({"action":"restorePageVersion","expectedWorkspaceId":f.workspace,"pageId":id,"version":version,"requestId":request})).unwrap();
    let (status,_,body)=serve(&reopened,Method::POST,&post,&restore(json!(1),"restore-0001"),"local-dev");
    assert_eq!(status,200,"{}",String::from_utf8_lossy(&body));
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["version"],3);
    assert_eq!(serde_json::from_slice::<Value>(&serve(&reopened,Method::POST,&post,&restore(json!(1),"restore-0001"),"local-dev").2).unwrap()["version"],3);
    let (_,_,now)=serve(&reopened,Method::GET,&uri,b"","local-dev");
    let now:Value=serde_json::from_slice(&now).unwrap();
    assert_eq!((now["version"].as_u64(),now["source"].as_str()),(Some(3),Some(html)));
    assert_eq!(now["page"]["versions"][2]["by"],json!({"kind":"person","restoredFrom":1}));
    assert_eq!(serve(&reopened,Method::POST,&post,&restore(json!(0),"restore-0002"),"local-dev").0,400);
    assert_ne!(serve(&reopened,Method::POST,&post,&restore(json!(1),"restore-0003"),"acct-0000000000000000").0,200);
    // "Keep as page" takes exactly the file and the click's id; the page check runs only then.
    let keep=json!({"action":"keepAsPage","expectedWorkspaceId":f.workspace,"path":"report.html","requestId":"keep-0001","pageId":id});
    assert_eq!(serve(&reopened,Method::POST,&post,&serde_json::to_vec(&keep).unwrap(),"local-dev").0,400);
    let keep=json!({"action":"keepAsPage","expectedWorkspaceId":"other","path":"report.html","requestId":"keep-0001"});
    assert_eq!(serve(&reopened,Method::POST,&post,&serde_json::to_vec(&keep).unwrap(),"local-dev").0,400);
    assert_eq!(serve(&reopened,Method::POST,&post,&ask("deletePage","other"),"local-dev").0,400);
    assert_ne!(serve(&reopened,Method::POST,&post,&ask("deletePage",&f.workspace),"acct-0000000000000000").0,200);
    assert_eq!(serve(&reopened,Method::POST,&post,&ask("deletePage",&f.workspace),"local-dev").0,200);
    assert_eq!(serve(&reopened,Method::GET,&uri,b"","local-dev").0,404);
}

#[test]
fn paths_and_kinds_follow_node_s_model() {
    assert_eq!(safe_artifact_path("./docs\\a.md").as_deref(), Some("docs/a.md"));
    for refused in ["", "/etc/a.md", "a/../b.md", "a//b.md", "c:/a.md", "a%2e.md", ".env", ".creator/activity.json", "a\u{1}.md"] {
        assert_eq!(safe_artifact_path(refused), None, "{refused}");
    }
    // The same cases are run on the screen's own reading of a file name.
    let cases: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/both-sides/projects.json")).unwrap();
    for case in cases["artifactKinds"].as_array().unwrap() {
        let kind = artifact_kind(case[0].as_str().unwrap()).map(Kind::name);
        assert_eq!(json!([case[0], kind]), *case);
    }

    let record = |path: &str, conversation: &str, agent: &str, at: &str| Record { path: path.into(), conversation_id: conversation.into(), agent: agent.into(), created_at: at.into() };
    let projected = project(
        &[
            record("b.md", "other", "codex", "2026-01-02"),
            record("a.md", "mine", "claude", "2026-01-01"),
            record("a.md", "mine", "", "2026-01-03"),
            record("x.rs", "mine", "claude", "2026-01-04"),
            record("c.md", "other", "codex", "2026-01-05"),
        ],
        "mine",
    );
    let order: Vec<(&str, &str)> = projected.iter().map(|r| (r.path.as_str(), r.agent.as_str())).collect();
    assert_eq!(order, vec![("a.md", "claude"), ("c.md", "codex"), ("b.md", "codex")]);
}

#[test]
fn html_is_sandboxed_to_static_markup() {
    let html = sandbox_html(
        r#"<html><head><script>x()</script><link rel="stylesheet" href="a.css"></head><body onload="x()"><a href="https://x">go</a><img src="data:image/png;base64,AAAA"><img src="https://x/a.png"><svg><a xlink:href="javascript:x()">s</a></svg><iframe src="x"></iframe><p style="color:red">ok</p></body></html>"#,
    );
    assert!(html.contains(r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none';"#), "{html}");
    assert!(!html.contains("form-action 'none'; sandbox"), "{html}");
    for gone in ["<script", "<link", "onload", "https://x", "javascript:", "<iframe"] {
        assert!(!html.contains(gone), "{gone} in {html}");
    }
    assert!(html.contains(r#"src="data:image/png;base64,AAAA""#), "{html}");
    assert!(html.contains(r#"<p style="color:red">ok</p>"#), "{html}");
}

#[test]
fn the_panel_lists_reads_and_serves_what_agents_recorded() {
    let f = fixture();
    std::fs::write(f.root.join("docs/report.md"), "intro\n# Quarterly report\nbody\n").unwrap();
    std::fs::write(f.root.join("page.html"), "<html><head></head><body><script>x()</script><p>hi</p></body></html>").unwrap();
    std::fs::write(f.metadata.join(".creator/assistant-history.json"), serde_json::to_vec(&json!({"workspaceId": f.workspace, "turns": [
        turn("docs/report.md", "2026-11-04T09:00:00.000Z"), turn("page.html", "2026-11-04T09:30:00.000Z"),
        turn("gone.md", "2026-11-04T08:00:00.000Z"), turn(".env", "2026-11-04T08:30:00.000Z"),
    ]})).unwrap()).unwrap();
    let handler = Artifacts::new(f.base.clone());
    let base = format!("/api/codevalanche/workspaces/{}/artifacts?expectedWorkspaceId={}", f.workspace, f.workspace);

    let (status, _, body) = serve(&handler, Method::GET, &format!("{base}&conversationId=conv-a"), b"", "local-dev");
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    let listed: Value = serde_json::from_slice(&body).unwrap();
    let paths: Vec<&str> = listed["documents"].as_array().unwrap().iter().map(|d| d["path"].as_str().unwrap()).collect();
    assert_eq!(paths, vec!["page.html", "docs/report.md", "gone.md"]);
    assert_eq!(listed["documents"][2]["missing"], true);
    assert_eq!(listed["documents"][1]["agent"], "claude");
    assert_eq!(listed["canOpenExternally"], cfg!(any(windows, target_os = "macos", target_os = "linux")));

    let (status, _, body) = serve(&handler, Method::GET, &format!("{base}&path=docs%2Freport.md"), b"", "local-dev");
    assert_eq!(status, 200);
    let read: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(read["document"]["title"], "Quarterly report");
    assert_eq!(read["document"]["kind"], "markdown");
    assert!(read["document"]["content"].as_str().unwrap().contains("body"));

    let (status, headers, body) = serve(&handler, Method::GET, &format!("{base}&path=page.html&view=html"), b"", "local-dev");
    assert_eq!(status, 200);
    assert!(headers.contains(&("content-security-policy".into(), ARTIFACT_HTML_CSP.into())));
    let page = String::from_utf8(body).unwrap();
    assert!(!page.contains("<script") && page.contains("<p>hi</p>"), "{page}");

    let (status, _, _) = serve(&handler, Method::GET, &format!("{base}&path=gone.md&view=html"), b"", "local-dev");
    assert_eq!(status, 404);
    for refused in [format!("{base}&path=.env"), format!("{base}&path=..%2Fa.md"), format!("/api/codevalanche/workspaces/{}/artifacts?expectedWorkspaceId=other", f.workspace)] {
        let (status, _, body) = serve(&handler, Method::GET, &refused, b"", "local-dev");
        assert_eq!((status, body.as_slice()), (400, br#"{"ok":false,"code":"artifact_path_refused"}"#.as_slice()), "{refused}");
    }
    // Another tenant does not see the workspace at all.
    let (status, _, _) = serve(&handler, Method::GET, &base, b"", "acct-0000000000000000");
    assert!((403..=409).contains(&status), "{status}");
}

#[test]
fn open_takes_only_the_strict_menu_command() {
    let f = fixture();
    let handler = Artifacts::new(f.base.clone());
    let uri = format!("/api/codevalanche/workspaces/{}/artifacts", f.workspace);
    let extra = serde_json::to_vec(&json!({"action": "open", "path": "a.md", "expectedWorkspaceId": f.workspace, "x": 1})).unwrap();
    let (status, _, body) = serve(&handler, Method::POST, &uri, &extra, "local-dev");
    assert_eq!((status, body.as_slice()), (400, br#"{"ok":false,"code":"artifact_path_refused"}"#.as_slice()));
    if can_open() {
        let missing = serde_json::to_vec(&json!({"action": "open", "path": "a.md", "expectedWorkspaceId": f.workspace})).unwrap();
        let (status, _, body) = serve(&handler, Method::POST, &uri, &missing, "local-dev");
        assert_eq!((status, body.as_slice()), (404, br#"{"ok":false,"code":"artifact_missing"}"#.as_slice()));
    }
}

#[test]
fn recorded_html_and_unattributed_files_select_the_right_copy_without_confusing_project_twins() {
    let f=fixture();
    let host=ProjectsContext {tenant_id:"local-dev".into(),owner_id:"local-user".into(),authorization:Some(Arc::new(Admin)),..f.base.clone()};
    let manifest=registry::read_manifest_raw(&host,&f.workspace).unwrap();
    let copy=codevalanche_projects::git::owned_worktree_path(&host,&manifest,"conv-a");
    std::fs::create_dir_all(&copy).unwrap();
    std::fs::write(copy.join(".git"),"gitdir: fixture").unwrap();
    std::fs::write(copy.join("report.html"),"<h1>Agent copy</h1>").unwrap();
    std::fs::write(f.root.join("report.html"),"<h1>Personal file that already existed</h1>").unwrap();
    std::fs::write(f.metadata.join(".creator/assistant-history.json"),serde_json::to_vec(&json!({"workspaceId":f.workspace,
        "turns":[turn("report.html","2026-11-04T09:00:00.000Z")]})).unwrap()).unwrap();
    let route=format!("/api/codevalanche/workspaces/{0}/artifacts?expectedWorkspaceId={0}",f.workspace);
    let handler=Artifacts::new(f.base.clone());
    let read=|suffix:&str|{
        let(status,_,body)=serve(&handler,Method::GET,&format!("{route}{suffix}"),b"","local-dev");
        (status,serde_json::from_slice::<Value>(&body).unwrap())
    };
    let (status,list)=read("");
    assert_eq!(status,200);
    assert_eq!(list["documents"].as_array().unwrap().len(),1);
    assert_eq!(list["documents"][0]["fromAgentCopy"],true);
    assert_eq!(list["documents"][0]["size"],"<h1>Agent copy</h1>".len());
    let path="&path=report.html&pageSource=1";
    codevalanche_projects::pages::record_file_scopes(&host,&f.workspace,"conv-a","native-run",&copy,
        &json!({"status":"complete","updatedAtMs":123,"changes":[{"kind":"created","path":"report.html"}]})).unwrap();
    let selected=format!("{path}&artifactConversationId=conv-a&artifactFromCopy=1");
    assert_eq!(read(&selected).1["source"],"<h1>Agent copy</h1>");
    assert_eq!(read(&format!("{path}&agentConversationId=conv-a")).1["source"],"<h1>Agent copy</h1>");
    assert_eq!(read(path).1["source"],"<h1>Personal file that already existed</h1>");
    assert_eq!(read(&format!("{path}&artifactConversationId=other")).0,404);
    let keep=|request:Value|{
        let(status,_,body)=serve(&handler,Method::POST,&format!("/api/codevalanche/workspaces/{}/artifacts",f.workspace),&serde_json::to_vec(&request).unwrap(),"local-dev");
        (status,serde_json::from_slice::<Value>(&body).unwrap())
    };
    let mut request=json!({"action":"keepAsPage","expectedWorkspaceId":f.workspace,"path":"report.html","requestId":"keep-copy-1","agentConversationId":"conv-a"});
    let (status,kept)=keep(request.clone());
    assert_eq!(status,200,"{kept}");
    assert_eq!(codevalanche_projects::pages::detail(&host,&f.workspace,kept["pageId"].as_str().unwrap(),None).unwrap()["source"],"<h1>Agent copy</h1>");
    request["agentConversationId"]=json!(1);
    assert_eq!(keep(request).0,400);
    std::fs::rename(&copy,copy.with_extension("archived")).unwrap();
    assert_eq!(read(&selected).0,404);
    assert_eq!(read("").1["documents"][0]["missing"],true);
    assert_eq!(read(&format!("{path}&artifactConversationId=conv-a")).0,404);
    assert_eq!(read(path).1["source"],"<h1>Personal file that already existed</h1>");
}

#[test]
fn a_palette_update_requires_the_exact_authorized_project_and_all_theme_variables() {
    let f=fixture(); let handler=Artifacts::new(f.base.clone());
    let uri=format!("/api/codevalanche/workspaces/{}/artifacts",f.workspace);
    let keys=["bg","surface","surface-2","muted-bg","text","text-2","text-muted","border","border-strong","accent",
        "on-accent","good","warn","bad","info","code-bg","code-text","radius","radius-lg","font","font-mono"];
    let palette:serde_json::Map<_,_>=keys.into_iter().map(|k|(format!("--page-{k}"),json!(if k.starts_with("radius"){"8px"}else if k.starts_with("font"){"Arial"}else{"#010203"}))).collect();
    let mut request=json!({"action":"setPageCheckThemes","expectedWorkspaceId":f.workspace,"themes":{"light":palette,"dark":palette}});
    let post=|body:&Value,tenant:&str|serve(&handler,Method::POST,&uri,&serde_json::to_vec(body).unwrap(),tenant).0;
    assert_ne!(post(&request,"acct-0000000000000000"),200);
    assert_eq!(post(&request,"local-dev"),200);
    request["expectedWorkspaceId"]=json!("another-project");
    assert_eq!(post(&request,"local-dev"),400);
    request["expectedWorkspaceId"]=json!(f.workspace);
    request["themes"]["dark"]["--page-text"]=json!("red;}body{display:none}");
    assert_eq!(post(&request,"local-dev"),400);
    // The refusal is a code the Studio words in the person's language, never an English sentence.
    let refusal=super::page_export::theme_style(&request["themes"]).unwrap_err();
    assert_eq!((refusal.code.as_str(), refusal.message.as_str()), ("page_theme_invalid", "page_theme_invalid"));
}

/// Agent runs leave no history document: what their turns left on disk is the record.
#[test]
fn files_left_by_a_turn_are_listed_and_a_deleted_one_is_not() {
    let f = fixture();
    let host = ProjectsContext { tenant_id: "local-dev".into(), owner_id: "local-user".into(), authorization: Some(Arc::new(Admin)), ..f.base.clone() };
    let conversations = codevalanche_conversations::Context::new(host.clone());
    let chat = codevalanche_conversations::conversations::create(&conversations, &f.workspace, &json!({"title":"Writer"})).unwrap()["id"].as_str().unwrap().to_owned();
    let answer = json!([{"id":"answer-1","conversationId":chat,"role":"assistant","title":"Writer","body":"Done","runId":"run-1","createdAt":"2026-12-23T09:00:00.000Z"}]).to_string();
    codevalanche_conversations::messages::append_raw(&conversations, &f.workspace, &chat, &answer, codevalanche_conversations::messages::AppendAuthority::Runtime).unwrap();
    let left = |at: u64, changes: Value| codevalanche_projects::pages::record_file_scopes(&host, &f.workspace, &chat, "run-1", &f.root, &json!({"status":"complete","updatedAtMs":at,"changes":changes})).unwrap();
    let listed = || {
        let manifest = codevalanche_projects::registry::read_manifest_raw(&host, &f.workspace).unwrap();
        super::list(&host, &manifest, &f.workspace, &chat).unwrap().into_iter().filter(|d| d["conversationId"] == chat.as_str()).collect::<Vec<_>>()
    };
    std::fs::write(f.root.join("left.html"), "<p>Left</p>").unwrap();
    left(1_798_000_000_000, json!([{"kind":"created","path":"left.html"},{"kind":"created","path":"code.rs"}]));
    let rows = listed();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!((&rows[0]["path"], &rows[0]["agent"], &rows[0]["missing"]), (&json!("left.html"), &json!("Writer"), &json!(false)));
    std::fs::remove_file(f.root.join("left.html")).unwrap();
    left(1_798_000_000_001, json!([{"kind":"deleted","path":"left.html"}]));
    assert_eq!(listed(), Vec::<Value>::new());
}
