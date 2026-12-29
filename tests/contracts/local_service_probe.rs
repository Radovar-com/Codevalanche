// Included only by the two local-service HTTP writers under cfg(test).
use serde_json::Value;
use std::cell::RefCell;

#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    Type,
    Status,
}

struct Probe {
    fault: Option<(usize, Fault)>,
    schema: Option<Value>,
    keys: Vec<&'static str>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|state| {
        let p = state.as_mut()?;
        let index = p.keys.len();
        p.keys.push(key);
        p.fault.filter(|(target, _)| *target == index).map(|(_, mode)| mode)
    })
}

pub(super) fn mutating() -> bool {
    ACTIVE.with_borrow(|state| state.as_ref().is_some_and(|p| p.fault.is_some()))
}

pub(super) fn status(original: u16, schema: Value) -> u16 {
    ACTIVE.with_borrow_mut(|state| {
        let Some(p) = state else { return original };
        assert!(p.schema.replace(schema).is_none());
        if matches!(p.fault, Some((_, Fault::Status))) {
            599
        } else {
            original
        }
    })
}

fn emit(
    shape: &Value,
    writer: &impl Fn() -> (u16, Value),
    fault: Option<(usize, Fault)>,
) -> (u16, Value, Vec<&'static str>) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            ACTIVE.take();
        }
    }
    assert!(ACTIVE.replace(Some(Probe { fault, schema: None, keys: vec![] })).is_none());
    let _reset = Reset;
    let (status, body) = writer();
    let observed = ACTIVE.take().unwrap();
    assert_eq!(observed.schema.as_ref(), Some(shape), "wrong HTTP receipt");
    (status, body, observed.keys)
}

fn accepts(shape: &Value, value: &Value) -> bool {
    if let Some(v) = shape.get("const") {
        return value == v;
    }
    if let Some(choices) = shape["anyOf"].as_array() {
        return choices.iter().any(|s| accepts(s, value));
    }
    match shape["type"].as_str().unwrap() {
        "null" => value.is_null(),
        "integer" => value.as_u64().is_some_and(|n| n <= shape["maximum"].as_u64().unwrap_or(u64::MAX)),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "array" => value
            .as_array()
            .is_some_and(|rows| shape.get("items").is_none_or(|item| rows.iter().all(|row| accepts(item, row)))),
        "object" => value.as_object().is_some_and(|map| {
            shape.get("properties").is_none_or(|fields| {
                shape["required"].as_array().unwrap().iter().all(|k| map.contains_key(k.as_str().unwrap()))
                    && map.iter().all(|(k, v)| fields.get(k.as_str()).is_some_and(|s| accepts(s, v)))
            })
        }),
        kind => panic!("unknown schema type {kind}"),
    }
}

// Absence of a supplied optional field is a regression for this sample,
// even though other requests may legitimately omit the same member.
fn same_keys(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(key, v)| b.get(key).is_some_and(|w| same_keys(v, w)))
        }
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(v, w)| same_keys(v, w)),
        (Value::Object(_) | Value::Array(_), _) => false,
        _ => true,
    }
}

pub(super) fn verify(shape: Value, expected: u16, count: usize, writer: impl Fn() -> (u16, Value)) -> usize {
    let (status, original, keys) = emit(&shape, &writer, None);
    assert_eq!(status, expected);
    assert!(accepts(&shape, &original), "{original}");
    assert_eq!(keys.len(), count);
    for (i, key) in keys.iter().enumerate() {
        for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
            let (code, changed, _) = emit(&shape, &writer, Some((i, fault)));
            assert_eq!(code, status);
            assert_ne!(original, changed, "{key} {fault:?}");
            assert!(
                !accepts(&shape, &changed) || (fault == Fault::Omit && !same_keys(&original, &changed)),
                "survived {key} {fault:?}"
            );
        }
    }
    let (code, body, _) = emit(&shape, &writer, Some((count, Fault::Status)));
    assert_ne!(code, status);
    assert_eq!(original, body);
    assert!(!mutating());
    3 * count + 1
}
