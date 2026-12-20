//! Generated-input properties for the settings document.
//!
//! Start from the real defaults, apply random edits (replace any value with an odd
//! leaf, drop keys, add unknown keys), serialise, and check what must hold for every
//! document the parser accepts. The hand-written contract tests check the cases we
//! thought of; these check the ones we did not.

use codevalanche_settings_domain::{
    default_settings, export_settings, merge_settings, parse_settings, revision,
    validate_settings,
};
use proptest::prelude::*;
use serde_json::{Map, Value, json};

fn leaf() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        any::<i64>().prop_map(|n| json!(n)),
        prop_oneof![
            Just(-0.0f64),
            Just(0.5),
            Just(1e300),
            Just(-1e-300),
            Just(9_007_199_254_740_993.0)
        ]
        .prop_map(|n| json!(n)),
        Just(json!(u64::MAX)),
        Just(json!("")),
        Just(json!(" ")),
        Just(json!("\u{0000}")),
        Just(json!("ă\u{0301}ș\u{FEFF}")),
        Just(json!("x".repeat(5000))),
        Just(json!("data:image/png;base64,AAAA")),
        Just(json!("sk-ant-0123456789abcdef0123456789abcdef")),
        "[ -~]{0,12}".prop_map(Value::String),
        any::<String>().prop_map(Value::String),
        Just(json!([])),
        Just(json!({})),
        Just(json!([1, "a", null])),
    ]
}

#[derive(Debug, Clone)]
enum Edit {
    Replace(Vec<usize>, Value),
    Remove(Vec<usize>),
    AddUnknown(Vec<usize>, String, Value),
}

fn edit() -> impl Strategy<Value = Edit> {
    let path = prop::collection::vec(any::<usize>(), 1..4);
    prop_oneof![
        4 => (path.clone(), leaf()).prop_map(|(p, v)| Edit::Replace(p, v)),
        1 => path.clone().prop_map(Edit::Remove),
        1 => (path, "[a-zA-Z_]{1,8}", leaf()).prop_map(|(p, k, v)| Edit::AddUnknown(p, k, v)),
    ]
}

/// Walk `path` (each index picks a child modulo the child count) and apply `f` to
/// the container reached, with the chosen key/index.
fn apply(doc: &mut Value, path: &[usize], edit: &Edit) {
    let (head, rest) = match path.split_first() {
        Some(split) => split,
        None => return,
    };
    match doc {
        Value::Object(map) if !map.is_empty() => {
            let key = map.keys().nth(head % map.len()).cloned().unwrap_or_default();
            if rest.is_empty() || !map[&key].is_object() && !map[&key].is_array() {
                match edit {
                    Edit::Replace(_, v) => {
                        map.insert(key, v.clone());
                    }
                    Edit::Remove(_) => {
                        map.shift_remove(&key);
                    }
                    Edit::AddUnknown(_, k, v) => {
                        map.insert(k.clone(), v.clone());
                    }
                }
            } else if let Some(child) = map.get_mut(&key) {
                apply(child, rest, edit);
            }
        }
        Value::Array(items) if !items.is_empty() => {
            let index = head % items.len();
            if rest.is_empty() {
                match edit {
                    Edit::Replace(_, v) | Edit::AddUnknown(_, _, v) => items[index] = v.clone(),
                    Edit::Remove(_) => {
                        items.remove(index);
                    }
                }
            } else {
                apply(&mut items[index], rest, edit);
            }
        }
        _ => {}
    }
}

fn document() -> impl Strategy<Value = Value> {
    prop::collection::vec(edit(), 0..6).prop_map(|edits| {
        let mut doc = default_settings();
        for e in &edits {
            let path = match e {
                Edit::Replace(p, _) | Edit::Remove(p) | Edit::AddUnknown(p, _, _) => p.clone(),
            };
            apply(&mut doc, &path, e);
        }
        doc
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 3_000, ..ProptestConfig::default() })]

    /// Arbitrary text never panics the parser.
    #[test]
    fn parse_never_panics_on_text(raw in any::<String>()) {
        let _ = parse_settings(&raw);
    }

    /// Arbitrary JSON shapes (top-level array, scalars, nested junk) never panic.
    #[test]
    fn parse_never_panics_on_json(value in leaf(), wrap in 0u8..3) {
        let doc = match wrap { 0 => value, 1 => json!([value]), _ => json!({"x": value}) };
        let _ = parse_settings(&doc.to_string());
    }

    /// Whatever the parser accepts is valid, exports to a fixpoint (export → parse →
    /// export gives the same bytes and revision), and merging it with itself is a
    /// no-op on the exported form.
    #[test]
    fn accepted_documents_are_stable(doc in document()) {
        let raw = Value::Object(doc.as_object().cloned().unwrap_or_else(Map::new)).to_string();
        if let Ok(first) = parse_settings(&raw) {
            prop_assert!(validate_settings(&first.settings).is_ok(), "accepted but invalid");
            let exported = export_settings(&first.settings);
            let second = parse_settings(&exported);
            prop_assert!(second.is_ok(), "own export refused: {:?}", second.err());
            let second = second.unwrap();
            prop_assert_eq!(&export_settings(&second.settings), &exported, "input: {}", raw);
            prop_assert_eq!(revision(&second.settings), revision(&first.settings));
            // Self-merge must be accepted and settle after one pass. (One known,
            // deliberate difference: a stored file with no `defaultModelId` key gets
            // `"defaultModelId": null` from the merge, as the TypeScript owner does.)
            let merged = merge_settings(&first.settings, &first.settings);
            prop_assert!(merged.is_ok(), "self-merge refused: {:?}", merged.err());
            let merged = merged.unwrap();
            let again = merge_settings(&merged, &merged);
            prop_assert!(again.is_ok(), "second self-merge refused: {:?}", again.err());
            prop_assert_eq!(export_settings(&again.unwrap()), export_settings(&merged), "input: {}", raw);
            let mut expected = first.settings.clone();
            if let Some(map) = expected.as_object_mut() {
                map.entry("defaultModelId").or_insert(Value::Null);
            }
            prop_assert_eq!(export_settings(&merged), export_settings(&expected), "input: {}", raw);
        }
    }
}
