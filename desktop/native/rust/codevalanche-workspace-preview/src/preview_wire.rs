//! Private to the two preview HTTP owners. The web owner uses Value and the
//! device owner keeps its ordered JSON encoder. Neither depends on agent HTTP.
use crate::preview_replies::{array, put, Body};
use serde_json::Value;

pub(crate) trait Field {
    fn write(self) -> Body;
    #[cfg(test)]
    fn schema() -> Value;
}

macro_rules! scalar {
    ($ty:ty, $kind:literal) => {
        impl Field for $ty {
            fn write(self) -> Body { self.into() }
            #[cfg(test)]
            fn schema() -> Value { serde_json::json!({"type":$kind}) }
        }
    };
}

scalar!(&str, "string");
scalar!(String, "string");
scalar!(bool, "boolean");
scalar!(u64, "integer");

pub(crate) struct Flag<const B: bool>;
impl<const B: bool> Field for Flag<B> {
    fn write(self) -> Body {
        B.into()
    }
    #[cfg(test)]
    fn schema() -> Value {
        serde_json::json!({"const":B})
    }
}

impl<T: Field> Field for Option<T> {
    fn write(self) -> Body {
        self.map_or_else(|| Value::Null.into(), Field::write)
    }
    #[cfg(test)]
    fn schema() -> Value {
        serde_json::json!({"anyOf":[T::schema(),{"type":"null"}]})
    }
}

impl<T: Field> Field for Vec<T> {
    fn write(self) -> Body {
        array(self.into_iter().map(Field::write).collect())
    }
    #[cfg(test)]
    fn schema() -> Value {
        serde_json::json!({"type":"array","items":T::schema()})
    }
}

pub(crate) fn member<T: Field>(out: &mut Body, key: &'static str, field: T) {
    let value = field.write();
    #[cfg(test)]
    match probes::writing() {
        Some(0) => return put(out, "_unexpected", value),
        Some(1) => return,
        Some(2) => return put(out, key, Value::Array(vec![Value::Null]).into()),
        _ => {}
    }
    put(out, key, value);
}

macro_rules! receipt {
    ($name:ident $(<$lt:lifetime>)? {
        $($field:ident : $ty:ty => $key:literal,)+
        $(; $($extra:ident : $inner:ty => $optional:literal,)+)?
    }) => {
        pub(crate) struct $name $(<$lt>)? {
            $(pub(crate) $field: $ty,)+
            $($(pub(crate) $extra: Option<$inner>,)+)?
        }
        impl $(<$lt>)? $crate::preview_wire::Field for $name $(<$lt>)? {
            fn write(self) -> $crate::preview_replies::Body {
                use $crate::preview_wire::member;
                let mut out = $crate::preview_replies::object();
                $(member(&mut out, $key, self.$field);)+
                $($(if let Some(value) = self.$extra { member(&mut out, $optional, value); })+)?
                out
            }
            #[cfg(test)]
            fn schema() -> serde_json::Value {
                use $crate::preview_wire::Field;
                serde_json::json!({
                    "type":"object", "additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty as Field>::schema(),)+
                        $($($optional: <$inner as Field>::schema(),)+)? }
                })
            }
        }
    };
}
pub(crate) use receipt;

pub(crate) trait Reply<R>: Field {}
pub(crate) fn emit<R>(status: u16, reply: impl Reply<R>) -> (u16, Body) {
    #[cfg(test)]
    let status = probes::status(status);
    (status, reply.write())
}

// Bind the marker at the writer and derive its exported variants from the
// very same list. GET and POST may share only explicitly listed replies.
macro_rules! declare {
    ($route:ident { $($name:literal : $ty:ty),+ $(,)? }) => {
        pub(crate) enum $route {}
        $(impl $crate::preview_wire::Reply<$route> for $ty {})+
        #[cfg(test)]
        impl $route {
            pub(crate) fn response() -> serde_json::Value {
                use $crate::preview_wire::Field;
                serde_json::json!({$($name: <$ty as Field>::schema()),+})
            }
        }
    };
}
pub(crate) use declare;

#[cfg(test)]
#[path = "preview_probes_tests.rs"]
pub(crate) mod probes;
