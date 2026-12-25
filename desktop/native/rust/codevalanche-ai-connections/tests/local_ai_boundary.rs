//! Both public entry points must operate on the very same service and lease.
#![cfg(feature = "local-ai")]

use codevalanche_ai_connections as connections;
use codevalanche_local_ai as local;
use serde_json::{json, Value};
use std::sync::Arc;

struct Offline;

impl local::HttpTransport for Offline {
    fn execute(&self, _: local::HttpRequest) -> Result<local::HttpResponse, local::TransportError> {
        panic!("no request may leave admission")
    }
}

impl local::SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }

    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("admission must not store a secret")
    }

    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("admission must not read a secret")
    }
}

fn context(root: &std::path::Path) -> Result<connections::Context, String> {
    local::Context::new(root.into(), Default::default(), 0, Arc::new(Offline), Arc::new(Offline))
}

#[test]
fn the_connections_facade_observes_and_releases_the_local_swap() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let ctx = context(dir.path())?;
    let facade = connections::qualification::UpdateLeaseGate::shared();
    let owner = local::qualification::UpdateLeaseGate::shared();
    assert!(Arc::ptr_eq(&facade, &owner));
    let refused = owner.with_swap(&ctx, "codex", false, || {
        assert!(facade.held(&ctx, "codex")?);
        assert_eq!(facade.with_swap(&ctx, "codex", false, || Ok(())), Err("cli_update_busy".into()));
        Err::<(), _>("synthetic".into())
    });
    assert_eq!(refused, Err("synthetic".into()));
    assert!(!facade.held(&ctx, "codex")?);
    facade.with_swap(&ctx, "codex", false, || Ok(()))?;
    assert!(!owner.held(&ctx, "codex")?);
    Ok(())
}

#[test]
fn admission_and_consent_work_through_the_original_import() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let ctx = context(dir.path())?;
    let service: connections::local_ai::LocalAiService = local::local_ai::LocalAiService::new();
    let req = connections::Request::new("DELETE", "/api/codevalanche-desktop/local-ai", Value::Null);
    let response: local::Response = service.handle(&ctx, &req).ok_or("lost local route")?;
    assert_eq!(response.status, 405);
    assert_eq!(connections::json_compat::from_slice(&response.body)?,
        json!({"ok":false, "error":"method_not_allowed"}));
    let other = local::Request::new("GET", "/api/codevalanche-desktop/models", Value::Null);
    assert!(service.handle(&ctx, &other).is_none());
    let refused: local::local_ai::LocalError =
        connections::local_ai::consent(&json!({"action":"remove","modelId":"fixture"}))
            .expect_err("removal requires consent");
    assert_eq!(refused.status, 400);
    assert_eq!(refused.code, "missing_local_ai_model_remove_confirmation");
    assert!(dir.path().read_dir()?.next().is_none());
    Ok(())
}
