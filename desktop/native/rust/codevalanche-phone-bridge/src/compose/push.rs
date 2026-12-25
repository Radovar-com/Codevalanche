//! Push notifications, wired: part d's token store and Expo sender behind the
//! listener's [`PushTokens`] and the push-token route
//! (`POST /notifications/push-token`, server.mjs + push-token-contract.mjs).
use std::path::Path;
use std::sync::Arc;

use serde_json::Value;

use crate::listener::{BoxFuture, PushTokens};
use crate::push::{is_expo_push_token, notify_phones, resolve_push_tokens_path, ExpoPushSender, PushTokenStore, PUSH_TOKEN_PLATFORMS};

/// The store the push-token route writes and the listener revokes/notifies.
pub trait PushStore: PushTokens {
    /// `pushTokens.register({deviceId, token, platform})`; Err is a closed code.
    fn register(&self, device_id: &str, token: &str, platform: &str) -> BoxFuture<Result<(), &'static str>>;
}

/// `createPushTokenStore` beside the registry, with the Expo sender.
pub struct ExpoPushStore {
    store: Arc<PushTokenStore>,
    sender: Arc<ExpoPushSender>,
}

impl ExpoPushStore {
    pub fn beside(registry_path: &Path) -> Self {
        Self::new(PushTokenStore::new(resolve_push_tokens_path(registry_path)), ExpoPushSender::default())
    }
    pub fn new(store: PushTokenStore, sender: ExpoPushSender) -> Self {
        Self { store: Arc::new(store), sender: Arc::new(sender) }
    }
}

impl PushTokens for ExpoPushStore {
    fn revoke(&self, device_id: &str) -> BoxFuture<Result<bool, ()>> {
        let (store, device_id) = (Arc::clone(&self.store), device_id.to_owned());
        Box::pin(async move { store.revoke(&device_id).await.map_err(|_| ()) })
    }
    fn notify(&self, params: Value, paired: Vec<String>) -> BoxFuture<Value> {
        let (store, sender) = (Arc::clone(&self.store), Arc::clone(&self.sender));
        Box::pin(async move { notify_phones(Some(&store), &sender, &params, &paired).await })
    }
}

impl PushStore for ExpoPushStore {
    fn register(&self, device_id: &str, token: &str, platform: &str) -> BoxFuture<Result<(), &'static str>> {
        let store = Arc::clone(&self.store);
        let (device_id, token, platform) = (device_id.to_owned(), token.to_owned(), platform.to_owned());
        Box::pin(async move { store.register(&device_id, &token, &platform).await })
    }
}

/// What a valid push-token body asks for (`parsePushTokenWriteBody`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PushTokenWrite {
    Register { token: String, platform: String },
    Revoke,
}

/// `parsePushTokenWriteBody` over `validateCompanionPushTokenRequest`: an
/// exact object, `{action:"revoke"}` or `{action:"register", platform, token}`.
pub fn parse_push_token_write_body(value: &Value) -> Result<PushTokenWrite, &'static str> {
    const INVALID: &str = "push_token_body_invalid";
    let object = value.as_object().ok_or(INVALID)?;
    match object.get("action").and_then(Value::as_str) {
        Some("revoke") if object.len() == 1 => Ok(PushTokenWrite::Revoke),
        Some("register") if object.len() == 3 => {
            let platform = object.get("platform").and_then(Value::as_str).filter(|p| PUSH_TOKEN_PLATFORMS.contains(p));
            let token = object.get("token").and_then(Value::as_str).filter(|t| is_expo_push_token(t));
            match (platform, token) {
                (Some(platform), Some(token)) => Ok(PushTokenWrite::Register { token: token.to_owned(), platform: platform.to_owned() }),
                _ => Err(INVALID),
            }
        }
        _ => Err(INVALID),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TOKEN: &str = "ExponentPushToken[abcDEF123_-]";

    #[test]
    fn the_body_contract_is_the_generated_validators() {
        assert_eq!(parse_push_token_write_body(&json!({"action":"revoke"})), Ok(PushTokenWrite::Revoke));
        assert_eq!(
            parse_push_token_write_body(&json!({"action":"register","platform":"ios","token":TOKEN})),
            Ok(PushTokenWrite::Register { token: TOKEN.into(), platform: "ios".into() })
        );
        for refused in [
            json!({"action":"revoke","token":TOKEN}),
            json!({"action":"register","platform":"ios"}),
            json!({"action":"register","platform":"web","token":TOKEN}),
            json!({"action":"register","platform":"android","token":"ExpoPushToken[]"}),
            json!({"action":"register","platform":"android","token":"PushToken[abc]"}),
            json!({"action":"register","platform":"android","token":TOKEN,"extra":1}),
            json!({"action":"other"}),
            json!([]),
        ] {
            assert_eq!(parse_push_token_write_body(&refused), Err("push_token_body_invalid"), "{refused}");
        }
        let long = format!("ExpoPushToken[{}]", "a".repeat(181));
        assert!(parse_push_token_write_body(&json!({"action":"register","platform":"ios","token":long})).is_err());
    }

    #[tokio::test]
    async fn the_store_beside_the_registry_registers_revokes_and_notifies_nothing_without_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("bridge").join("devices.json");
        std::fs::create_dir_all(registry.parent().unwrap()).unwrap();
        let store = ExpoPushStore::beside(&registry);
        assert_eq!(store.notify(json!({"event":"finished","runId":"run_1","title":"Rulare încheiată","body":"Agentul a terminat."}), Vec::new()).await["sent"], json!(0));
        store.register("dev_0123456789abcdef", TOKEN, "ios").await.unwrap();
        assert!(resolve_push_tokens_path(&registry).is_file());
        assert_eq!(store.revoke("dev_0123456789abcdef").await, Ok(true));
        assert_eq!(store.revoke("dev_0123456789abcdef").await, Ok(false));
    }
}
