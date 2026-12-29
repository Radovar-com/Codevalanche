//! Action replies have one member list for the HTTP writer and the exported
//! schema. A required nullable field and an omitted field have distinct types.
use super::service;
use crate::{http::response::AgentResponse, kernel::WireProjection, AgentResult};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

#[cfg(test)]
#[path = "action_reply/mutations_tests.rs"]
pub(in crate::http) mod mutations;

pub(in crate::http) trait Field: Serialize {
    fn schema() -> Value;
}

impl Field for &str {
    fn schema() -> Value {
        json!({"type":"string"})
    }
}

impl Field for u64 {
    fn schema() -> Value {
        json!({"type":"integer"})
    }
}

impl Field for usize {
    fn schema() -> Value {
        u64::schema()
    }
}

impl Field for bool {
    fn schema() -> Value {
        json!({"type":"boolean"})
    }
}

impl<T: Field> Field for Option<T> {
    fn schema() -> Value {
        json!({"anyOf":[T::schema(),{"type":"null"}]})
    }
}

pub(in crate::http) struct Flag<const B: bool>;

impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}

impl<const B: bool> Field for Flag<B> {
    fn schema() -> Value {
        json!({"const":B})
    }
}

// This is also the mutation seam: change the member *while writing* the
// production receipt, never the declaration or a parsed copy of the output.
pub(in crate::http) fn member<M: SerializeMap, T: Field>(
    map: &mut M,
    key: &'static str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match mutations::writing(key) {
        Some(mutations::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(mutations::Fault::Omit) => return Ok(()),
        Some(mutations::Fault::WrongType) => {
            let shape = T::schema();
            if codevalanche_projects::studio::history::parse_schema(&shape, &json!(17)).is_ok() {
                return map.serialize_entry(key, &false);
            }
            return map.serialize_entry(key, &17_i32);
        }
        None => {}
    }
    map.serialize_entry(key, value)
}

macro_rules! receipt {
    ($name:ident$(<$lt:lifetime>)? { $($fields:tt)* }) => {
        $crate::http::runs::action_reply::receipt!(@split $name$(<$lt>)? [] $($fields)*);
    };
    (@split $name:ident$(<$lt:lifetime>)? [$($required:tt)*] $field:ident: $ty:ty => $key:literal, $($tail:tt)*) => {
        $crate::http::runs::action_reply::receipt!(
            @split $name$(<$lt>)? [$($required)* $field: $ty => $key,] $($tail)*
        );
    };
    (@split $name:ident$(<$lt:lifetime>)? [$($required:tt)*] $(optional { $($optional:tt)* })?) => {
        $crate::http::runs::action_reply::receipt!(@define $name$(<$lt>)? [$($required)*] [$($($optional)*)?]);
    };
    (@define $name:ident$(<$lt:lifetime>)?
        [$($field:ident: $ty:ty => $key:literal,)+]
        [$($opt:ident: $inner:ty => $extra:literal,)*]) => {
        pub(in crate::http) struct $name$(<$lt>)? {
            $(pub(super) $field: $ty,)+
            $(pub(super) $opt: Option<$inner>,)*
        }

        impl$(<$lt>)? serde::Serialize for $name$(<$lt>)? {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use $crate::http::runs::action_reply::member;
                let mut map = serializer.serialize_map(None)?;
                $(member(&mut map, $key, &self.$field)?;)+
                $(if let Some(value) = self.$opt.as_ref() {
                    member(&mut map, $extra, value)?;
                })*
                serde::ser::SerializeMap::end(map)
            }
        }

        impl$(<$lt>)? $crate::http::runs::action_reply::Field for $name$(<$lt>)? {
            fn schema() -> serde_json::Value {
                use $crate::http::runs::action_reply::Field;
                serde_json::json!({
                    "type":"object",
                    "properties":{ $($key: <$ty as Field>::schema(),)+ $($extra: <$inner as Field>::schema(),)* },
                    "required":[$($key),+],
                    "additionalProperties":false
                })
            }
        }
    };
}

pub(in crate::http) use receipt;

// The state is already encoded and may contain legacy UTF-16 fragments.
// Only the action consumer's projection belongs to the receipt contract.
pub(in crate::http) fn state_schema() -> Value {
    json!({
        "type":"object","required":["status"],
        "properties":{"runId":{"type":"string"},"status":{"type":"string","minLength":1}}
    })
}

// The action owner and the presence of a projected state are part of the
// writer's type. A serialized object is not automatically an HTTP receipt.
pub(in crate::http) enum Approval {}
pub(in crate::http) enum Question {}
pub(in crate::http) enum Stop {}
pub(in crate::http) enum Steer {}
pub(in crate::http) enum RecoveryState {}
pub(in crate::http) enum EventDetail {}
pub(in crate::http) enum AdmissionReceipt {}
pub(in crate::http) enum AttachmentRead {}
pub(in crate::http) enum WorkspaceClose {}

pub(in crate::http) trait Receipt: Field {
    type Route;
}

pub(in crate::http) trait Plain: Receipt {}
pub(in crate::http) trait Projected: Receipt {}

pub(in crate::http) struct Writer<R>(std::marker::PhantomData<R>);

impl<R> Writer<R> {
    pub(in crate::http) fn metadata<T: Plain<Route = R>>(status: u16, body: T) -> (u16, Value) {
        #[cfg(test)]
        let status = mutations::begin::<T>(status);
        (status, envelope(body))
    }

    pub(in crate::http) fn send<T: Plain<Route = R>>(status: u16, body: T) -> AgentResponse {
        let (status, value) = Self::metadata(status, body);
        service::reply(status, value, false)
    }

    pub(in crate::http) fn send_cached<T: Plain<Route = R>>(status: u16, body: T) -> AgentResponse {
        let (status, value) = Self::metadata(status, body);
        service::reply(status, value, true)
    }

    pub(in crate::http) fn send_no_store<T: Plain<Route = R>>(status: u16, body: T) -> AgentResponse {
        let mut response = Self::send(status, body);
        response.headers.insert("cache-control".into(), "no-store".into());
        response
    }

    pub(in crate::http) fn send_state<T: Projected<Route = R>>(
        status: u16,
        body: T,
        state: Option<&WireProjection>,
    ) -> AgentResult<AgentResponse> {
        #[cfg(test)]
        let status = mutations::begin::<T>(status);
        #[cfg(test)]
        let state = state.filter(|_| mutations::include_state());
        service::encoded(status, envelope(body), state, &[], false)
    }
}

fn envelope<T: Receipt>(body: T) -> Value {
    let output = json!(body);
    #[cfg(test)]
    let output = mutations::after_map(output);
    output
}

macro_rules! writers {
    ($route:ident { $($reply:ident: $mode:ident,)+ }) => {
        $(
            impl $crate::http::runs::action_reply::Receipt for $reply<'_> {
                type Route = $crate::http::runs::action_reply::$route;
            }
            impl $crate::http::runs::action_reply::$mode for $reply<'_> {}
        )+
    };
}

pub(in crate::http) use writers;
