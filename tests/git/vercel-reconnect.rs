use super::*;

const URL: &str = "http://localhost/api/codevalanche-desktop/vercel";
const CANDIDATE: &str = "vcp_synthetic_replacement";

fn saved(f: &F) -> Vec<u8> {
    let path = f
        .ctx
        .private_dir("vercel-users")
        .unwrap()
        .join("harness-private/vercel-token.json");
    std::fs::read(path).unwrap()
}

fn submit(f: &F, body: Value) -> codevalanche_workspace_web_core::Response {
    let req = Request::json_request("POST", URL, &body).unwrap();
    let response = f.service.handle(&f.ctx, &req, &Params::default());
    assert!(!response.body.to_string().contains(CANDIDATE));
    assert!(!response.body.to_string().contains(TOKEN));
    response
}

fn review(f: &F) -> Value {
    let url = format!("{URL}?workspaceId=cws_manifest_fixture");
    let req = Request::new("GET", &url, BTreeMap::new(), vec![]).unwrap();
    let response = f.service.handle(&f.ctx, &req, &Params::default());
    assert_eq!(response.status, 200);
    response.body["link"].clone()
}

fn linked(team: bool) -> (F, Value) {
    let f = fixture();
    let (scope, account) = if team {
        ("later-team", "team_later")
    } else {
        ("owner", "usr_owner")
    };
    f.api.set("account", json!(account));
    let connect = submit(&f, json!({"action":"connect","token":TOKEN}));
    assert_eq!(connect.status, 200);
    assert!(review(&f).is_null());
    f.vercel
        .link(
            &f.ctx,
            &f.root,
            "site",
            scope,
            false,
            &AtomicBool::new(false),
        )
        .unwrap();
    // The existing credential is no longer accepted by the synthetic service.
    f.api.set("expectedToken", json!(CANDIDATE));
    let link = review(&f);
    assert_eq!(link["scope"], scope);
    assert_eq!(link["project"], "site");
    assert_eq!(link["revision"].as_str().unwrap().len(), 64);
    assert!(!link.to_string().contains("prj_site"));
    let body = json!({"action":"reconnect","workspaceId":"cws_manifest_fixture","token":CANDIDATE,"revision":link["revision"]});
    (f, body)
}

#[test]
fn denied_project_keeps_previous_credential() {
    let (f, body) = linked(false);
    let before = saved(&f);
    for (knob, value) in [
        ("missingProject", json!(true)),
        ("projectError", json!(true)),
        ("account", json!("usr_other")),
        ("projectId", json!("prj_other")),
        ("signedOut", json!(true)),
        ("userId", json!("usr_other")),
    ] {
        f.api.set(knob, value);
        let answer = submit(&f, body.clone());
        assert!(before == saved(&f), "ciphertext changed for {knob}");
        assert_eq!(answer.status, 409, "{knob}");
        f.api.set(
            knob,
            if knob == "account" {
                json!("usr_owner")
            } else {
                Value::Null
            },
        );
    }
    assert!(f.api.trace().iter().all(|call| call.starts_with("GET ")));
    f.api.set("expectedToken", json!(TOKEN));
    assert_eq!(
        f.vercel.status(&f.ctx, &AtomicBool::new(false)).unwrap()["authenticated"],
        true
    );
}

#[test]
fn linked_reconnect_checks_candidate_ids_before_encrypted_replacement() {
    for team in [false, true] {
        let (f, body) = linked(team);
        let before = saved(&f);
        let link_path = f.root.join(".vercel/project.json");
        let link = std::fs::read(&link_path).unwrap();
        let start = f.api.trace().len();
        let answer = submit(&f, body);
        assert_eq!(answer.status, 200, "{}", answer.body);
        let trace = f.api.trace();
        assert_eq!(trace[start], "GET /v2/user");
        assert_eq!(trace.last().unwrap(), "GET /v9/projects/site");
        let project_requests = requests_of(&f, "GET", "/v9/projects/site");
        assert_eq!(
            project_requests.last().unwrap().query(),
            if team { "teamId=team_later" } else { "" }
        );
        assert!(trace.iter().all(|call| call.starts_with("GET ")));
        assert_eq!(std::fs::read(link_path).unwrap(), link);
        let after = saved(&f);
        assert!(before != after);
        let envelope: Value = serde_json::from_slice(&after).unwrap();
        assert!(envelope["encryptedBase64"].is_string());
        assert!(!envelope.to_string().contains(CANDIDATE));
        assert_eq!(
            f.vercel.status(&f.ctx, &AtomicBool::new(false)).unwrap()["authenticated"],
            true
        );
    }
}

#[test]
fn uncertain_destination_or_incomplete_request_never_falls_back_to_connect() {
    let (f, body) = linked(true);
    let before = saved(&f);
    let count = f.api.trace().len();
    for field in ["workspaceId", "revision", "token"] {
        let mut partial = body.clone();
        partial.as_object_mut().unwrap().remove(field);
        assert_eq!(submit(&f, partial).status, 400);
    }
    let mut extra = body.clone();
    extra["project"] = json!("other");
    assert_eq!(submit(&f, extra).status, 400);
    let mut other = body.clone();
    other["workspaceId"] = json!("missing_workspace");
    assert_ne!(submit(&f, other).status, 200);
    let path = f.root.join(".vercel/project.json");
    for id in ["prj_renamed", ""] {
        let changed = json!({"projectId":id,"orgId":"team_later","projectName":"site","codevalancheScope":"later-team"});
        std::fs::write(&path, changed.to_string()).unwrap();
        assert_eq!(submit(&f, body.clone()).status, 409);
    }
    assert_eq!(f.api.trace().len(), count);
    assert!(before == saved(&f));
}

#[test]
fn final_workspace_check_observes_cancellation_revocation_or_rebinding_before_write() {
    // Synchronize at sealing, independent of how often the project registry
    // checks workspace.read while resolving one request.
    struct TrackSeal(Arc<AtomicBool>);
    impl SecretProtector for TrackSeal {
        fn seal(&self, v: &[u8]) -> WebResult<Vec<u8>> {
            self.0.store(true, Ordering::Release);
            Protector.seal(v)
        }
        fn open(&self, v: &[u8]) -> WebResult<Vec<u8>> {
            Protector.open(v)
        }
    }
    struct DuringCheck {
        cancelled: Arc<AtomicBool>,
        sealed: Arc<AtomicBool>,
        mode: &'static str,
    }
    impl codevalanche_projects::WorkspaceAuthorization for DuringCheck {
        fn authorize(&self, _: &ProjectsContext, manifest: &Value, action: &str) -> WebResult<()> {
            assert_eq!(action, "workspace.read");
            if !self.sealed.load(Ordering::Acquire) {
                return Ok(());
            }
            match self.mode {
                "cancel" => self.cancelled.store(true, Ordering::Release),
                "revoke" => return Err(ProjectsError::new(403, "revoked", "Synthetic refusal")),
                _ => {
                    let path = Path::new(manifest["rootDir"].as_str().unwrap())
                        .join(".vercel/project.json");
                    let mut link: Value =
                        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                    link["projectId"] = json!("prj_other");
                    std::fs::write(path, link.to_string()).unwrap();
                }
            }
            Ok(())
        }
    }
    for mode in ["cancel", "revoke", "rebind"] {
        let (mut f, body) = linked(false);
        let before = saved(&f);
        let req = Request::json_request("POST", URL, &body).unwrap();
        let sealed = Arc::new(AtomicBool::new(false));
        f.ctx.secrets = Some(Arc::new(TrackSeal(sealed.clone())));
        f.ctx.projects.authorization = Some(Arc::new(DuringCheck {
            cancelled: req.cancelled.clone(),
            sealed,
            mode,
        }));
        let calls = f.api.trace().len();
        let answer = f.service.handle(&f.ctx, &req, &Params::default());
        assert_eq!(answer.status, 409, "{mode}");
        if mode == "cancel" {
            assert_eq!(answer.body["error"], "vercel_cancelled");
        }
        assert_eq!(f.api.trace().len(), calls + 2);
        assert!(before == saved(&f), "{mode}");
    }
}
