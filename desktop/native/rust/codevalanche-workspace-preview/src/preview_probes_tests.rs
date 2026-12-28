//! Intercept real member writes (including nested objects) one by one.
use serde_json::Value;
use std::cell::Cell;

thread_local! {
    static INDEX: Cell<usize> = const { Cell::new(0) };
    static FAULT: Cell<Option<(usize, u8)>> = const { Cell::new(None) };
}
pub(super) fn writing() -> Option<u8> {
    let n = INDEX.get();
    INDEX.set(n + 1);
    FAULT.get().filter(|(index, _)| *index == n).map(|(_, mode)| mode)
}
pub(super) fn status(original: u16) -> u16 {
    if FAULT.get() == Some((0, 3)) {
        599
    } else {
        original
    }
}

fn probe_plain(writer: &impl Fn() -> (u16, Value), fault: Option<(usize, u8)>) -> (u16, Value, usize) {
    FAULT.set(fault);
    INDEX.set(0);
    let (status, data) = writer();
    FAULT.set(None);
    (status, data, INDEX.get())
}

// Only the schema vocabulary used by the preview envelopes. The generated
// readers separately refine the projected, already-encoded inner data.
fn accepts(schema: &Value, value: &Value) -> bool {
    if let Some(literal) = schema.get("const") {
        return literal == value;
    }
    if let Some(options) = schema["enum"].as_array() {
        return options.contains(value);
    }
    if let Some(options) = schema["anyOf"].as_array() {
        return options.iter().any(|option| accepts(option, value));
    }
    match schema["type"].as_str().unwrap() {
        "string" => value.is_string(),
        "integer" => value.is_u64(),
        "boolean" => value.is_boolean(),
        "number" => value.is_number(),
        "null" => value.is_null(),
        "array" => value
            .as_array()
            .is_some_and(|items| items.iter().all(|item| accepts(&schema["items"], item))),
        "object" => value.as_object().is_some_and(|map| {
            schema["required"]
                .as_array()
                .into_iter()
                .flatten()
                .all(|key| map.contains_key(key.as_str().unwrap()))
                && map.iter().all(|(key, item)| match schema["properties"].get(key) {
                    Some(field) => accepts(field, item),
                    None => schema["additionalProperties"] != false,
                })
        }),
        other => panic!("unsupported preview schema {other}"),
    }
}

pub(crate) fn verify_message(schema: &Value, expected: u16, members: usize, writer: impl Fn() -> (u16, Value)) -> usize {
    let (status, body, writes) = probe_plain(&writer, None);
    assert_eq!((status, writes), (expected, members));
    assert!(accepts(schema, &body), "{body} does not match {schema}");
    let mut total = 0;
    for member in 0..members {
        for mode in 0..3 {
            let (changed, data, count) = probe_plain(&writer, Some((member, mode)));
            assert_eq!((changed, count), (status, writes));
            assert_ne!(body, data, "inactive fault {member}/{mode}");
            // Optional members may be omitted by a different producer.
            if mode != 1 {
                assert!(!accepts(schema, &data), "survived {member}/{mode}: {data}");
            }
            total += 1;
        }
    }
    let (changed, data, _) = probe_plain(&writer, Some((0, 3)));
    assert_ne!(changed, expected);
    assert_eq!(body, data);
    total + 1
}
