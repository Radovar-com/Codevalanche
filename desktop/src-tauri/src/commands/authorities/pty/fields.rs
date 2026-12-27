//! Shared by the PTY adapter and authority (also built in separate portable crates).
use serde::{ser::SerializeMap, Serialize};
use serde_json::{json, Value};

pub trait Field: Serialize {
    fn schema() -> Value;
}

macro_rules! scalar {
    ($kind:literal: $($ty:ty),+) => {$(
        impl Field for $ty {
            fn schema() -> Value { json!({"type": $kind}) }
        }
    )+};
}
scalar!("boolean": bool);
scalar!("string": &str, String);
scalar!("null": ());
scalar!("integer": u16, u32, u64, usize, i64);

impl<T: Field> Field for Option<T> {
    fn schema() -> Value {
        json!({"anyOf":[T::schema(),{"type":"null"}]})
    }
}
impl<T: Field> Field for Vec<T> {
    fn schema() -> Value {
        json!({"type":"array","items":T::schema()})
    }
}
impl Field for &[String] {
    fn schema() -> Value {
        Vec::<String>::schema()
    }
}
impl Field for [(); 0] {
    fn schema() -> Value {
        json!({"type":"array","items":{"type":"null"},"maxItems":0})
    }
}

macro_rules! literal {
    ($name:ident, $value:literal) => {
        pub struct $name;
        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                serde::Serialize::serialize(&$value, s)
            }
        }
        impl Field for $name {
            fn schema() -> serde_json::Value { serde_json::json!({"const":$value}) }
        }
    };
}
pub(crate) use literal;
literal!(Yes, true);
literal!(No, false);

pub(crate) fn member<M: SerializeMap, T: Field>(
    map: &mut M,
    key: &'static str,
    field: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match probe::writing(key) {
        Some(probe::Fault::Rename) => return map.serialize_entry("_unexpected", field),
        Some(probe::Fault::Omit) => return Ok(()),
        // No PTY scalar, object or array admits a floating point number.
        Some(probe::Fault::Type) => return map.serialize_entry(key, &0.5_f64),
        None => {}
    }
    map.serialize_entry(key, field)
}

// Every field is present. Option represents a required, nullable value.
macro_rules! record {
    ($name:ident $(<$lt:lifetime>)? { $($field:ident: $ty:ty => $key:literal,)+ }) => {
        pub struct $name $(<$lt>)? { $(pub $field: $ty,)+ }
        record!(@impl $name $(<$lt>)? { $($field: $ty => $key,)+ });
    };
    (@impl $name:ident $(<$lt:lifetime>)? { $($field:ident: $ty:ty => $key:literal,)+ }) => {
        impl $(<$lt>)? serde::Serialize for $name $(<$lt>)? {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let mut map = s.serialize_map(None)?;
                $(member::<_, $ty>(&mut map, $key, &self.$field)?;)+
                serde::ser::SerializeMap::end(map)
            }
        }
        impl $(<$lt>)? Field for $name $(<$lt>)? {
            fn schema() -> serde_json::Value {
                serde_json::json!({"type":"object","additionalProperties":false,
                    "required":[$($key),+],"properties":{ $($key: <$ty as Field>::schema()),+ }})
            }
        }
    };
}
pub(crate) use record;

pub trait Receipt: Field {
    type Route;
}

pub struct Writer<R>(std::marker::PhantomData<R>);
impl<R> Writer<R> {
    pub fn send<T: Receipt<Route = R>>(body: T) -> Value {
        json!(body)
    }
}

pub enum RefusedRoute {}
record!(Failure<'a> {
    ok: No => "ok",
    error: &'a str => "error",
    message: () => "message",
});
impl Receipt for Failure<'_> {
    type Route = RefusedRoute;
}
pub fn failure(code: &str) -> Value {
    Writer::<RefusedRoute>::send(Failure {
        ok: No,
        error: code,
        message: (),
    })
}

#[cfg(test)]
pub(crate) mod probe {
    use std::cell::RefCell;

    #[derive(Debug, Clone, Copy)]
    pub enum Fault {
        Rename,
        Omit,
        Type,
    }

    #[derive(Default)]
    struct Probe {
        change: Option<(usize, Fault)>,
        keys: Vec<&'static str>,
    }
    thread_local! {
        static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
    }
    pub(super) fn writing(key: &'static str) -> Option<Fault> {
        ACTIVE.with_borrow_mut(|probe| {
            let p = probe.as_mut()?;
            p.keys.push(key);
            p.change
                .filter(|(index, _)| *index + 1 == p.keys.len())
                .map(|(_, what)| what)
        })
    }

    pub fn emit<T>(
        write: impl FnOnce() -> T,
        change: Option<(usize, Fault)>,
    ) -> (T, Vec<&'static str>) {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                ACTIVE.take();
            }
        }
        assert!(ACTIVE
            .replace(Some(Probe {
                change,
                ..Probe::default()
            }))
            .is_none());
        let _reset = Reset;
        let output = write();
        (output, ACTIVE.take().unwrap().keys)
    }
}
