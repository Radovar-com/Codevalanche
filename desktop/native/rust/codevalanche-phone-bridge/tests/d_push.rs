//! Port of desktop/bridge/__tests__/push-notify.test.mjs (sender, message,
//! token store). The bridge push-token ROUTE test belongs to the listener part.
//! No network: a fake Expo endpoint on 127.0.0.1.

use codevalanche_phone_bridge::push::*;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TOKEN_A: &str = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]";
const TOKEN_B: &str = "ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]";

type Handler = Arc<dyn Fn(Value) -> Option<(u16, String)> + Send + Sync>;

/// Minimal HTTP/1.1 server: `None` from the handler = never answer (stall).
async fn fake_expo(handler: Handler) -> (String, Arc<Mutex<Vec<Value>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/--/api/v2/push/send", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { break };
            let handler = handler.clone();
            let log = log.clone();
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 65536];
                let (head_end, length) = loop {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buffer.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buffer[..i]).to_lowercase();
                        let length = head.lines().find_map(|l| l.strip_prefix("content-length:")).map(|v| v.trim().parse::<usize>().unwrap()).unwrap_or(0);
                        break (i + 4, length);
                    }
                };
                while buffer.len() < head_end + length {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buffer.extend_from_slice(&chunk[..n]);
                }
                let body: Value = serde_json::from_slice(&buffer[head_end..head_end + length]).unwrap_or(Value::Null);
                log.lock().unwrap().push(body.clone());
                match handler(body) {
                    Some((status, text)) => {
                        let response = format!("HTTP/1.1 {status} OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len());
                        let _ = socket.write_all(response.as_bytes()).await;
                    }
                    None => tokio::time::sleep(Duration::from_secs(60)).await,
                }
            });
        }
    });
    (url, seen)
}

#[tokio::test]
async fn a_stalled_push_request_returns_a_failure_within_its_bounded_timeout() {
    let (url, _) = fake_expo(Arc::new(|_| None)).await;
    let sender = ExpoPushSender::new(&url, None, Duration::from_millis(50));
    let started = Instant::now();
    let message = build_push_message(&json!({"event": "failure", "runId": "run_1", "title": "Titlu", "body": "Text"})).unwrap();
    assert_eq!(sender.send(&[TOKEN_A.to_string()], &message).await, PushOutcome { accepted: 0, failed: 1, dead: vec![] });
    assert!(started.elapsed() < Duration::from_secs(3), "a stalled network must not hold delivery indefinitely");
}

#[tokio::test]
async fn the_store_keeps_one_token_per_device_prunes_dead_ones_and_writes_an_owner_only_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("push-tokens.json");
    let store = PushTokenStore::with_clock(&path, Box::new(|| 42));
    assert_eq!(store.register("dev_a", TOKEN_A, "ios").await, Ok(()));
    assert_eq!(store.register("dev_b", TOKEN_B, "android").await, Ok(()));
    assert_eq!(store.register("dev_a", TOKEN_B, "ios").await, Ok(()), "re-registration replaces");
    assert!(store.register("dev_c", "not-a-token", "ios").await.is_err());
    assert!(store.register("dev_c", TOKEN_A, "web").await.is_err());
    let rows = store.list().await.unwrap();
    assert_eq!(rows.iter().map(|r| (r.device_id.as_str(), r.token.as_str())).collect::<Vec<_>>(), vec![("dev_a", TOKEN_B), ("dev_b", TOKEN_B)]);
    assert_eq!(rows[0].updated_at, 42);
    assert_eq!(store.prune(&[TOKEN_B.to_string()]).await.unwrap(), 2);
    assert!(store.list().await.unwrap().is_empty());
    assert!(!store.revoke("dev_a").await.unwrap());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(raw["schema"], "codevalanche-mobile-bridge-push-tokens-v1");
}

/// A power cut in the middle of a save: the previous file is never rewritten in
/// place, and a file already cut short does not refuse every later token.
#[tokio::test]
async fn an_interrupted_save_never_ends_the_notifications_of_a_phone_that_registers_again() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("push-tokens.json");
    let store = PushTokenStore::with_clock(&path, Box::new(|| 42));
    store.register("dev_a", TOKEN_A, "ios").await.unwrap();
    let before = std::fs::read(&path).unwrap();
    std::fs::write(&path, &before[..before.len() / 2]).unwrap();
    assert!(store.list().await.is_err(), "a cut file is not an empty list");
    assert_eq!(store.register("dev_a", TOKEN_A, "ios").await, Ok(()));
    let rows = store.list().await.unwrap();
    assert_eq!(rows.iter().map(|r| r.device_id.as_str()).collect::<Vec<_>>(), vec!["dev_a"]);
    #[cfg(unix)]
    {
        let whole = std::fs::read(&path).unwrap();
        let held = dir.path().join("held.json");
        std::fs::hard_link(&path, &held).unwrap();
        store.register("dev_b", TOKEN_B, "android").await.unwrap();
        assert_eq!(std::fs::read(&held).unwrap(), whole, "the previous file was rewritten in place");
    }
}

#[tokio::test]
async fn a_node_written_token_file_stays_readable_and_is_rewritten_in_the_same_format() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("push-tokens.json");
    // JSON.stringify({schema,tokens},null,2) as the Node store wrote it.
    let node = format!("{{\n  \"schema\": \"codevalanche-mobile-bridge-push-tokens-v1\",\n  \"tokens\": {{\n    \"dev_z\": {{\n      \"token\": \"{TOKEN_A}\",\n      \"platform\": \"android\",\n      \"updatedAt\": 1765000000000\n    }},\n    \"dev_bad\": {{\n      \"token\": \"nope\",\n      \"platform\": \"ios\",\n      \"updatedAt\": 1\n    }}\n  }}\n}}");
    std::fs::write(&path, &node).unwrap();
    let store = PushTokenStore::with_clock(&path, Box::new(|| 7));
    let rows = store.list().await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].device_id.as_str(), rows[0].updated_at), ("dev_z", 1_765_000_000_000));
    assert!(store.revoke("dev_none").await.is_ok());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), node, "nothing removed: file untouched");
    store.register("dev_y", TOKEN_B, "ios").await.unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.starts_with("{\n  \"schema\": \"codevalanche-mobile-bridge-push-tokens-v1\",\n  \"tokens\": {\n    \"dev_z\": {"), "{text}");
    assert!(!format!("{rows:?}").contains("aaaa"), "Debug never prints a token");
}

#[test]
fn a_push_carries_generic_copy_and_the_phones_tap_payload_only() {
    let built = build_push_message(&json!({"event": "approval", "runId": "run_1", "workspaceId": "ws_1", "conversationId": "cwc_1", "approvalId": "ap_1", "title": "Aprobare necesară", "body": "O rulare așteaptă decizia ta."})).unwrap();
    assert_eq!(built.data, json!({"schema": "creator.notification.v1", "categoryId": "approval-needed", "runId": "cwc_1", "approvalId": "ap_1"}));
    assert_eq!((built.title.as_str(), built.body.as_str()), ("Aprobare necesară", "O rulare așteaptă decizia ta."));
    assert_eq!(built.priority, "high");
    assert_eq!(build_push_message(&json!({"event": "finished", "runId": "run_9", "title": "Aprobare necesară", "body": "O rulare așteaptă decizia ta."})).unwrap().data, json!({"schema": "creator.notification.v1", "categoryId": "run-finished", "runId": "run_9"}));
    assert_eq!(build_push_message(&json!({"event": "failure"})), Err("push_session_missing".into()));
    assert!(build_push_message(&json!({"event": "opened"})).is_err());
    assert_eq!(build_push_message(&json!({"event": "finished", "runId": "C:\\Data\\secret.txt"})), Err("push_runId_invalid".into()));
    let with_prompt = build_push_message(&json!({"event": "finished", "runId": "run_9", "prompt": "rm -rf", "title": "Aprobare necesară", "body": "O rulare așteaptă decizia ta."})).unwrap();
    assert!(with_prompt.data.get("prompt").is_none());
    // Wire shape: sound is present as null on a non-waiting event.
    let wire = serde_json::to_value(&with_prompt).unwrap();
    assert_eq!(wire["sound"], Value::Null);
    assert_eq!(wire["channelId"], "runs");
}

#[test]
fn issue_92_a_question_is_its_own_notification_and_localized_copy_replaces_the_english_fallback() {
    let q = build_push_message(&json!({"event": "question", "runId": "run_1", "conversationId": "cwc_1", "title": "Agentul are o întrebare", "body": "Deschide Codevalanche ca să răspunzi."})).unwrap();
    assert_eq!(q.data, json!({"schema": "creator.notification.v1", "categoryId": "question-asked", "runId": "cwc_1"}));
    assert_eq!(q.title, "Agentul are o întrebare");
    assert_eq!(q.body, "Deschide Codevalanche ca să răspunzi.");
    assert_eq!((q.sound, q.priority, q.channel_id), (Some("default"), "high", "approvals"));
    // No English stand-in: a push without the desktop's localized copy is refused.
    assert_eq!(build_push_message(&json!({"event": "question", "runId": "run_1"})), Err("push_copy_missing".into()));
    assert_eq!(build_push_message(&json!({"event": "question", "runId": "run_1", "title": "Agentul are o întrebare"})), Err("push_copy_missing".into()));
    for copy in [json!({"title": ""}), json!({"title": "x".repeat(121)}), json!({"body": "x".repeat(241)}), json!({"title": "line\nbreak"}), json!({"body": 7})] {
        let mut params = json!({"event": "finished", "runId": "run_1"});
        for (k, v) in copy.as_object().unwrap() {
            params[k] = v.clone();
        }
        assert_eq!(build_push_message(&params), Err("push_copy_invalid".into()), "{copy}");
    }
}

#[tokio::test]
async fn the_sender_batches_by_100_counts_tickets_and_reports_dead_tokens_without_throwing() {
    let (url, seen) = fake_expo(Arc::new(|body: Value| {
        let tickets: Vec<Value> = body
            .as_array()
            .unwrap()
            .iter()
            .map(|m| if m["to"] == TOKEN_B { json!({"status": "error", "details": {"error": "DeviceNotRegistered"}}) } else { json!({"status": "ok"}) })
            .collect();
        Some((200, json!({ "data": tickets }).to_string()))
    }))
    .await;
    let sender = ExpoPushSender::new(&url, None, Duration::from_secs(5));
    let mut tokens: Vec<String> = (0..150).map(|i| format!("ExponentPushToken[t{i}]")).collect();
    tokens.push(TOKEN_B.into());
    let message = build_push_message(&json!({"event": "finished", "runId": "run_1", "title": "Titlu", "body": "Text"})).unwrap();
    let outcome = sender.send(&tokens, &message).await;
    let batches: Vec<usize> = seen.lock().unwrap().iter().map(|b| b.as_array().unwrap().len()).collect();
    assert_eq!(batches, vec![100, 51]);
    assert_eq!(outcome, PushOutcome { accepted: 150, failed: 1, dead: vec![TOKEN_B.into()] });
    let first = &seen.lock().unwrap()[0][0];
    assert_eq!(first["to"], "ExponentPushToken[t0]");
    assert_eq!(first["data"]["categoryId"], "run-finished");

    let down = ExpoPushSender::new("http://127.0.0.1:9/unreachable", None, Duration::from_secs(2));
    assert_eq!(down.send(&[TOKEN_A.into()], &message).await, PushOutcome { accepted: 0, failed: 1, dead: vec![] });
}

#[tokio::test]
async fn notify_phones_sends_to_every_token_and_prunes_the_dead_ones() {
    let (url, _) = fake_expo(Arc::new(|body: Value| {
        let tickets: Vec<Value> = body.as_array().unwrap().iter().map(|m| if m["to"] == TOKEN_B { json!({"status": "error", "details": {"error": "DeviceNotRegistered"}}) } else { json!({"status": "ok"}) }).collect();
        Some((200, json!({ "data": tickets }).to_string()))
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let store = PushTokenStore::new(resolve_push_tokens_path(&dir.path().join("devices.json")));
    store.register("dev_a", TOKEN_A, "ios").await.unwrap();
    store.register("dev_b", TOKEN_B, "android").await.unwrap();
    let sender = ExpoPushSender::new(&url, None, Duration::from_secs(5));
    let paired = ["dev_a".to_string(), "dev_b".to_string()];
    let result = notify_phones(Some(&store), &sender, &json!({"event": "approval", "conversationId": "cwc_1", "approvalId": "ap_1", "title": "Aprobare necesară", "body": "O rulare așteaptă decizia ta."}), &paired).await;
    assert_eq!(result, json!({"ok": true, "sent": 1, "failed": 1, "devices": 2}));
    assert_eq!(store.list().await.unwrap().len(), 1);
    assert_eq!(notify_phones(None, &sender, &json!({"event": "approval"}), &paired).await["error"], "push_token_store_unavailable");
    assert_eq!(notify_phones(Some(&store), &sender, &json!({"event": "approval"}), &paired).await["error"], "push_session_missing");
}

/// A phone paired again keeps its token while the old pairing is still listed.
#[tokio::test]
async fn a_phone_listed_twice_with_one_token_buzzes_once() {
    let (url, seen) = fake_expo(Arc::new(|body: Value| {
        let tickets: Vec<Value> = body.as_array().unwrap().iter().map(|_| json!({"status": "ok"})).collect();
        Some((200, json!({ "data": tickets }).to_string()))
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let store = PushTokenStore::new(resolve_push_tokens_path(&dir.path().join("devices.json")));
    store.register("dev_old", TOKEN_A, "ios").await.unwrap();
    store.register("dev_new", TOKEN_A, "ios").await.unwrap();
    let sender = ExpoPushSender::new(&url, None, Duration::from_secs(5));
    let paired = ["dev_old".to_string(), "dev_new".to_string()];
    let result = notify_phones(Some(&store), &sender, &json!({"event": "finished", "conversationId": "cwc_1", "title": "Rulare încheiată", "body": "Agentul a terminat."}), &paired).await;
    assert_eq!(result["sent"], 1, "{result}");
    assert_eq!(seen.lock().unwrap().iter().filter_map(Value::as_array).map(Vec::len).sum::<usize>(), 1);
}

/// A removed phone whose token is still on disk hears nothing more; the phones
/// that are still paired do.
#[tokio::test]
async fn a_token_left_by_a_removed_phone_is_never_sent_to() {
    let (url, seen) = fake_expo(Arc::new(|body: Value| {
        let tickets: Vec<Value> = body.as_array().unwrap().iter().map(|_| json!({"status": "ok"})).collect();
        Some((200, json!({ "data": tickets }).to_string()))
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let store = PushTokenStore::new(resolve_push_tokens_path(&dir.path().join("devices.json")));
    store.register("dev_removed", TOKEN_A, "ios").await.unwrap();
    store.register("dev_paired", TOKEN_B, "android").await.unwrap();
    let sender = ExpoPushSender::new(&url, None, Duration::from_secs(5));
    let params = json!({"event": "finished", "conversationId": "cwc_1", "title": "Titlu", "body": "Text"});
    let result = notify_phones(Some(&store), &sender, &params, &["dev_paired".to_string()]).await;
    assert_eq!(result, json!({"ok": true, "sent": 1, "failed": 0, "devices": 1}));
    let sent = serde_json::to_string(&*seen.lock().unwrap()).unwrap();
    assert!(sent.contains(TOKEN_B) && !sent.contains(TOKEN_A), "{sent}");
    assert_eq!(notify_phones(Some(&store), &sender, &params, &[]).await["devices"], 0);
}

#[test]
fn every_push_names_its_session_and_only_an_approval_carries_the_approval_id() {
    assert_eq!(build_push_message(&json!({"event": "approval"})), Err("push_session_missing".into()));
    for event in ["question", "finished", "failure"] {
        let built = build_push_message(&json!({"event": event, "conversationId": "cwc_1", "approvalId": "ap_1", "title": "Titlu", "body": "Text"})).unwrap();
        assert_eq!(built.data["runId"], "cwc_1");
        assert!(built.data.get("approvalId").is_none(), "{event}");
    }
    assert_eq!(build_push_message(&json!({"event": "approval", "conversationId": "cwc_1", "approvalId": "ap_1", "title": "Titlu", "body": "Text"})).unwrap().data["approvalId"], "ap_1");
}

#[test]
fn expo_token_shape_matches_the_contract_pattern() {
    assert!(is_expo_push_token(TOKEN_A));
    assert!(is_expo_push_token("ExpoPushToken[x]"));
    assert!(!is_expo_push_token("ExpoPushToken[]"));
    assert!(!is_expo_push_token(&format!("ExpoPushToken[{}]", "a".repeat(181))));
    assert!(!is_expo_push_token("ExponentPushToken[a b]"));
}
