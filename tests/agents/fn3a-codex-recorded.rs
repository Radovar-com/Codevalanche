//! Answers of the TypeScript Codex adapter for fixed inputs, recorded before
//! that code was removed (frozen; nothing regenerates them).
use serde_json::Value;

pub fn expected(name: &str, input: &Value) -> Value {
    // The file cuts its invented key so that no key-shaped text is stored.
    let text = include_str!("../fixtures/codex-adapter-recorded.json").replace("{{+}}", "");
    let all: Value = serde_json::from_str(&text).unwrap();
    let recorded = &all[name];
    assert_eq!(&recorded["input"], input, "{name}: the recorded answers belong to another input");
    recorded["expected"].clone()
}
