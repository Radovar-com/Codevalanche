use serde_json::{json, Value};
use std::cell::RefCell;

#[derive(Default)]
struct Trace {
    keys: Vec<&'static str>,
    change: Option<(usize, u8)>,
}
thread_local! { static ACTIVE: RefCell<Option<Trace>> = const { RefCell::new(None) }; }

pub(super) fn writing(key: &'static str) -> Option<u8> {
    ACTIVE.with_borrow_mut(|active| {
        let trace = active.as_mut()?;
        let i = trace.keys.len();
        trace.keys.push(key);
        trace
            .change
            .filter(|(target, _)| *target == i)
            .map(|(_, mode)| mode)
    })
}

pub(crate) fn status(original: u16) -> u16 {
    ACTIVE.with_borrow(|trace| {
        if trace.as_ref().and_then(|t| t.change) == Some((0, 3)) {
            599
        } else {
            original
        }
    })
}

// Compare at the actual route boundary. A status mutation leaves every
// other byte of the body and every cache flag in its original place.
pub(super) fn verify_status(writer: impl Fn() -> Value, expected: u16, key: &str) -> usize {
    let (mut original, before) = probe_plain(&writer, None);
    assert_eq!(original[key], expected);
    let (changed, after) = probe_plain(&writer, Some((0, 3)));
    assert_eq!(before, after);
    original[key] = json!(599);
    assert_eq!(changed, original);
    1
}

pub(super) fn accepts(schema: &Value, v: &Value) -> bool {
    if let Some(c) = schema.get("const") {
        return c == v;
    }
    if let Some(values) = schema["enum"].as_array() {
        return values.contains(v);
    }
    if let Some(choices) = schema["anyOf"].as_array() {
        return choices.iter().any(|s| accepts(s, v));
    }
    match schema["type"].as_str() {
        Some("string") => v.is_string(),
        Some("boolean") => v.is_boolean(),
        Some("integer") => v.is_u64(),
        Some("null") => v.is_null(),
        Some("array") => v.as_array().is_some_and(|items| {
            schema
                .get("items")
                .is_none_or(|s| items.iter().all(|value| accepts(s, value)))
        }),
        Some("object") => v.as_object().is_some_and(|obj| {
            schema["required"].as_array().is_none_or(|keys| {
                keys.iter()
                    .all(|key| obj.contains_key(key.as_str().unwrap()))
            }) && obj.iter().all(|(key, value)| {
                schema["properties"].get(key).map_or_else(
                    || schema["additionalProperties"] != false,
                    |s| accepts(s, value),
                )
            })
        }),
        _ => panic!("unexpected field schema {schema}"),
    }
}

fn probe_plain(
    writer: &impl Fn() -> Value,
    change: Option<(usize, u8)>,
) -> (Value, Vec<&'static str>) {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) {
            ACTIVE.take();
        }
    }
    assert!(ACTIVE
        .replace(Some(Trace {
            change,
            ..Trace::default()
        }))
        .is_none());
    let _reset = Clear;
    let value = writer();
    (value, ACTIVE.take().unwrap().keys)
}

pub(super) fn verify_message(
    name: &str,
    schema: fn() -> Value,
    writer: impl Fn() -> Value,
    count: usize,
) -> usize {
    let shape = schema();
    let (baseline, keys) = probe_plain(&writer, None);
    assert_eq!(keys.len(), count, "{name} {keys:?}");
    assert!(
        accepts(&shape, &baseline),
        "{name} invalid baseline {baseline}"
    );
    for (i, key) in keys.iter().enumerate() {
        for mode in 0..3 {
            let (changed, trace) = probe_plain(&writer, Some((i, mode)));
            assert_eq!(keys, trace);
            assert_eq!(shape, schema());
            assert_ne!(baseline, changed, "{name} {key} {mode} inactive");
            // Optional members are required by the fixture when supplied.
            assert!(
                !accepts(&shape, &changed)
                    || (mode == 1 && baseline.get(*key).is_some() && changed.get(*key).is_none()),
                "{name} {key} {mode} survived"
            );
        }
    }
    count * 3
}

pub(super) fn export(
    path: &str,
    method: &str,
    request: Value,
    response: Value,
    errors: Value,
    limits: Value,
) {
    let operation = json!({
        "method":method, "path":path, "request":request, "response":response,
        "policy":{"errors":errors,"limits":limits,"deadlines":{"nativeMs":null}}
    });
    println!("\nCV_CONFIGURATION {operation}");
}

/// The address of a listed route, by its ending: the table the screens use too.
pub(in super::super) fn listed(ending: &str) -> String {
    let table: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../../contracts/workspace_routes.json")).unwrap();
    let mut paths = table["routes"].as_array().unwrap().iter()
        .filter_map(|route| route["path"].as_str())
        .filter(|path| path.ends_with(ending));
    let path = paths.next().expect("a route has this ending").to_owned();
    assert!(paths.next().is_none(), "several routes have the ending {ending}");
    path
}
