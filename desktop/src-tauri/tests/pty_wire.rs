//! Run with UPDATE_PTY_WIRE=1 to refresh the generator input. The default
//! invocation only compares the checked-in export with the actual serializers.
use codevalanche_desktop_shell::commands::{authorities::pty::wire, pty};
use serde_json::{json, Value};

#[test]
fn desktop_pty_wire_export() {
    let requests = pty::request_schemas();
    let replies = wire::schemas();
    for path in pty::PATHS {
        assert!(requests[*path].is_object());
        assert!(!replies["routes"][*path].as_array().unwrap().is_empty());
    }
    assert_eq!(requests.as_object().unwrap().len(), 9);
    assert_eq!(replies["routes"].as_object().unwrap().len(), 9);
    let contract = json!({"requests":requests, "replies":replies});
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("pty-wire.json");
    if std::env::var("UPDATE_PTY_WIRE").as_deref() == Ok("1") {
        std::fs::write(
            &path,
            format!("{}\n", serde_json::to_string_pretty(&contract).unwrap()),
        )
        .unwrap();
    }
    let saved: Value =
        serde_json::from_slice(&std::fs::read(path).expect("export with UPDATE_PTY_WIRE=1"))
            .unwrap();
    assert_eq!(saved, contract, "stale terminal wire export");
}

#[test]
fn desktop_pty_request_members() {
    let contracts = pty::request_schemas();
    let mut count = 0;
    for (path, input) in [
        (
            "pty.write",
            json!({"sessionId":"pty_1","data":"😀".repeat(32768)}),
        ),
        ("pty.close", json!({"sessionId":"pty_1"})),
        ("pty.interrupt", json!({"sessionId":"pty_1"})),
        (
            "pty.resize",
            json!({"sessionId":"pty_1","cols":0,"rows":1000}),
        ),
        (
            "pty.plan",
            json!({"workspaceRoot":"root","workspaceId":"w","cwd":"root","shell":"bash","cols":0,"rows":1}),
        ),
        (
            "pty.start",
            json!({"sessionId":"pty_1","approved":false,"cols":0,"rows":1}),
        ),
        (
            "pty.replay",
            json!({"sessionId":"pty_1","fromOffset":i64::MAX,"maxBytes":65536}),
        ),
    ] {
        let schema = &contracts[path];
        pty::validate_request(path, &input).unwrap();
        let fields = input.as_object().unwrap();
        assert_eq!(
            fields.len(),
            schema["properties"].as_object().unwrap().len()
        );
        for key in fields.keys().cloned().collect::<Vec<_>>() {
            assert!(schema["properties"][&key].is_object());
            let mut mutated = fields.clone();
            let original = mutated.remove(&key).unwrap();
            let required = schema["required"].as_array().unwrap().contains(&json!(key));
            let paired = schema["paired"]
                .as_array()
                .is_some_and(|pair| pair.contains(&json!(key)));
            assert_eq!(
                pty::validate_request(path, &json!(mutated)).is_err(),
                required || paired
            );
            mutated.insert("_unexpected".into(), original);
            assert!(pty::validate_request(path, &json!(mutated)).is_err());
            mutated.remove("_unexpected");
            mutated.insert(key, Value::Null);
            assert!(pty::validate_request(path, &json!(mutated)).is_err());
            count += 3;
        }
    }
    assert_eq!(count, 60);
    for path in ["pty.list", "pty.subscribe"] {
        pty::validate_request(path, &Value::Null).unwrap();
        assert!(pty::validate_request(path, &json!({})).is_err());
    }
}
