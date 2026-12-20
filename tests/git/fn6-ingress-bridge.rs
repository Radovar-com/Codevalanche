use codevalanche_workspace_web::{ingress::*, WebServices};
use codevalanche_workspace_web_core::Request;
use std::{path::PathBuf, sync::Arc};

mod fixture {
    include!("fn6-web-http.rs");
    pub fn resolved(root: &std::path::Path) -> super::ResolvedContext {
        super::ResolvedContext {
            context: context(root),
            host: Arc::new(Host {
                denied: AtomicBool::new(false),
                calls: AtomicUsize::new(0),
                actors: Mutex::new(vec![]),
            }),
        }
    }
}
struct Provider(PathBuf);
impl ContextProvider for Provider {
    fn resolve(&self, _: &AdmittedIdentity) -> Result<ResolvedContext, &'static str> {
        Ok(fixture::resolved(&self.0))
    }
}
fn caller() -> AdmittedIdentity {
    AdmittedIdentity {
        tenant_id: "trusted-tenant".into(),
        user_id: "trusted-owner".into(),
        provider: "fixture-native".into(),
        source: "local-dev".into(),
        jti: "trusted-session".into(),
        issued_at_ms: 1,
        expires_at_ms: i64::MAX,
    }
}
fn root() -> tempfile::TempDir {
    let root = tempfile::tempdir_in(std::env::var_os("FN6_TEST_ROOT").unwrap()).unwrap();
    std::fs::create_dir(root.path().join("profile")).unwrap();
    root
}
#[test]
fn ingress_bridge_requires_an_explicit_trusted_mount() {
    let root = root();
    let req = Request::json_request(
        "GET",
        "/api/codevalanche-desktop/vercel",
        &serde_json::Value::Null,
    )
    .unwrap();
    assert_eq!(
        serve(&root.path().join("profile"), &caller(), &req).err(),
        Some("fn6_context_unavailable")
    );
    assert_eq!(
        std::fs::read_dir(root.path().join("profile"))
            .unwrap()
            .count(),
        0
    );
}
#[test]
fn ingress_bridge_keeps_actor_and_profile_binding_outside_request_data() {
    let root = root();
    let profile = root.path().join("profile");
    let _mount = mount(
        &profile,
        Arc::new(WebServices::new()),
        Arc::new(Provider(root.path().into())),
    )
    .unwrap();
    let req = Request::json_request(
        "GET",
        "/api/codevalanche-desktop/vercel",
        &serde_json::json!({"userId":"forged"}),
    )
    .unwrap();
    let mut foreign = caller();
    foreign.user_id = "another-owner".into();
    assert_eq!(
        serve(&profile, &foreign, &req).err(),
        Some("fn6_context_binding")
    );
    assert_eq!(std::fs::read_dir(&profile).unwrap().count(), 0);
    assert_eq!(serve(&profile, &caller(), &req).unwrap().status, 200);
    let other = root.path().join("other-profile");
    std::fs::create_dir(&other).unwrap();
    let _wrong = mount(
        &other,
        Arc::new(WebServices::new()),
        Arc::new(Provider(root.path().into())),
    )
    .unwrap();
    assert_eq!(
        serve(&other, &caller(), &req).err(),
        Some("fn6_context_binding")
    );
}
#[test]
fn ingress_bridge_old_lease_cannot_remove_a_replacement_and_drop_unmounts() {
    let root = root();
    let profile = root.path().join("profile");
    let provider = Arc::new(Provider(root.path().into()));
    let old = mount(&profile, Arc::new(WebServices::new()), provider.clone()).unwrap();
    let current = mount(&profile, Arc::new(WebServices::new()), provider).unwrap();
    drop(old);
    assert!(is_mounted(&profile));
    drop(current);
    assert!(!is_mounted(&profile));
}
#[test]
fn ingress_bridge_runtime_advertises_only_a_mounted_and_enabled_table() {
    use codevalanche_workspace_web::runtime::{BackendSelection, NativeWebRuntime};
    let root = root();
    let resolved = fixture::resolved(root.path());
    let services = Arc::new(WebServices::new());
    let mut ctx = resolved.context;
    let provider = Arc::new(Provider(root.path().into()));
    assert!(NativeWebRuntime::start_with_ingress(
        ctx.clone(),
        services.clone(),
        &*resolved.host,
        BackendSelection::Native,
        provider.clone()
    )
    .unwrap()
    .is_none());
    ctx.environment
        .insert("CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS".into(), "1".into());
    ctx.environment
        .insert("CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES".into(), "1".into());
    let mut runtime = NativeWebRuntime::start_with_ingress(
        ctx,
        services,
        &*resolved.host,
        BackendSelection::Native,
        provider,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        runtime
            .sidecar_environment()
            .get(ROUTES_FLAG)
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(
        runtime
            .sidecar_environment()
            .get("CODEVALANCHE_DESKTOP_NATIVE_WORKSPACE_WEB_READY")
            .map(String::as_str),
        Some("1")
    );
    runtime.shutdown().unwrap();
    assert!(!is_mounted(&root.path().join("profile")));
    assert!(runtime.sidecar_environment().is_empty());
}
fn downgraded_flag_stops_ownership(flag: &str) {
    use codevalanche_workspace_web::runtime::{BackendSelection, NativeWebRuntime};
    let root = root();
    let resolved = fixture::resolved(root.path());
    let mut ctx = resolved.context;
    for key in [
        "CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS",
        "CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES",
    ] {
        ctx.environment.insert(key.into(), "1".into());
    }
    let mut runtime = NativeWebRuntime::start_with_ingress(
        ctx.clone(),
        Arc::new(WebServices::new()),
        &*resolved.host,
        BackendSelection::Native,
        Arc::new(Provider(root.path().into())),
    )
    .unwrap()
    .unwrap();
    assert!(!runtime.sidecar_environment().is_empty());
    ctx.environment.insert(flag.into(), "0".into());
    runtime.refresh_authority(ctx, &*resolved.host).unwrap();
    assert!(
        runtime.sidecar_environment().is_empty(),
        "disabled {flag} cannot suppress the Node timer"
    );
    assert!(!is_mounted(&root.path().join("profile")));
}
#[test]
fn ingress_bridge_http_flag_downgrade_releases_native_ownership() {
    downgraded_flag_stops_ownership("CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS");
}
#[test]
fn ingress_bridge_domain_flag_downgrade_releases_native_ownership() {
    downgraded_flag_stops_ownership("CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES");
}
