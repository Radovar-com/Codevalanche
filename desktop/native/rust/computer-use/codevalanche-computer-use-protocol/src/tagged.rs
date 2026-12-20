//! Reading the `type`-tagged wire enums whatever serde_json features the
//! final binary has.
//!
//! serde reads an internally tagged enum by first buffering the whole object
//! through `deserialize_any`. When serde_json's `arbitrary_precision` feature
//! is on, a number answers `deserialize_any` as a private one-entry map, so
//! the buffered number can no longer become an `f64` or a `u64` ("invalid
//! type: map, expected f64"). Cargo turns a feature on for every crate in a
//! binary, and the desktop app links crates that need `arbitrary_precision`,
//! so inside the app every Computer Use frame that carried a number (a window
//! rectangle, a timestamp, a click) failed to read back.
//!
//! The tagged enums therefore read through [`deserialize_tagged`]: the input
//! is read into a `serde_json::Value` (which understands its own number form
//! under every feature set) and then replayed through [`Plain`], a tiny
//! deserializer that hands numbers to serde as ordinary numbers.
use serde::de::{
    self,
    value::{MapAccessDeserializer, MapDeserializer, SeqDeserializer},
    Deserialize, Deserializer, IntoDeserializer, Visitor,
};
use serde_json::{Number, Value};
use std::marker::PhantomData;

/// Reads `T` from `deserializer` through a plain value tree. `read` is the
/// derived (remote = "Self") reader of the tagged enum.
pub fn deserialize_tagged<'de, D, T>(
    deserializer: D,
    read: impl FnOnce(Plain<de::value::Error>) -> Result<T, de::value::Error>,
) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    let plain = Plain::from_value(value).map_err(de::Error::custom)?;
    read(plain).map_err(de::Error::custom)
}

/// A JSON value whose numbers are already plain Rust numbers.
#[derive(Debug)]
pub enum PlainValue {
    Null,
    Bool(bool),
    U64(u64),
    I64(i64),
    F64(f64),
    String(String),
    Seq(Vec<PlainValue>),
    Map(Vec<(String, PlainValue)>),
}

impl PlainValue {
    fn from_value(value: Value) -> Result<Self, String> {
        Ok(match value {
            Value::Null => Self::Null,
            Value::Bool(value) => Self::Bool(value),
            Value::Number(number) => plain_number(&number)?,
            Value::String(value) => Self::String(value),
            Value::Array(items) => Self::Seq(
                items
                    .into_iter()
                    .map(Self::from_value)
                    .collect::<Result<_, _>>()?,
            ),
            Value::Object(entries) => Self::Map(
                entries
                    .into_iter()
                    .map(|(key, value)| Ok((key, Self::from_value(value)?)))
                    .collect::<Result<_, String>>()?,
            ),
        })
    }
}

fn plain_number(number: &Number) -> Result<PlainValue, String> {
    if let Some(value) = number.as_u64() {
        Ok(PlainValue::U64(value))
    } else if let Some(value) = number.as_i64() {
        Ok(PlainValue::I64(value))
    } else {
        number
            .as_f64()
            .filter(|value| value.is_finite())
            .map(PlainValue::F64)
            .ok_or_else(|| format!("number {number} is out of range"))
    }
}

/// The deserializer over a [`PlainValue`].
pub struct Plain<E> {
    value: PlainValue,
    error: PhantomData<E>,
}

impl<E> Plain<E> {
    fn new(value: PlainValue) -> Self {
        Self {
            value,
            error: PhantomData,
        }
    }
    fn from_value(value: Value) -> Result<Self, String> {
        PlainValue::from_value(value).map(Self::new)
    }
}

impl<'de, E: de::Error> IntoDeserializer<'de, E> for PlainValue {
    type Deserializer = Plain<E>;
    fn into_deserializer(self) -> Plain<E> {
        Plain::new(self)
    }
}

impl<'de, E: de::Error> Deserializer<'de> for Plain<E> {
    type Error = E;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, E> {
        match self.value {
            PlainValue::Null => visitor.visit_unit(),
            PlainValue::Bool(value) => visitor.visit_bool(value),
            PlainValue::U64(value) => visitor.visit_u64(value),
            PlainValue::I64(value) => visitor.visit_i64(value),
            PlainValue::F64(value) => visitor.visit_f64(value),
            PlainValue::String(value) => visitor.visit_string(value),
            PlainValue::Seq(items) => {
                let mut seq = SeqDeserializer::new(items.into_iter());
                let value = visitor.visit_seq(&mut seq)?;
                seq.end()?;
                Ok(value)
            }
            PlainValue::Map(entries) => {
                let mut map = MapDeserializer::new(entries.into_iter());
                let value = visitor.visit_map(&mut map)?;
                map.end()?;
                Ok(value)
            }
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, E> {
        match self.value {
            PlainValue::Null => visitor.visit_none(),
            _ => visitor.visit_some(self),
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        visitor: V,
    ) -> Result<V::Value, E> {
        visitor.visit_newtype_struct(self)
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        name: &'static str,
        variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, E> {
        match self.value {
            PlainValue::String(variant) => visitor.visit_enum(variant.into_deserializer()),
            PlainValue::Map(entries) if entries.len() == 1 => {
                visitor.visit_enum(MapAccessDeserializer::new(MapDeserializer::new(
                    entries.into_iter(),
                )))
            }
            other => Plain::<E>::new(other).deserialize_any(EnumShapeRefused {
                name,
                variants,
                visitor: PhantomData::<V>,
            }),
        }
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf unit unit_struct seq tuple tuple_struct map struct
        identifier ignored_any
    }
}

/// Refuses a value that cannot name an enum variant, with serde's usual message.
struct EnumShapeRefused<V> {
    name: &'static str,
    variants: &'static [&'static str],
    visitor: PhantomData<V>,
}

impl<'de, V: Visitor<'de>> Visitor<'de> for EnumShapeRefused<V> {
    type Value = V::Value;
    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(
            formatter,
            "a variant of {} ({})",
            self.name,
            self.variants.join(", ")
        )
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors."
)]
mod tests {
    use super::*;

    #[test]
    fn numbers_reach_serde_as_plain_numbers() {
        let value: Value = serde_json::from_str(
            r#"{"u":18446744073709551615,"i":-3,"f":1.25,"z":0,"n":null,"s":["a",true]}"#,
        )
        .unwrap();
        let plain = PlainValue::from_value(value).unwrap();
        let PlainValue::Map(entries) = plain else {
            panic!("map expected");
        };
        let mut kinds: Vec<_> = entries
            .iter()
            .map(|(key, value)| format!("{key}={value:?}"))
            .collect();
        kinds.sort();
        assert_eq!(
            kinds,
            [
                "f=F64(1.25)",
                "i=I64(-3)",
                "n=Null",
                r#"s=Seq([String("a"), Bool(true)])"#,
                "u=U64(18446744073709551615)",
                "z=U64(0)",
            ]
        );
    }

    #[test]
    fn a_number_too_large_for_f64_is_refused_not_turned_into_infinity() {
        let Ok(value) = serde_json::from_str::<Value>("1e400") else {
            // Without arbitrary_precision serde_json refuses it while parsing.
            return;
        };
        assert!(PlainValue::from_value(value).is_err());
    }
}
