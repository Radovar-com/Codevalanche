//! Local to the five information replies. The host writes JS strings with
//! unpaired UTF-16 units. The shell and timeline use serde_json instead.
use super::InfoNode as Node;
#[cfg(test)]
use serde_json::{json, Value};

pub(crate) trait Field: Sized {
    fn write(self) -> Node;
    #[cfg(test)]
    fn schema() -> Value;
}

impl Field for bool {
    fn write(self) -> Node { Node::Bool(self) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"boolean"}) }
}

impl Field for String {
    fn write(self) -> Node { super::info_string(self) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"string"}) }
}

impl<T: Field> Field for Vec<T> {
    fn write(self) -> Node { Node::Array(self.into_iter().map(T::write).collect()) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
}

impl<T: Field> Field for Option<T> {
    fn write(self) -> Node { self.map_or(Node::Null, T::write) }
    #[cfg(test)]
    fn schema() -> Value { json!({"anyOf":[T::schema(),{"type":"null"}]}) }
}

pub(crate) struct Flag<const B: bool>;
impl<const B: bool> Field for Flag<B> {
    fn write(self) -> Node { Node::Bool(B) }
    #[cfg(test)]
    fn schema() -> Value { json!({"const":B}) }
}

pub(crate) fn member(key: &str, value: Node) -> Option<(String, Node)> {
    #[cfg(test)]
    match fault() {
        Some(0) => return Some(("_unexpected".into(), value)),
        Some(1) => return None,
        Some(2) => return Some((key.into(), match value {
            Node::Bool(_) => Node::Array(vec![]),
            _ => Node::Bool(false),
        })),
        _ => {}
    }
    Some((key.into(), value))
}

macro_rules! record {
    (@type required $ty:ty) => { $ty };
    (@type optional $ty:ty) => { Option<$ty> };
    (@value required $value:expr) => { Some($value) };
    (@value optional $value:expr) => { $value };
    (@key required $list:ident $key:literal) => { $list.push($key) };
    (@key optional $list:ident $key:literal) => {};
    // Derive runs before type macros expand. Cloneable graph nodes have
    // required fields only, including the nullable ones.
    (#[derive(Clone)] $name:ident { $(required $id:ident: $ty:ty => $key:literal,)+ }) => {
        #[derive(Clone)]
        struct $name { $($id: $ty,)+ }
        wire::record!(@impl $name { $(required $id: $ty => $key,)+ });
    };
    ($name:ident { $($mode:ident $id:ident: $ty:ty => $key:literal,)+ }) => {
        struct $name { $($id: wire::record!(@type $mode $ty),)+ }
        wire::record!(@impl $name { $($mode $id: $ty => $key,)+ });
    };
    (@impl $name:ident { $($mode:ident $id:ident: $ty:ty => $key:literal,)+ }) => {
        impl $name {
            fn members(self) -> Vec<(String, InfoNode)> {
                let mut fields = Vec::new();
                $(if let Some(value) = wire::record!(@value $mode self.$id) {
                    fields.extend(wire::member($key, <$ty as wire::Field>::write(value)));
                })+
                fields
            }
        }
        impl wire::Field for $name {
            fn write(self) -> InfoNode { info_object(self.members()) }

            #[cfg(test)]
            fn schema() -> serde_json::Value {
                let mut required = Vec::<&str>::new();
                $(wire::record!(@key $mode required $key);)+
                serde_json::json!({"type":"object","properties":{
                    $($key: <$ty as wire::Field>::schema(),)+
                },"required":required,"additionalProperties":false})
            }
        }
    };
}
pub(crate) use record;

macro_rules! tags {
    ($name:ident { $($id:ident => $tag:expr),+ $(,)? }) => {
        enum $name { $($id,)+ }
        impl wire::Field for $name {
            fn write(self) -> InfoNode {
                let tag: &str = match self { $(Self::$id => $tag,)+ };
                tag.to_owned().write()
            }
            #[cfg(test)]
            fn schema() -> serde_json::Value { serde_json::json!({"enum":[$($tag),+]}) }
        }
    };
}
pub(crate) use tags;

#[cfg(test)]
thread_local! {
    static PROBE: std::cell::Cell<(usize, usize, u8)> = const {
        std::cell::Cell::new((0, usize::MAX, 0))
    };
}

#[cfg(test)]
fn fault() -> Option<u8> {
    let (index, target, mode) = PROBE.get();
    PROBE.set((index + 1, target, mode));
    (index == target).then_some(mode)
}

pub(crate) fn status(code: u16) -> u16 {
    #[cfg(test)]
    if PROBE.get().2 == 3 { return if code == 503 { 200 } else { 503 }; }
    code
}

#[cfg(test)]
pub(crate) fn verify_message(
    name: &str, expected: u16, shape: Value, count: usize, emit: impl Fn() -> (u16, Value),
) -> usize {
    fn accepts(schema: &Value, value: &Value) -> bool {
        if let Some(literal) = schema.get("const") { return value == literal; }
        if let Some(tags) = schema["enum"].as_array() { return tags.contains(value); }
        if let Some(branches) = schema["anyOf"].as_array() {
            return branches.iter().any(|s| accepts(s, value));
        }
        match schema["type"].as_str().unwrap() {
            "string" => value.is_string(),
            "boolean" => value.is_boolean(),
            "null" => value.is_null(),
            "number" => value.is_number(),
            "integer" => value.as_u64().is_some(),
            "array" => value.as_array().is_some_and(|a| a.iter().all(|v| accepts(&schema["items"], v))),
            "object" => value.as_object().is_some_and(|o| {
                schema["required"].as_array().into_iter().flatten().all(|k| o.contains_key(k.as_str().unwrap()))
                    && o.iter().all(|(k, v)| schema["properties"].get(k)
                        .map_or(schema["additionalProperties"] != false, |s| accepts(s, v)))
            }),
            other => panic!("unsupported field {other}"),
        }
    }
    fn same_keys(left: &Value, right: &Value) -> bool {
        match (left, right) {
            (Value::Object(a), Value::Object(b)) => a.len() == b.len()
                && a.iter().all(|(k, v)| b.get(k).is_some_and(|other| same_keys(v, other))),
            (Value::Array(a), Value::Array(b)) => a.len() == b.len()
                && a.iter().zip(b).all(|(x, y)| same_keys(x, y)),
            _ => true,
        }
    }
    let probe_plain = |target, mode| {
        let saved = PROBE.replace((0, target, mode));
        let result = emit();
        let calls = PROBE.replace(saved).0;
        (result, calls)
    };
    let ((status, body), calls) = probe_plain(usize::MAX, 0);
    assert_eq!((status, calls), (expected, count), "{name}");
    assert!(accepts(&shape, &body), "{name}: {body}");
    for target in 0..count {
        for mode in 0..3 {
            let ((code, changed), _) = probe_plain(target, mode);
            assert_eq!(code, expected);
            assert_ne!(body, changed, "{name} inactive {target}/{mode}");
            // An optional member can be omitted from another valid sample.
            if mode == 1 {
                assert!(!same_keys(&body, &changed), "{name} omission survived {target}");
            } else {
                assert!(!accepts(&shape, &changed), "{name} survived {target}/{mode}");
            }
        }
    }
    let ((changed, same), _) = probe_plain(usize::MAX, 3);
    assert_ne!(changed, expected);
    assert_eq!(same, body);
    count * 3 + 1
}
