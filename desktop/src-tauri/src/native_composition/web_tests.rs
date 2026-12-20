use super::*;
use crate::proxy::{
    cookies::{SessionAuthority, SessionCookieJar},
    http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
};
use serde_json::{json, Value};
use std::collections::HashMap;

const SECRET: &str = "synthetic-fn6-composition-secret-0123456789";

struct Fixture {
    _root: tempfile::TempDir,
    values: BTreeMap<String, String>,
    jar: Arc<SessionCookieJar>,
    storage: PathBuf,
    marker: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(root.path()).unwrap();
        let (profile, storage, home, bin) = (
            base.join("profile"),
            base.join("workspaces"),
            base.join("home"),
            base.join("bin"),
        );
        for dir in [&profile, &storage, &home, &bin] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let marker = base.join("gh-calls.txt");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let gh = bin.join("gh");
            std::fs::write(
                &gh,
                format!(
                    "#!/bin/sh\nif [ \"$1\" = auth ]; then echo synthetic-gh-token; exit 0; fi\n\
                     echo \"$GH_TOKEN $*\" >> '{}'\necho '[]'\n",
                    marker.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = std::env::join_paths(
            std::iter::once(bin.clone()).chain(std::env::split_paths(
                &std::env::var_os("PATH").unwrap_or_default(),
            )),
        )
        .unwrap();
        let mut values: BTreeMap<String, String> = [
            ("CODEVALANCHE_SESSION_SECRET", SECRET),
            ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie"),
            ("NODE_ENV", "production"),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", "/synthetic/kernel"),
            ("CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS", "1"),
            ("CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES", "1"),
            (ingress::ROUTES_FLAG, "1"),
            ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "synthetic-launch-token"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        for (key, value) in [
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.as_os_str()),
            ("CODEVALANCHE_WORKSPACE_ROOT", storage.as_os_str()),
            (if cfg!(windows) { "USERPROFILE" } else { "HOME" }, home.as_os_str()),
            ("PATH", path.as_os_str()),
        ] {
            values.insert(key.into(), value.to_string_lossy().into_owned());
        }
        Self {
            _root: root,
            values,
            jar: Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET))),
            storage,
            marker,
        }
    }
    fn profile(&self) -> PathBuf {
        PathBuf::from(&self.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"])
    }
    #[cfg(unix)]
    fn store(&self) -> Arc<dyn GithubCredentials> {
        Arc::new(GhCredentialStore::new(
            shared::path_executable(&self.values, "gh").expect("fixture gh"),
            &self.values,
            self.profile(),
        ))
    }
    fn workspace(&self) -> String {
        let root = self.storage.join("local-dev").join("app-root");
        std::fs::create_dir_all(&root).unwrap();
        let projects = ProjectsContext {
            storage_root: self.storage.clone(),
            profile_dir: self.profile(),
            home_dir: self.profile(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: None,
        };
        codevalanche_projects::registry::handle(
            &projects,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"Composition fixture","rootDir":root,"fidelityMode":"close"}),
        )
        .unwrap()["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    fn row(&self, name: &str) -> Arc<dyn ExtensionHandler> {
        let refs: HashMap<&str, &str> = self
            .values
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let row = crate::native_route_extensions::workspace_web::REGISTERED
            .iter()
            .find(|row| row.name == name)
            .unwrap();
        assert_eq!(row.flag, ingress::ROUTES_FLAG);
        (row.build)(&refs).expect("fn6 row builds under its flag")
    }
    fn call(
        &self,
        name: &str,
        method: &str,
        path: &str,
    ) -> Result<ExtensionResponse, &'static str> {
        let session = LiveSession::new(self.jar.clone(), &self.values)
            .current()
            .expect("admitted fixture session");
        let method = http::Method::from_bytes(method.as_bytes()).unwrap();
        let uri: http::Uri = format!("http://127.0.0.1:9{path}").parse().unwrap();
        let mut headers = http::HeaderMap::new();
        headers.insert("x-request-id", "fn6-composition".parse().unwrap());
        self.row(name).serve(&ExtensionRequest {
            method: &method,
            uri: &uri,
            headers: &headers,
            action: "workspace.read",
            session: &session,
            body: &[],
        })
    }
}
fn json_of(response: &ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}
struct Fixed(Option<GithubAccess>);
impl GithubCredentials for Fixed {
    fn access(&self) -> Option<GithubAccess> {
        self.0.clone()
    }
}
fn synthetic_access() -> Option<GithubAccess> {
    Some(GithubAccess {
        executable: PathBuf::from("/synthetic/gh"),
        token: "synthetic".into(),
    })
}

#[cfg(unix)]
#[test]
fn composed_owner_mounts_and_serves_each_route_family_natively() {
    let fixture = Fixture::new();
    let id = fixture.workspace();
    let owner = compose(&fixture.values, &fixture.jar, fixture.store())
        .expect("all live owners present")
        .expect("flag on");
    assert!(ingress::is_mounted(&fixture.profile()));
    let delta = owner.sidecar_environment();
    assert_eq!(
        delta
            .get(codevalanche_workspace_web::runtime::SIDECAR_READY_ENV)
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(delta.get(ingress::ROUTES_FLAG).map(String::as_str), Some("1"));

    // Preview family.
    let logs = fixture
        .call(
            "fn6_preview_logs",
            "GET",
            &format!("/api/codevalanche/workspaces/{id}/preview/logs"),
        )
        .expect("native preview logs");
    assert_eq!(logs.status, 200, "{}", json_of(&logs));
    assert_eq!(json_of(&logs)["ok"], true);
    // Publishing family.
    let vercel = fixture
        .call("fn6_vercel", "GET", "/api/codevalanche-desktop/vercel")
        .expect("native vercel status");
    assert_eq!(vercel.status, 200, "{}", json_of(&vercel));
    assert_eq!(json_of(&vercel)["ok"], true);
    // GitHub family: the credential store's token reaches gh explicitly.
    let prs = fixture
        .call(
            "fn6_pull_requests",
            "GET",
            &format!("/api/codevalanche/workspaces/{id}/pull-requests"),
        )
        .expect("native pull request read");
    assert!(json_of(&prs).get("ok").is_some(), "{}", json_of(&prs));
    assert_eq!(prs.status, 200, "{}", json_of(&prs));
    let calls = std::fs::read_to_string(&fixture.marker).unwrap_or_default();
    assert!(
        !calls.is_empty() && calls.lines().all(|line| line.starts_with("synthetic-gh-token pr ")),
        "{calls}"
    );

    drop(owner);
    assert!(!ingress::is_mounted(&fixture.profile()));
    assert_eq!(
        fixture
            .call("fn6_vercel", "GET", "/api/codevalanche-desktop/vercel")
            .err(),
        Some("fn6_context_unavailable")
    );
}

#[test]
fn signed_out_github_keeps_vercel_and_preview_available_but_refuses_pull_requests() {
    let fixture = Fixture::new();
    let id = fixture.workspace();
    let _owner = compose(&fixture.values, &fixture.jar, Arc::new(Fixed(None)))
        .expect("GitHub is optional for other services")
        .expect("flag on");
    for (name, path) in [
        ("fn6_vercel", "/api/codevalanche-desktop/vercel".to_owned()),
        (
            "fn6_preview_logs",
            format!("/api/codevalanche/workspaces/{id}/preview/logs"),
        ),
    ] {
        let response = fixture.call(name, "GET", &path).unwrap();
        assert_eq!(response.status, 200, "{}", json_of(&response));
        assert_eq!(json_of(&response)["ok"], true);
    }
    let prs = fixture
        .call(
            "fn6_pull_requests",
            "GET",
            &format!("/api/codevalanche/workspaces/{id}/pull-requests"),
        )
        .unwrap();
    assert_eq!(json_of(&prs)["ok"], false, "{}", json_of(&prs));
    assert_eq!(json_of(&prs)["code"], "provider_unauthenticated", "{}", json_of(&prs));
    assert!(!fixture.marker.exists());
}

#[test]
fn missing_live_owner_composes_nothing_and_keeps_node() {
    let fixture = Fixture::new();
    let mut off = fixture.values.clone();
    off.remove(ingress::ROUTES_FLAG);
    assert!(compose(&off, &fixture.jar, Arc::new(Fixed(synthetic_access())))
        .unwrap()
        .is_none());
    let accounts = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
    assert_eq!(
        compose(&fixture.values, &accounts, Arc::new(Fixed(synthetic_access()))).err(),
        Some("native_session_absent")
    );
    let mut playwright = fixture.values.clone();
    playwright.insert(
        "CODEVALANCHE_DESKTOP_BROWSER_BACKEND".into(),
        "playwright".into(),
    );
    assert_eq!(
        compose(&playwright, &fixture.jar, Arc::new(Fixed(synthetic_access()))).err(),
        Some("fn6_browser_owner_node")
    );
    let mut no_ingress = fixture.values.clone();
    no_ingress.remove("CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES");
    assert_eq!(
        compose(&no_ingress, &fixture.jar, Arc::new(Fixed(synthetic_access()))).err(),
        Some("fn6_runtime_not_selected")
    );
    let mut node = fixture.values.clone();
    node.insert("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "node".into());
    assert!(compose(&node, &fixture.jar, Arc::new(Fixed(synthetic_access()))).is_err());
    assert!(!ingress::is_mounted(&fixture.profile()));
    // Rows still build under the flag but relay before any action.
    assert_eq!(
        fixture
            .call("fn6_vercel", "GET", "/api/codevalanche-desktop/vercel")
            .err(),
        Some("fn6_context_unavailable")
    );
}

#[test]
fn preview_context_never_requests_github_credentials() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Counted(AtomicUsize);
    impl GithubCredentials for Counted {
        fn access(&self) -> Option<GithubAccess> {
            self.0.fetch_add(1, Ordering::SeqCst);
            synthetic_access()
        }
    }
    let fixture = Fixture::new();
    let owner = compose(&fixture.values, &fixture.jar, Arc::new(Fixed(None))).unwrap().unwrap();
    let github = Arc::new(Counted(AtomicUsize::new(0)));
    let provider = WebContextProvider {
        live: owner.provider.live.clone(),
        template: owner.provider.template.clone(),
        github: github.clone(),
    };
    let preview = provider.preview_context("tenant", "user");
    assert_eq!(github.0.load(Ordering::SeqCst), 0);
    assert!(preview.github.is_none());
    assert_eq!(preview.projects.tenant_id, "tenant");
    assert_eq!(preview.projects.owner_id, "user");
    assert!(provider.context_for("tenant", "user").github.is_some());
    assert_eq!(github.0.load(Ordering::SeqCst), 1);
}

#[test]
fn context_follows_the_jar_and_refuses_another_or_revoked_account() {
    let fixture = Fixture::new();
    let owner = compose(
        &fixture.values,
        &fixture.jar,
        Arc::new(Fixed(synthetic_access())),
    )
    .unwrap()
    .unwrap();
    let session = owner.provider.live.current().unwrap();
    let identity = |tenant: &str, user: &str| AdmittedIdentity {
        tenant_id: tenant.into(),
        user_id: user.into(),
        provider: session.provider.clone(),
        source: "local-dev".into(),
        jti: session.jti.clone(),
        issued_at_ms: session.issued_at_ms,
        expires_at_ms: session.expires_at_ms,
    };
    let resolved = owner
        .provider
        .resolve(&identity(&session.tenant_id, &session.user_id))
        .ok()
        .expect("current account resolves");
    assert_eq!(resolved.context.projects.tenant_id, session.tenant_id);
    assert_eq!(resolved.context.projects.owner_id, session.user_id);
    assert_eq!(resolved.context.projects.profile_dir, fixture.profile());
    assert!(resolved.context.github.is_some());
    assert_eq!(
        owner
            .provider
            .resolve(&identity(&session.tenant_id, "another-user"))
            .err(),
        Some("native_account_changed")
    );
    let host = WebHost::for_session(&owner.provider.live, &session);
    assert!(host
        .admit_background(&resolved.context, "pull-request-watch", "workspace.edit")
        .is_ok());
    // A sign-out in flight fences the jar: nothing resolves or admits.
    let _fence = fixture.jar.fence_revocation();
    assert_eq!(
        owner
            .provider
            .resolve(&identity(&session.tenant_id, &session.user_id))
            .err(),
        Some("native_session_fenced")
    );
    assert_eq!(
        host.admit_background(&resolved.context, "pull-request-watch", "workspace.edit")
            .err()
            .map(|e| e.status),
        Some(401)
    );
}

#[test]
fn composed_owner_binds_fn7_local_servers_for_the_current_account() {
    use crate::native_route_fn7::NativeFn7;
    let fixture = Fixture::new();
    let id = fixture.workspace();
    let owner = compose(&fixture.values, &fixture.jar, Arc::new(Fixed(synthetic_access())))
        .unwrap()
        .unwrap();
    let sources = owner.local_servers();
    let session = owner.provider.live.current().unwrap();
    assert_eq!(sources.authoritative_preview_pids(&session.tenant_id), Ok(vec![]));
    let root = sources
        .workspace_root(&session.tenant_id, &id)
        .expect("FN-1 registry resolves the admitted tenant's workspace");
    assert!(root.is_dir(), "{root:?}");
    assert!(sources.workspace_root("another-tenant", &id).is_err());
    assert!(sources.workspace_root(&session.tenant_id, "cws_missing").is_err());
    std::fs::create_dir_all(root.join(".claude")).unwrap();
    std::fs::write(
        root.join(".claude/launch.json"),
        r#"{"configurations":[{"name":"web","port":5199}]}"#,
    )
    .unwrap();

    let mut values = fixture.values.clone();
    values.insert(super::super::fn7::FLAG.into(), "1".into());
    values.insert("CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(), "1.2.3".into());
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let built = crate::fn7_host::build_with_collaborators(
        &refs,
        super::super::fn7::collaborators(Some(sources.clone()), None),
    )
    .expect("FN-7 host composes with FN-6 sources");
    assert!(built
        .bound_domains
        .contains(&codevalanche_desktop_domain_api::Domain::LocalServers));
    let handler = NativeFn7::new(built.router, "synthetic-launch-token".into(), String::new());
    assert!(handler.matches("/api/codevalanche-desktop/local-servers"));
    let uri: http::Uri = format!("http://127.0.0.1:9/api/codevalanche-desktop/local-servers?workspaceId={id}")
        .parse()
        .unwrap();
    let answer = handler
        .serve(&ExtensionRequest {
            method: &http::Method::GET,
            uri: &uri,
            headers: &http::HeaderMap::new(),
            action: "fn7.dispatch",
            session: &session,
            body: &[],
        })
        .expect("native local servers");
    let body: Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(answer.status, 200, "{body}");
    assert_eq!(body["launchServers"][0]["port"], 5199, "{body}");
    assert_eq!(body["launchServers"][0]["name"], "web", "{body}");

    // A sign-out fences the registry lookup; a stopped FN-6 owner is no provenance.
    {
        let _fence = fixture.jar.fence_revocation();
        assert!(sources.workspace_root(&session.tenant_id, &id).is_err());
    }
    drop(owner);
    assert!(sources.authoritative_preview_pids(&session.tenant_id).is_err());
}
