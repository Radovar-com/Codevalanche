use super::*;
use crate::proxy::http_ingress::session::SessionSource;
use ::http::{HeaderMap, Method, Uri};
use codevalanche_projects::{git, registry, WorkspaceAuthorization};

struct Admin;
impl WorkspaceAuthorization for Admin {
    fn authorize(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        Ok(())
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    host: ProjectsContext,
    route: ArtifactVersions,
    workspace: String,
    root: PathBuf,
    manifest: Value,
}

/// A project where `conv-a` and `conv-b` each recorded `shot.png` and `raport.html`.
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let real = dunce::canonicalize(dir.path()).unwrap();
    let host = ProjectsContext {
        storage_root: real.join("storage"),
        profile_dir: real.join("profile"),
        home_dir: real.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-12-23T10:00:00.000Z".into(),
        authorization: Some(Arc::new(Admin)),
    };
    let root = host.home_dir.join("site");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&host.profile_dir).unwrap();
    let workspace = registry::handle(&host, "POST", None, &BTreeMap::new(), &json!({"name": "Site", "rootDir": root})).unwrap()["workspace"]["id"].as_str().unwrap().to_owned();
    let manifest = registry::read_manifest(&host, &workspace).unwrap();
    let turn = |chat: &str, path: &str| json!({"id": format!("{chat}-{path}"), "conversationId": chat, "prompt": "Draw it", "summary": "Drew it",
        "changedPaths": [path], "fileChanges": [{"path": path, "changeType": "created", "previousLineCount": 0, "nextLineCount": 1, "lineDelta": 1}],
        "modelId": "m", "fallbackUsed": false, "createdAt": "2026-12-23T09:00:00.000Z"});
    let turns: Vec<Value> = ["conv-a", "conv-b"].iter().flat_map(|chat| [turn(chat, "shot.png"), turn(chat, "raport.html")]).collect();
    std::fs::write(host.metadata_root(&manifest).unwrap().join(".creator/assistant-history.json"),
        serde_json::to_vec(&json!({"workspaceId": workspace, "turns": turns})).unwrap()).unwrap();
    let base = ProjectsContext { tenant_id: String::new(), owner_id: String::new(), authorization: None, ..host.clone() };
    Fixture { _dir: dir, host, route: ArtifactVersions { base }, workspace, root: dunce::canonicalize(root).unwrap(), manifest }
}

impl Fixture {
    fn copy_of(&self, chat: &str) -> PathBuf {
        let copy = git::owned_worktree_path(&self.host, &self.manifest, chat);
        std::fs::create_dir_all(&copy).unwrap();
        std::fs::write(copy.join(".git"), "gitdir: fixture").unwrap();
        copy
    }
    /// One turn of `chat` that writes `files`, closed and recorded as the app does.
    fn turn(&self, folder: &Path, chat: &str, run: &str, at: i64, files: &[(&str, &[u8])]) {
        let turns = TurnStore::open(folder, &self.host.profile_dir).unwrap();
        turns.begin(run, at).unwrap();
        for (path, bytes) in files {
            std::fs::write(folder.join(path), bytes).unwrap();
        }
        let closed = serde_json::to_value(turns.finish(run, at + 1).unwrap()).unwrap();
        pages::record_file_scopes(&self.host, &self.workspace, chat, run, folder, &closed).unwrap();
    }
    fn serve(&self, method: Method, query: &str, body: Option<Value>) -> (u16, Vec<(String, String)>, Vec<u8>) {
        let uri: Uri = format!("/api/codevalanche/workspaces/{0}/artifact-versions?expectedWorkspaceId={0}{query}", self.workspace).parse().unwrap();
        let session = AdmittedSession { tenant_id: "local-dev".into(), user_id: "local-user".into(), provider: "local".into(), source: SessionSource::LocalDev,
            jti: "jti".into(), issued_at_ms: 0, expires_at_ms: i64::MAX, source_version: None, account_subject: None };
        let body = body.map(|b| serde_json::to_vec(&b).unwrap()).unwrap_or_default();
        let served = self.route.serve(&ExtensionRequest { method: &method, uri: &uri, headers: &HeaderMap::new(), action: "x", session: &session, body: &body }).unwrap();
        (served.status, served.headers, served.body)
    }
    fn get(&self, query: &str) -> (u16, Value) {
        let (status, _, body) = self.serve(Method::GET, query, None);
        (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }
    fn bytes(&self, path: &str, chat: &str) -> Vec<u8> {
        let (status, _, body) = self.serve(Method::GET, &format!("&path={path}&artifactConversationId={chat}&artifactFromCopy=1&view=file"), None);
        assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
        body
    }
    fn listed(&self) -> Vec<Value> {
        super::super::artifacts::list(&self.host, &self.manifest, &self.workspace, "").unwrap()
    }
}

const A: &[u8] = &[137, 80, 78, 71, 0, 1];
const B: &[u8] = &[137, 80, 78, 71, 0, 2];

#[test]
fn two_captures_with_one_name_stay_two_and_only_the_changed_one_changes() {
    let f = fixture();
    let (a, b) = (f.copy_of("conv-a"), f.copy_of("conv-b"));
    f.turn(&a, "conv-a", "run-a", 1_000, &[("shot.png", A), ("raport.html", b"<p>A</p>")]);
    f.turn(&b, "conv-b", "run-b", 2_000, &[("shot.png", B), ("raport.html", b"<p>B</p>")]);
    assert_eq!(f.listed().iter().filter(|row| row["fromAgentCopy"] == true && row["missing"] == false).count(), 4, "{:?}", f.listed());
    assert_eq!((f.bytes("shot.png", "conv-a"), f.bytes("shot.png", "conv-b")), (A.to_vec(), B.to_vec()));
    // A correction in B alone.
    f.turn(&b, "conv-b", "run-b2", 3_000, &[("raport.html", b"<p>B2</p>")]);
    assert_eq!((f.bytes("raport.html", "conv-a"), f.bytes("raport.html", "conv-b")), (b"<p>A</p>".to_vec(), b"<p>B2</p>".to_vec()));
    let versions = |chat: &str| f.get(&format!("&path=raport.html&artifactConversationId={chat}")).1;
    assert_eq!((versions("conv-a")["versions"].as_array().unwrap().len(), versions("conv-b")["versions"].as_array().unwrap().len()), (1, 2));
    // B's copy goes: its results are missing, never A's or the project's under its name.
    std::fs::write(f.root.join("shot.png"), b"the owner's own").unwrap();
    std::fs::rename(&b, b.with_extension("gone")).unwrap();
    assert_eq!(f.get("&path=shot.png&artifactConversationId=conv-b&artifactFromCopy=1").0, 404);
    assert_eq!(f.bytes("shot.png", "conv-a"), A);
    assert_eq!(f.listed().iter().filter(|row| row["missing"] == true).count(), 2, "{:?}", f.listed());
}

#[test]
fn two_references_to_the_delivered_file_are_one_document() {
    let f = fixture();
    for (chat, run, at) in [("conv-a", "run-a", 1_000), ("conv-b", "run-b", 2_000)] {
        let copy = f.copy_of(chat);
        f.turn(&copy, chat, run, at, &[("raport.html", b"<p>\nsame</p>")]);
        std::fs::rename(&copy, copy.with_extension("gone")).unwrap();
    }
    // Git wrote it with this machine's line ends.
    std::fs::write(f.root.join("raport.html"), b"<p>\r\nsame</p>").unwrap();
    let rows: Vec<Value> = f.listed().into_iter().filter(|row| row["path"] == "raport.html").collect();
    assert_eq!((rows.len(), rows[0]["missing"].as_bool(), rows[0].get("fromAgentCopy")), (1, Some(false), None), "{rows:?}");
    // Changed since: it is no longer what they delivered.
    std::fs::write(f.root.join("raport.html"), b"<p>another</p>!").unwrap();
    assert_eq!(f.get("&path=raport.html&artifactConversationId=conv-a").0, 404);
}

#[test]
fn a_version_goes_back_only_over_what_was_seen_and_can_be_undone() {
    let f = fixture();
    let copy = f.copy_of("conv-a");
    f.turn(&copy, "conv-a", "run-1", 1_000, &[("raport.html", b"first")]);
    f.turn(&copy, "conv-a", "run-2", 2_000, &[("raport.html", b"second")]);
    let place = "&path=raport.html&artifactConversationId=conv-a&artifactFromCopy=1";
    let shown = f.get(place).1;
    let (second, first) = (shown["versions"][0].clone(), shown["versions"][1].clone());
    assert_eq!((shown["current"].clone(), second["turn"].as_str(), first["turn"].as_str()), (second["digest"].clone(), Some("run-2"), Some("run-1")), "{shown}");
    let old = f.serve(Method::GET, &format!("{place}&view=file&version={}", first["digest"].as_str().unwrap()), None);
    assert_eq!((old.0, old.2.as_slice()), (200, b"first".as_slice()));
    let back = |version: &Value, seen: &Value| f.serve(Method::POST, "", Some(json!({"action": "restore", "expectedWorkspaceId": f.workspace, "path": "raport.html",
        "artifactConversationId": "conv-a", "artifactFromCopy": "1", "version": version, "seen": seen, "requestId": uuid::Uuid::new_v4().to_string()}))).0;
    // It changed after it was opened: nothing is replaced.
    std::fs::write(copy.join("raport.html"), "third").unwrap();
    assert_eq!(back(&first["digest"], &second["digest"]), 409);
    assert_eq!(std::fs::read(copy.join("raport.html")).unwrap(), b"third");
    let third = f.get(place).1["current"].clone();
    assert_eq!(back(&first["digest"], &third), 200);
    assert_eq!(std::fs::read(copy.join("raport.html")).unwrap(), b"first");
    let restored = f.get(place).1;
    let versions: Vec<FileVersion> = restored["versions"].as_array().unwrap().iter()
        .map(|v| FileVersion { digest: v["digest"].as_str().unwrap().into(), at_ms: 0, turn: v["turn"].as_str().map(str::to_owned) }).collect();
    assert!(versions[0].turn.as_deref().unwrap().starts_with(RESTORE_TURN), "{restored}");
    assert_eq!(written_by(&versions, restored["current"].as_str()).as_deref(), Some("run-1"), "still what that turn made");
    // And the way back.
    assert_eq!(back(&third, &first["digest"]), 200);
    assert_eq!(std::fs::read(copy.join("raport.html")).unwrap(), b"third");
}

#[test]
fn only_recorded_results_answer_and_their_bytes_stay_inert() {
    let f = fixture();
    let copy = f.copy_of("conv-a");
    f.turn(&copy, "conv-a", "run-1", 1_000, &[("raport.html", b"<script>1</script>"), ("other.txt", b"not recorded in the chat")]);
    let (status, headers, _) = f.serve(Method::GET, "&path=raport.html&artifactConversationId=conv-a&view=file", None);
    let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()).unwrap_or("");
    assert_eq!((status, header("content-type"), header("x-content-type-options")), (200, "text/plain; charset=utf-8", "nosniff"));
    assert!(header("content-security-policy").contains("sandbox"));
    for refused in ["&path=other.txt&artifactConversationId=conv-a", "&path=raport.html&artifactConversationId=conv-x", "&path=../raport.html",
        "&path=raport.html&artifactFromCopy=1", "&path=raport.html&view=file&version=1", "&path=.env"] {
        assert!((400..500).contains(&f.get(refused).0), "{refused}");
    }
    #[cfg(target_os = "linux")]
    assert_eq!(f.get("&path=Raport.html&artifactConversationId=conv-a").0, 404, "letters keep their case");
}

/// "Nothing was kept" is said only when that is known.
#[test]
fn a_history_that_cannot_be_read_is_not_an_empty_one() {
    let f = fixture();
    let copy = f.copy_of("conv-a");
    f.turn(&copy, "conv-a", "run-a", 1_000, &[("raport.html", b"<p>A</p>")]);
    let asked = "&path=raport.html&artifactConversationId=conv-a";
    let (_, read) = f.get(asked);
    assert_eq!((read["versions"].as_array().unwrap().len(), &read["historyUnread"]), (1, &json!(false)));
    fn find(dir: &Path, name: &str) -> Option<PathBuf> {
        std::fs::read_dir(dir).ok()?.flatten().find_map(|e| if e.path().is_dir() { find(&e.path(), name) } else { (e.file_name() == name).then(|| e.path()) })
    }
    std::fs::write(find(&f.host.profile_dir, "run-a.json").unwrap(), "{").unwrap();
    let (status, unread) = f.get(asked);
    assert_eq!((status, &unread["versions"], &unread["historyUnread"], &unread["missing"]), (200, &json!([]), &json!(true), &json!(false)));
}

/// An older version is told with its own request and message, not with the newest ones.
#[test]
fn each_version_answers_its_own_request() {
    let message = |id: &str, role: &str, body: &str, run: Option<&str>| json!({"id": id, "role": role, "body": body, "runId": run});
    let messages = [message("u1", "user", "Draw it", None), message("a1", "assistant", "Done", Some("run-1")),
        message("u2", "user", "Now in blue", None), message("a2", "assistant", "Done", Some("run-2"))];
    let version = |digest: &str, turn: Option<&str>| FileVersion { digest: digest.into(), at_ms: 0, turn: turn.map(str::to_owned) };
    let versions = [version("d2", Some("run-2")), version("d1", Some("run-1")), version("d0", None)];
    let about = |wanted: Option<&str>| {
        let (run, nobodys) = author_of(&versions, Some("d2"), wanted);
        (!nobodys).then(|| json!(asked_in(&messages, run.as_deref())))
    };
    assert_eq!(about(None), Some(json!({"text": "Now in blue", "messageId": "a2"})));
    assert_eq!(about(Some("d1")), Some(json!({"text": "Draw it", "messageId": "a1"})));
    assert_eq!(about(Some("d0")), None, "it was there before any agent");
    let f = fixture();
    let copy = f.copy_of("conv-a");
    f.turn(&copy, "conv-a", "run-1", 1_000, &[("raport.html", b"first")]);
    f.turn(&copy, "conv-a", "run-2", 2_000, &[("raport.html", b"second")]);
    let place = "&path=raport.html&artifactConversationId=conv-a&artifactFromCopy=1";
    let now = f.get(place).1;
    let (status, old) = f.get(&format!("{place}&version={}", now["versions"][1]["digest"].as_str().unwrap()));
    assert_eq!((status, &old["current"], &old["versions"]), (200, &now["current"], &now["versions"]), "still the file as it is now");
}
