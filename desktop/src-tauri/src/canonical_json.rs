//! Order-independent JSON for bytes that are hashed, MACed, compared byte for
//! byte, or used as a sort key.
//!
//! WHY THIS EXISTS. Since the FN lots joined the shell (codevalanche-projects,
//! codevalanche-conversations, codevalanche-voice, browser-runtime,
//! desktop/domains/*, ...), Cargo feature unification turns serde_json's
//! `preserve_order` on for the WHOLE shell: every `Map`/`Value` in this crate
//! (a `json!` literal, a `Value` parsed from bytes, a `Map` built by insert)
//! now keeps insertion order. 1.0.1 and every build before the lots kept keys
//! sorted, and so does any helper built in a workspace without
//! `preserve_order`. The lots need insertion order (Node key-order parity in
//! their HTTP answers), so the feature stays on; bytes that must not depend on
//! which crates happen to be linked go through [`sorted`] instead. Its output
//! is identical in both modes and identical to what the sorted build emitted.
//! Structs serialize in field order in both modes and need none of this,
//! unless they carry a `Value`/`Map` field.
//!
//! `tests::this_build_keeps_insertion_order` pins the unification itself, so a
//! change in either direction is noticed.

use serde_json::{Map, Value};

/// A copy of `value` whose objects list their keys in sorted (byte) order at
/// every depth, exactly as a `BTreeMap`-backed `Map` holds them. Array order
/// is data and is kept.
pub(crate) fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys = map.keys().collect::<Vec<_>>();
            keys.sort_unstable();
            let mut out = Map::new();
            for key in keys {
                out.insert(key.clone(), sorted(&map[key]));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        other => other.clone(),
    }
}

/// Compact JSON text of [`sorted`]: the text a sorted-map build produced for
/// the same value.
pub(crate) fn sorted_string(value: &Value) -> String {
    sorted(value).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::authorities::update::UpdateAuthorityImpl;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    /// Documents the feature unification, not a wish: the FN lots enable
    /// serde_json `preserve_order`, so this shell build emits `json!` keys in
    /// insertion order. If this fails, the unification changed (a lot dropped
    /// the feature, or the shell stopped linking them): re-check every caller
    /// of [`sorted`] / [`sorted_string`] and the audit that introduced them, and
    /// update this pin. Anything hashed, signed or compared byte for byte must
    /// go through [`sorted`], never through a raw `Value` serialization.
    #[test]
    fn this_build_keeps_insertion_order() {
        assert_eq!(json!({"b":1,"a":2}).to_string(), r#"{"b":1,"a":2}"#);
        let parsed: Value = serde_json::from_str(r#"{"z":0,"m":{"y":1,"x":2}}"#).unwrap();
        assert_eq!(parsed.to_string(), r#"{"z":0,"m":{"y":1,"x":2}}"#);
    }

    #[test]
    fn sorted_orders_keys_at_every_depth_and_keeps_array_order() {
        let value = json!({"b":[{"d":1,"c":2},3,"x"],"a":{"z":null,"Z":true,"aa":{"y":1,"x":0}}});
        assert_eq!(
            sorted_string(&value),
            r#"{"a":{"Z":true,"aa":{"x":0,"y":1},"z":null},"b":[{"c":2,"d":1},3,"x"]}"#
        );
        // Same value built in another order: same bytes.
        let reordered = json!({"a":{"aa":{"x":0,"y":1},"z":null,"Z":true},"b":[{"c":2,"d":1},3,"x"]});
        assert_eq!(sorted_string(&reordered), sorted_string(&value));
        assert_eq!(sorted(&value), value, "equality of values never depended on order");
    }

    /// `UpdateAuthorityImpl::fingerprint` hashes `{version, rollback, snapshot}`.
    /// Pinned against the sorted text a sorted-map build hashed:
    /// `{"rollback":false,"snapshot":{"activeTaskCount":1,"claims":[{"kind":
    /// "agent_run","ownerId":"renderer:studio","workId":"run-1"}],"kinds":
    /// ["agent_run"],"owners":["renderer:studio"]},"version":"0.2.0"}`.
    #[test]
    fn update_fingerprint_hashes_the_sorted_form() {
        let snapshot = json!({
            "owners": ["renderer:studio"],
            "kinds": ["agent_run"],
            "claims": [{"workId": "run-1", "ownerId": "renderer:studio", "kind": "agent_run"}],
            "activeTaskCount": 1,
        });
        let text = concat!(
            r#"{"rollback":false,"snapshot":{"activeTaskCount":1,"claims":[{"kind":"agent_run","#,
            r#""ownerId":"renderer:studio","workId":"run-1"}],"kinds":["agent_run"],"#,
            r#""owners":["renderer:studio"]},"version":"0.2.0"}"#
        );
        let expected = format!("{:x}", Sha256::digest(text.as_bytes()));
        assert_eq!(
            expected,
            "2667acfc4ccd5e1cfaddaba56ad250c1c0b61babdca08cbdbac07430eccfe1ef"
        );
        assert_eq!(UpdateAuthorityImpl::fingerprint("0.2.0", false, &snapshot), expected);
        let reordered = json!({
            "activeTaskCount": 1,
            "claims": [{"kind": "agent_run", "ownerId": "renderer:studio", "workId": "run-1"}],
            "kinds": ["agent_run"],
            "owners": ["renderer:studio"],
        });
        assert_eq!(UpdateAuthorityImpl::fingerprint("0.2.0", false, &reordered), expected);
    }

    /// The activity snapshot orders its claims by their JSON text. A sorted-map
    /// build's text starts at `kind`; a raw insertion-order text would start at
    /// `ownerId` and reorder the claims (and the fingerprint over them).
    #[test]
    fn claims_sort_by_their_sorted_text_as_before() {
        let renderer = json!({"ownerId": "renderer:studio", "kind": "automation_run", "workId": "w"});
        let backend = json!({"ownerId": "backend:native", "kind": "agent_run", "workId": "w"});
        let mut claims = vec![renderer.clone(), backend.clone()];
        claims.sort_by_key(sorted_string);
        assert_eq!(claims, vec![backend.clone(), renderer.clone()]);
        let mut claims = vec![backend.clone(), renderer.clone()];
        claims.sort_by_key(sorted_string);
        assert_eq!(claims, vec![backend, renderer]);
    }
}
