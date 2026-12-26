//! A push store that holds nothing (tests, and a bridge with no profile).
use serde_json::{json, Value};

use crate::listener::{BoxFuture, PushTokens};

/// No token store, so nothing is sent. `notifyPhones`
/// answers what host.mjs answers with an empty store (`sent: 0`), and a
/// revoked phone had no token to drop.
#[derive(Default)]
pub struct NoPush;

impl PushTokens for NoPush {
    fn revoke(&self, _device_id: &str) -> BoxFuture<Result<bool, ()>> {
        Box::pin(async { Ok(false) })
    }
    fn notify(&self, _params: Value, _paired: Vec<String>) -> BoxFuture<Value> {
        Box::pin(async { json!({ "ok": true, "sent": 0, "failed": 0, "devices": 0 }) })
    }
}

impl super::push::PushStore for NoPush {
    fn register(&self, _device_id: &str, _token: &str, _platform: &str) -> BoxFuture<Result<(), &'static str>> {
        Box::pin(async { Err("push_token_store_unavailable") })
    }
}
