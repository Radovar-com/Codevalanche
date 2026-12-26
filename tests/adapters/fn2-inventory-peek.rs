use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::sync::Arc;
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
fn held(cache: &Cache, ctx: &Context, live: bool, landed: i64, epoch: u64) {
    cache.cells.lock().unwrap().insert(
        ctx.user_data.clone(),
        Cell {
            entry: Some(Entry {
                plan_rows: None,
                inventory: json!({"observedAt":"2026-10-29T10:00:00.000Z","providers":[{"providerId":"codex"}]}),
                key: String::new(),
                epoch,
                live,
                landed,
                source: "observed",
                full_at: landed,
                retry: None,
                parts: None,
            }),
            flight: false,
        },
    );
}
#[test]
fn a_peek_presents_only_a_held_unexpired_live_observation() {
    let root = tempfile::tempdir().unwrap();
    let now = 1_800_000_000_000;
    let ctx = Context::new(
        root.path().to_owned(),
        BTreeMap::new(),
        now,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    let service = ModelsService::new();
    let cache = Cache::default();
    assert!(cache.peek(&service, &ctx).is_none(), "nothing held");
    held(&cache, &ctx, false, now, 0);
    assert!(cache.peek(&service, &ctx).is_none(), "a startup snapshot is not evidence");
    held(&cache, &ctx, true, now - 60_000, 0);
    assert!(cache.peek(&service, &ctx).is_none(), "expired");
    held(&cache, &ctx, true, now - 1_000, 0);
    let peeked = cache.peek(&service, &ctx).expect("held and fresh");
    assert_eq!(peeked["providers"][0]["providerId"], "codex");
    assert_eq!(peeked["freshness"]["source"], "cache");
    assert!(!cache.cells.lock().unwrap()[&ctx.user_data].flight, "a peek never observes");
    service.invalidate();
    assert!(cache.peek(&service, &ctx).is_none(), "a retired generation");
}
