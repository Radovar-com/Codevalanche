use crate::{
    routes, Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody,
    TransportError,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("encryption_unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("encryption_unavailable".into())
    }
}
fn context() -> (tempfile::TempDir, Context) {
    let root = tempfile::tempdir().unwrap();
    let env = BTreeMap::from([
        ("HOME".into(), root.path().display().to_string()),
        ("USERPROFILE".into(), root.path().display().to_string()),
    ]);
    let ctx = Context::new(
        root.path().to_owned(),
        env,
        1_800_000_000_000,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    (root, ctx)
}
#[test]
fn every_declared_native_method_dispatches_in_process_without_node() {
    let (_root, ctx) = context();
    let domain = super::AiConnections::new(&ctx);
    domain.mark_studio_interactive();
    for route in routes::ROUTES {
        for method in route.methods {
            let mut request = Request::new(
                method,
                route.path,
                json!({"action":"unsupported-native-contract"}),
            );
            request.query.insert("providerId".into(), "openai".into());
            request.query.insert("cliId".into(), "codex".into());
            let response = domain
                .handle(&ctx, &request)
                .unwrap_or_else(|| panic!("unowned native method: {method} {}", route.path));
            assert_ne!(response.status, 501, "unimplemented route: {}", route.path);
            assert_ne!(
                serde_json::from_slice::<Value>(&response.body)
                    .ok()
                    .and_then(|value| value["error"].as_str().map(str::to_owned))
                    .as_deref(),
                Some("native_route_owner_missing"),
                "missing dispatch: {}",
                route.path
            );
        }
    }
    assert!(domain
        .handle(
            &ctx,
            &Request::new("GET", "/api/codevalanche-desktop/settings", Value::Null)
        )
        .is_none());
}
#[test]
fn legacy_aliases_and_head_use_the_same_native_owner() {
    let (_root, ctx) = context();
    let domain = super::AiConnections::new(&ctx);
    let canonical = domain
        .handle(
            &ctx,
            &Request::new(
                "GET",
                "/api/codevalanche-desktop/claude/accounts",
                Value::Null,
            ),
        )
        .unwrap();
    let legacy = domain
        .handle(
            &ctx,
            &Request::new("GET", "/api/creator-desktop/claude/accounts", Value::Null),
        )
        .unwrap();
    assert_eq!(canonical.body, legacy.body);
    let head = domain
        .handle(
            &ctx,
            &Request::new("HEAD", "/api/creator-desktop/claude/accounts", Value::Null),
        )
        .unwrap();
    assert_eq!(head.status, canonical.status);
    assert!(head.body.is_empty());
}
#[test]
fn native_admission_metadata_keeps_read_write_and_shell_only_boundaries() {
    use super::Admission;
    assert_eq!(
        super::admission("/api/codevalanche-desktop/models", "GET"),
        Some(Admission::Tenant("workspace.read"))
    );
    assert_eq!(
        super::admission("/api/codevalanche-desktop/providers/qualification", "POST"),
        Some(Admission::Tenant("desktop.settings_read"))
    );
    assert_eq!(
        super::admission("/api/codevalanche-desktop/runtime-packs", "POST"),
        Some(Admission::Tenant("desktop.settings_write"))
    );
    assert_eq!(
        super::admission("/api/codevalanche-desktop/secrets/reload", "POST"),
        Some(Admission::ShellPrivate)
    );
    assert_eq!(
        super::admission(
            "/api/codevalanche-desktop/providers/qualification/updates/recovery",
            "POST"
        ),
        None
    );
}
#[test]
fn a_domain_instance_cannot_be_used_with_another_profile() {
    let (_root, ctx) = context();
    let (_other, other) = context();
    let domain = super::AiConnections::new(&ctx);
    assert_eq!(
        domain
            .handle(
                &other,
                &Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null)
            )
            .unwrap()
            .status,
        503
    );
}
