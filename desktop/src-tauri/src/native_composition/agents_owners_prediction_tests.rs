//! The prediction owner reads exactly what `composerPredictionService`'s
//! defaults read, and its engine calls carry only `engine.lock`'s token.
use super::*;
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    time::Duration,
};

fn values(profile: &Path) -> BTreeMap<String, String> {
    BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into_owned())])
}
fn ctx() -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: PathBuf::from("/"),
            profile_dir: PathBuf::from("/"),
            home_dir: PathBuf::from("/"),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            now: String::new(),
            authorization: None,
        },
        request_id: "r".into(),
        now: String::new(),
    }
}
fn lock(token: &str, port: u16) -> Value {
    json!({"pid":1,"port":port,"token":token,"startedAt":"s","engineName":"node-llama-cpp","script":"x","generation":2,"processStartedAtMs":3,"executable":"e","executableIdentity":"i"})
}

#[test]
fn port_follows_number_and_the_legacy_spelling() {
    let port = |pairs: &[(&str, &str)]| engine_port(&pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect());
    assert_eq!(port(&[]), 11540);
    assert_eq!(port(&[("CODEVALANCHE_MANAGED_ENGINE_PORT", " 11600 ")]), 11600);
    assert_eq!(port(&[("CODEVALANCHE_MANAGED_ENGINE_PORT", "0x2d")]), 45);
    assert_eq!(port(&[("CODEVALANCHE_MANAGED_ENGINE_PORT", "1e3")]), 1000);
    assert_eq!(port(&[("CODEVALANCHE_MANAGED_ENGINE_PORT", "80.0")]), 80);
    for refused in ["0", "65536", "80.5", "abc", "-1", "Infinity"] {
        assert_eq!(port(&[("CODEVALANCHE_MANAGED_ENGINE_PORT", refused)]), 11540, "{refused}");
    }
    assert_eq!(port(&[("CODEVALANCHE_MANAGED_ENGINE_PORT", "  "), ("CREATOR_MANAGED_ENGINE_PORT", "12000")]), 12000);
}

#[test]
fn lock_token_needs_every_field_well_typed() {
    let temp = tempfile::tempdir().unwrap();
    assert_eq!(lock_token(temp.path()), None);
    std::fs::write(temp.path().join("engine.lock"), lock("secret", 1).to_string()).unwrap();
    assert_eq!(lock_token(temp.path()).as_deref(), Some("secret"));
    for broken in [json!({"token":"secret"}), lock("", 1), { let mut v = lock("s", 1); v["pid"] = json!(1.5); v }, { let mut v = lock("s", 1); v["script"] = json!(1); v }] {
        std::fs::write(temp.path().join("engine.lock"), broken.to_string()).unwrap();
        assert_eq!(lock_token(temp.path()), None, "{broken}");
    }
    let mut bom = vec![0xef, 0xbb, 0xbf];
    bom.extend(lock("secret", 1).to_string().into_bytes());
    std::fs::write(temp.path().join("engine.lock"), bom).unwrap();
    assert_eq!(lock_token(temp.path()), None, "JSON.parse refuses a BOM");
}

#[test]
fn preference_is_false_unless_the_settings_file_reads() {
    let temp = tempfile::tempdir().unwrap();
    let owner = prediction_owner(&values(temp.path())).unwrap();
    assert_eq!(owner.preference(&ctx()).unwrap(), Some(false), "missing file");
    let settings = temp.path().join("settings.json");
    std::fs::write(&settings, "{not json").unwrap();
    assert_eq!(owner.preference(&ctx()).unwrap(), Some(false), "invalid file");
    let document = |choice: Value| {
        let mut value = settings::default_settings();
        value["composer"]["nextMessageSuggestion"] = choice;
        value.to_string()
    };
    std::fs::write(&settings, document(json!(true))).unwrap();
    assert_eq!(owner.preference(&ctx()).unwrap(), Some(true));
    std::fs::write(&settings, document(json!(false))).unwrap();
    assert_eq!(owner.preference(&ctx()).unwrap(), Some(false));
    std::fs::write(&settings, document(Value::Null)).unwrap();
    assert_eq!(owner.preference(&ctx()).unwrap(), None);
    assert!(owner.installed_tags(&ctx()).unwrap().is_empty());
    assert!(owner.engine(&ctx()).unwrap().is_none(), "no lock, no engine");
    assert!(prediction_owner(&BTreeMap::new()).is_none());
}

/// A one-request-per-connection engine that answers only with the token. A
/// connection that carries an identity challenge is answered with the proof of
/// `key` (none when the engine holds no key: an impostor) and does not use up
/// one of `answers`. The result lists every request line it saw and whether
/// any request carried the token.
fn engine(token: &'static str, answers: Vec<Value>, key: Option<&'static str>) -> (u16, std::thread::JoinHandle<(Vec<String>, bool)>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(false).unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut token_seen = false;
        let mut answers = answers.into_iter();
        let deadline = Instant::now() + Duration::from_millis(2_500);
        listener.set_nonblocking(true).unwrap();
        loop {
            if Instant::now() > deadline {
                break;
            }
            let Ok((stream, _)) = listener.accept() else {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            let mut length = 0;
            let mut authorized = false;
            let mut challenge = None;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let lower = line.to_ascii_lowercase();
                if let Some(value) = lower.strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix(&format!("{}:", proof::CHALLENGE_HEADER)) {
                    challenge = Some(value.trim().to_owned());
                }
                authorized |= lower.trim_end() == format!("{TOKEN_HEADER}: {token}");
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            token_seen |= authorized;
            let mut stream = stream;
            if let Some(challenge) = challenge {
                let proof_line = key.map(|key| format!("{}: {}\r\n", proof::PROOF_HEADER, proof::proof(key, &challenge))).unwrap_or_default();
                let refusal = r#"{"error":"engine_unauthorized"}"#;
                write!(stream, "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\n{proof_line}content-length: {}\r\nconnection: close\r\n\r\n{refusal}", refusal.len()).unwrap();
                continue;
            }
            let mut body = vec![0; length];
            std::io::Read::read_exact(&mut reader, &mut body).unwrap();
            seen.push(format!("{} {}", head.lines().next().unwrap(), String::from_utf8_lossy(&body)));
            let answer = answers.next().unwrap_or(Value::Null);
            let (status, text) = if authorized { ("200 OK", answer.to_string()) } else { ("401 Unauthorized", "{}".into()) };
            write!(stream, "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len()).unwrap();
            if answers.len() == 0 {
                break;
            }
        }
        (seen, token_seen)
    });
    (port, handle)
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";

#[test]
fn ready_engine_answers_through_the_service() {
    let temp = tempfile::tempdir().unwrap();
    let (port, handle) = engine("secret", vec![
        json!({"readyOnlyPrediction":true,"runtime":{"status":"ready","modelReady":true,"modelLoaded":true,"activeRequests":0,"tag":"m:q4"}}),
        json!({"choices":[{"message":{"content":"run_tests"}}]}),
    ], Some(KEY));
    proof::register_key(port, KEY);
    std::fs::create_dir_all(temp.path().join("codevalanche-engine")).unwrap();
    std::fs::write(temp.path().join("codevalanche-engine/engine.lock"), lock("secret", port).to_string()).unwrap();
    let mut env = values(temp.path());
    env.insert("CODEVALANCHE_MANAGED_ENGINE_PORT".into(), port.to_string());
    let owner = prediction_owner(&env).unwrap();
    let engine = owner.engine(&ctx()).unwrap().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    let stop = AtomicBool::new(false);
    let status = engine.status(&stop, deadline).unwrap();
    assert_eq!(status["runtime"]["tag"], "m:q4");
    let answer = engine.infer_ready(&json!({"model":"m:q4"}), &stop, deadline).unwrap();
    assert_eq!(answer["choices"][0]["message"]["content"], "run_tests");
    let (seen, _) = handle.join().unwrap();
    assert!(seen[0].starts_with("GET /api/runtime/status HTTP/1.1"), "{seen:?}");
    assert!(seen[1].starts_with("POST /v1/chat/completions HTTP/1.1") && seen[1].ends_with(r#"{"model":"m:q4"}"#), "{seen:?}");
    // A refused or expired call is an error, which the service turns into
    // the rule's answer or `null` exactly as Node's catch does.
    assert!(engine.status(&stop, Instant::now()).is_err());
}

/// A program that took the engine's port holds no key: whatever it answers, it
/// is never sent the engine token. The same for a port this app started no
/// engine on (no key registered at all).
#[test]
fn an_impostor_on_the_port_never_receives_the_token() {
    for (label, impostor_key, registered) in [("wrong key", Some("z".repeat(48)), true), ("no proof", None, true), ("no key registered", None, false)] {
        let temp = tempfile::tempdir().unwrap();
        // The impostor even copies the engine's 401 shape.
        let impostor_key: Option<&'static str> = impostor_key.map(|key| &*Box::leak(key.into_boxed_str()));
        let (port, handle) = engine("secret", vec![json!({"readyOnlyPrediction":true})], impostor_key);
        if registered {
            proof::register_key(port, KEY);
        }
        std::fs::create_dir_all(temp.path().join("codevalanche-engine")).unwrap();
        std::fs::write(temp.path().join("codevalanche-engine/engine.lock"), lock("secret", port).to_string()).unwrap();
        let mut env = values(temp.path());
        env.insert("CODEVALANCHE_MANAGED_ENGINE_PORT".into(), port.to_string());
        let engine = prediction_owner(&env).unwrap().engine(&ctx()).unwrap().unwrap();
        let stop = AtomicBool::new(false);
        let deadline = Instant::now() + Duration::from_secs(3);
        assert!(engine.status(&stop, deadline).is_err(), "{label}");
        assert!(engine.infer_ready(&json!({"model":"m"}), &stop, deadline).is_err(), "{label}");
        // Let the impostor's listener time out without a real request.
        drop(engine);
        let (seen, token_seen) = handle.join().unwrap();
        assert!(!token_seen, "{label}: the token reached the impostor");
        assert!(seen.is_empty(), "{label}: a request reached the impostor: {seen:?}");
    }
}

#[test]
fn service_wire_shapes_without_installed_models() {
    let temp = tempfile::tempdir().unwrap();
    let service = prediction(&values(temp.path())).unwrap();
    let stop = || Arc::new(AtomicBool::new(false));
    let get = service.handle(&ctx(), "GET", None, None, stop());
    assert_eq!((get.status, get.headers.get("cache-control").map(String::as_str)), (200, Some("no-store")));
    assert_eq!(get.body, json!({"installed":false,"enabled":false}));
    let facts = br#"{"tests":"failed","changed":true,"failed":false}"#;
    let post = service.handle(&ctx(), "POST", Some("application/json"), Some(facts), stop());
    assert_eq!(post.body, json!({"action":null}));
    assert_eq!(service.handle(&ctx(), "POST", Some("text/plain"), Some(facts), stop()).status, 415);
    assert_eq!(service.handle(&ctx(), "POST", Some("application/json"), Some(&[b' '; 513][..]), stop()).status, 413);
    assert_eq!(service.handle(&ctx(), "POST", Some("application/json"), None, stop()).status, 400);
}
