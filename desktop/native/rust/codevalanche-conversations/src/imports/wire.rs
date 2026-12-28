//! HTTP-only views. The import engine's on-disk serde implementations are untouched.
//! The field list drives both the serializer and the lazy native export.
use super::{autosync::Health, sources::Detection};
use crate::{
    archive::{
        census::CENSUS_MAX, deletion::Reference, http::REMOVED_BATCH,
        sweep::{Eligible, Plan, Skipped}, ArchiveSettings, PROJECTLESS_SCOPE,
    },
    http::Response,
};
use codevalanche_conversation_import::{
    engine::{AutosyncState, ImportProvenance, ImportRun, SourceState},
    JsString,
};
use indexmap::IndexMap;
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};
use std::marker::PhantomData;

#[cfg(test)]
#[path = "wire/probes_tests.rs"]
mod probes;

pub(crate) trait Field {
    fn schema() -> Value;
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error>;
}

// This wrapper keeps serialization of the borrowed engine records local to HTTP.
struct View<'a, T>(&'a T);
impl<T: Field> Serialize for View<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.write(serializer)
    }
}

macro_rules! scalar {
    ($ty:ty, $kind:literal $(, $min:literal)?) => {
        impl Field for $ty {
            fn schema() -> Value { json!({"type":$kind $(,"minimum":$min)?}) }
            fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                self.serialize(serializer)
            }
        }
    };
}
scalar!(String, "string");
scalar!(JsString, "string");
scalar!(usize, "integer", 0);
scalar!(u32, "integer", 0);
scalar!(i64, "integer");
scalar!(bool, "boolean");

pub(crate) struct Success;
impl Field for Success {
    fn schema() -> Value { json!({"const":true}) }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(true)
    }
}
impl<T: Field> Field for &T {
    fn schema() -> Value { T::schema() }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        T::write(*self, serializer)
    }
}
impl<T: Field> Field for Option<T> {
    fn schema() -> Value { json!({"anyOf":[T::schema(),{"type":"null"}]}) }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.as_ref().map(View).serialize(serializer)
    }
}
impl<T: Field> Field for Vec<T> {
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.iter().map(View))
    }
}
type SourceMap = IndexMap<String, SourceState>;
impl Field for SourceMap {
    fn schema() -> Value {
        json!({"type":"object","additionalProperties":SourceState::schema()})
    }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.iter().map(|(key, value)| (key, View(value))))
    }
}

fn member<M: SerializeMap, T: Field>(
    map: &mut M, key: &'static str, field: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match probes::writing(key) {
        Some(probes::Fault::Rename) => return map.serialize_entry("_unexpected", &View(field)),
        Some(probes::Fault::Omit) => return Ok(()),
        Some(probes::Fault::Type) => {
            if T::schema()["type"] == "array" {
                return map.serialize_entry(key, &false);
            }
            return map.serialize_entry(key, &[false]);
        }
        None => {}
    }
    map.serialize_entry(key, &View(field))
}

// Exhaustive destructuring checks the projection against the owner, including
// newly added fields. Omitted fields differ from required, nullable fields.
macro_rules! bind {
    ($name:ident $(<$lt:lifetime>)? {
        $($field:ident: $ty:ty => $key:literal,)+
        $(; $($opt:ident: $inner:ty => $extra:literal,)+)?
        $(| $last:ident: $tail:ty => $end:literal,)?
    }) => {
        impl$(<$lt>)? Field for $name$(<$lt>)? {
            fn schema() -> Value {
                json!({
                    "type":"object", "additionalProperties":false,
                    "required":[$($key),+ $(, $end)?],
                    "properties":{ $($key: <$ty>::schema(),)+ $($($extra: <$inner>::schema(),)+)? $($end: <$tail>::schema(),)? }
                })
            }
            fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let Self { $($field,)+ $($($opt,)+)? $($last,)? } = self;
                let mut map = serializer.serialize_map(None)?;
                $(member::<_, $ty>(&mut map, $key, $field)?;)+
                $($(if let Some(value) = $opt {
                    member::<_, $inner>(&mut map, $extra, value)?;
                })+)?
                $(member::<_, $tail>(&mut map, $end, $last)?;)?
                map.end()
            }
        }
    };
}
macro_rules! record {
    ($name:ident $(<$lt:lifetime>)? {
        $($field:ident: $ty:ty => $key:literal,)+
        $(; $($opt:ident: $inner:ty => $extra:literal,)+)?
    }) => {
        pub(crate) struct $name$(<$lt>)? {
            $(pub(crate) $field: $ty,)+ $($(pub(crate) $opt: Option<$inner>,)+)?
        }
        bind!($name$(<$lt>)? {
            $($field: $ty => $key,)+ $(; $($opt: $inner => $extra,)+)?
        });
    };
}

pub(crate) struct Failure;
impl Field for Failure {
    fn schema() -> Value { json!({"const":false}) }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(false)
    }
}
// Keep the individual validation details from the existing shared parsers.
pub(crate) struct Issues(Vec<Value>);
impl Field for Issues {
    fn schema() -> Value {
        json!({"type":"array","items":{"type":"object","additionalProperties":true}})
    }
    fn write<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

include!("wire/records.rs");

pub(crate) fn reject(status: u16, error: impl Into<String>) -> crate::Result<Response> {
    failure(status, MessageError { ok: Failure, error: error.into(), issues: None })
}
pub(crate) fn invalid(error: &str, issues: Vec<Value>) -> crate::Result<Response> {
    failure(400, MessageError { ok: Failure, error: error.into(), issues: Some(Issues(issues)) })
}
pub(crate) fn invalid_code(code: &str) -> crate::Result<Response> {
    failure(400, CodeError { ok: Failure, error_code: code.into() })
}
fn failure(status: u16, body: impl Field) -> crate::Result<Response> {
    #[cfg(test)]
    let status = probes::status(status);
    Response::json(status, &View(&body))
}

pub(crate) const SUCCESS: u16 = 200;
pub(crate) const MAX_BODY: usize = 1024 * 1024;

pub(crate) fn value<T: Field>(body: &T) -> crate::Result<Value> {
    Ok(serde_json::to_value(View(body))?)
}

// Keep the marker across the service boundary, even after encoding raw UTF-16.
pub(crate) struct Encoded<M>(String, PhantomData<M>);
impl<M> Encoded<M> {
    pub(crate) fn text(self) -> String { self.0 }
}
pub(crate) struct Writer<M>(PhantomData<M>);
impl<M> Writer<M> {
    pub(crate) fn send(body: Encoded<M>) -> crate::Result<Response> {
        #[cfg(test)]
        let status = probes::status(SUCCESS);
        #[cfg(not(test))]
        let status = SUCCESS;
        Response::raw_json(status, body.text())
    }
}

macro_rules! operation {
    (@schema $ty:ident) => { <$ty>::schema() };
    (@schema $ty:ident $(| $alt:ident)+) => { json!({"anyOf":[<$ty>::schema() $(, <$alt>::schema())+]}) };
    ($marker:ident, $method:literal, $route:ident, $receipt:ident $(<$lt:lifetime>)? $(| $alt:ident as $view:ident)*,
     $deadline:literal, $request:tt, $errors:tt, $limits:tt) => {
        pub(crate) enum $marker {}
        impl $marker {
            pub(crate) const PATH: &'static str = crate::routes::path_of(crate::routes::RouteId::$route);
            pub(crate) const METHOD: &'static str = $method;
            $(pub(crate) fn $view(body: $alt) -> crate::Result<Encoded<Self>> {
                super::encode(&View(&body)).map(|text| Encoded(text, PhantomData))
            })*
            pub(crate) fn encode$(<$lt>)?(body: $receipt$(<$lt>)?) -> crate::Result<Encoded<Self>> {
                super::encode(&View(&body)).map(|text| Encoded(text, PhantomData))
            }
            fn declaration() -> Value {
                let failure = if Self::METHOD == "DELETE" {
                    json!({"anyOf":[MessageError::schema(), CodeError::schema()]})
                } else { MessageError::schema() };
                json!({
                    "method":Self::METHOD, "path":Self::PATH, "request":$request,
                    "response":operation!(@schema $receipt $(| $alt)*), "status":SUCCESS,
                    "errors":$errors, "failure":failure,
                    "limits":$limits, "maxBodyBytes":MAX_BODY,
                    "deadlines":{"client":$deadline,"nativeMs":null}
                })
            }
        }
    };
}
include!("wire/operations.rs");
