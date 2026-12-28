//! Require every referenced declaration to resolve even in a non-test build.
//! Do not assemble the schema or the export map on a production request.
use crate::http::{metadata, runs};
use serde_json::Value;

use crate::http::runs::message_contract::Message;

const fn route_byte(byte: u8) -> u8 {
    match byte {
        b'{' => b'[',
        b'}' => b']',
        other => other,
    }
}

const fn balanced(path: &str) -> bool {
    let bytes = path.as_bytes();
    let mut closing = 0u8;
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'{' || c == b'[' {
            if closing != 0 { return false; }
            closing = if c == b'{' { b'}' } else { b']' };
        } else if c == b'}' || c == b']' {
            if c != closing { return false; }
            closing = 0;
        }
        i += 1;
    }
    closing == 0
}

const fn matches_path(declared: &str, native: &str) -> bool {
    let (a, b) = (declared.as_bytes(), native.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if route_byte(a[i]) != route_byte(b[i]) {
            return false;
        }
        i += 1;
    }
    true
}

const fn check(messages: &[Message]) {
    let mut i = 0;
    while i < messages.len() {
        let message = &messages[i];
        assert!(balanced(message.path), "Unbalanced route placeholder");
        let _: fn() -> Value = message.export;
        let mut matches = 0;
        let mut r = 0;
        while r < super::ROUTES.len() {
            let route = &super::ROUTES[r];
            if matches_path(message.path, route.path) {
                let mut m = 0;
                while m < route.methods.len() {
                    let (method, action) = route.methods[m];
                    if super::same(message.method, method) && super::same(message.action, action) {
                        matches += 1;
                    }
                    m += 1;
                }
            }
            r += 1;
        }
        assert!(matches == 1, "Message declaration does not match exactly one native route");
        let mut j = 0;
        while j < i {
            assert!(!super::same(message.method, messages[j].method) ||
                !matches_path(message.path, messages[j].path), "Duplicate message declaration");
            j += 1;
        }
        i += 1;
    }
}

macro_rules! owners {
    (typed { $($name:literal => $typed:path),+ $(,)? }) => {
        const _: () = {
            let typed: [Message; 24] = [$($typed()),+];
            check(&typed);
        };

        #[cfg(test)]
        pub(super) fn declarations() -> Value {
            let mut messages = Value::Object(serde_json::Map::new());
            let ops = messages.as_object_mut().unwrap();
            $(
                assert!(ops.insert($name.to_owned(), ($typed().export)()).is_none(), "{}", $name);
            )+
            assert_eq!(ops.len(), 24);
            verify_routes(ops);
            messages
        }
    };
}

include!("message_owner_entries.rs");

#[cfg(test)]
fn verify_routes(ops: &serde_json::Map<String, Value>) {
    use crate::http::routes::route_for;
    use std::collections::BTreeSet;

    let contract: Value = serde_json::from_str(include_str!("../message_contract.json")).unwrap();
    let mut found = BTreeSet::new();
    for (id, op) in ops {
        let path = op["path"].as_str().unwrap().replace('[', "{").replace(']', "}");
        let native = path.replace('{', "[").replace('}', "]");
        let method = op["method"].as_str().unwrap();
        let action = op["action"].as_str().unwrap();
        assert!(found.insert((path.clone(), method)), "{id}");
        let route = route_for(&path).unwrap().definition;
        assert_eq!(route.path, native, "{id}");
        assert_eq!(route.methods.iter().filter(|(verb, _)| *verb == method).count(), 1, "{id}");
        assert!(route.methods.contains(&(method, action)), "{id}");
        let mut wire = op.clone();
        let policy = wire.as_object_mut().unwrap().remove("policy").unwrap();
        assert!(policy.is_object(), "{id}");
        wire["path"] = Value::String(path);
        if id == "live.stream" || id == "runs.events.detail" {
            // Renderer-only operations are checked above and in the native export.
            // They are outside the revision-2 window protocol.
            assert!(contract["operations"].get(id.as_str()).is_none(), "{id}");
            assert!(wire["querySchema"].is_object(), "{id}");
            let shape = if id == "live.stream" { "sse" } else { "response" };
            assert!(wire[shape].is_object(), "{id}");
        } else {
            assert_eq!(wire, contract["operations"][id], "{id}");
        }
    }
}
