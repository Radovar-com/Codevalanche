//! Borrow the existing models. In particular, keep the separate Serde impls
//! used by the transcript hash, the on-disk format and the ordinary slice.
#[cfg(test)]
use super::{json, tests};
use super::{JsString, Json, Serialize, Value};
use serde::ser::{SerializeMap, Serializer};

pub(super) trait Field {
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error>;
    #[cfg(test)]
    fn schema() -> Value;
}

pub(super) struct Wire<'a, T>(pub(super) &'a T);

impl<T: Field> Serialize for Wire<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.write(serializer)
    }
}

macro_rules! scalar {
    ($ty:ty, $shape:tt) => {
        impl Field for $ty {
            fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                self.serialize(serializer)
            }
            #[cfg(test)]
            fn schema() -> Value {
                json!($shape)
            }
        }
    };
}

scalar!(String, {"type":"string"});
scalar!(JsString, {"type":"string"});
scalar!(usize, {"type":"integer","minimum":0});
scalar!(bool, {"type":"boolean"});
// Opaque values owned by legacy runs, project metadata and diagnostics.
scalar!(Json, {});
scalar!(Value, {});

impl<T: Field> Field for &T {
    fn write<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        T::write(*self, s)
    }
    #[cfg(test)]
    fn schema() -> Value {
        T::schema()
    }
}

impl<T: Field> Field for Vec<T> {
    fn write<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(self.iter().map(Wire))
    }
    #[cfg(test)]
    fn schema() -> Value {
        json!({"type":"array","items":T::schema()})
    }
}

impl<T: Field> Field for Option<T> {
    fn write<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.as_ref().map(Wire).serialize(s)
    }
    #[cfg(test)]
    fn schema() -> Value {
        json!({"anyOf":[T::schema(),{"type":"null"}]})
    }
}

pub(super) struct Flag<const B: bool>;
impl<const B: bool> Field for Flag<B> {
    fn write<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(B)
    }
    #[cfg(test)]
    fn schema() -> Value {
        json!({"const":B})
    }
}

pub(super) struct Zero;
impl Field for Zero {
    fn write<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_u8(0)
    }
    #[cfg(test)]
    fn schema() -> Value {
        json!({"const":0})
    }
}

pub(super) fn member<T: Field, M: SerializeMap>(
    map: &mut M,
    key: &str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing(key) {
        Some(tests::Fault::Rename) => return map.serialize_entry("_unexpected", &Wire(value)),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::Type) => {
            if serde_json::to_vec(&Wire(value)).unwrap().starts_with(b"\"") {
                return map.serialize_entry(key, &17);
            }
            return map.serialize_entry(key, "wrong");
        }
        None => {}
    }
    map.serialize_entry(key, &Wire(value))
}

// Destructuring is exhaustive. A changed model must be reconciled with
// the HTTP writer. Optional keys are omitted, Option<T> fields write null.
macro_rules! record {
    (@open) => { false };
    (@open $rest:ident) => { true };
    (@ty $t:ty [omit]) => { Option<$t> };
    (@ty $t:ty) => { $t };
    (@required $key:literal [omit]) => { None };
    (@required $key:literal) => { Some($key) };
    (@put $map:ident $f:ident $t:ty => $key:literal [omit]) => {
        if let Some(value) = $f {
            wire::member::<$t, _>(&mut $map, $key, value)?;
        }
    };
    (@put $map:ident $f:ident $t:ty => $key:literal) => {
        wire::member::<$t, _>(&mut $map, $key, $f)?;
    };
    (new $name:ident { $($f:ident: $t:ty => $key:literal $([$mode:ident])?,)+ }) => {
        struct $name { $($f: record!(@ty $t $([$mode])?),)+ }
        record!($name { $($f: $t => $key $([$mode])?,)+ });
    };
    ($name:ident $(<$lt:lifetime>)? {
        $($f:ident: $t:ty => $key:literal $([$mode:ident])?,)+
    } $(flatten $rest:ident)?) => {
        impl$(<$lt>)? Field for $name $(<$lt>)? {
            fn write<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let Self { $($f,)+ $($rest,)? } = self;
                let mut map = s.serialize_map(None)?;
                $(record!(@put map $f $t => $key $([$mode])?);)+
                $(for (key, value) in $rest {
                    wire::member(&mut map, key, value)?;
                })?
                serde::ser::SerializeMap::end(map)
            }
            #[cfg(test)]
            fn schema() -> Value {
                let required: Vec<_> = [$(record!(@required $key $([$mode])?)),+]
                    .into_iter().flatten().collect();
                json!({
                    "type":"object", "required":required,
                    "properties":{ $($key: <$t as Field>::schema(),)+ },
                    "additionalProperties":(record!(@open $($rest)?))
                })
            }
        }
    };
}
pub(super) use record;
