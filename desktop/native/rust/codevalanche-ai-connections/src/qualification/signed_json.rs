use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::fmt;

#[cfg(test)]
mod fn2_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-signed-json.rs"
    ));
}

pub(super) fn parse(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    let mut tokens = value_tokens(bytes);
    let mut parser = serde_json::Deserializer::from_slice(bytes);
    let result = Unique {
        tokens: &mut tokens,
    }
    .deserialize(&mut parser)?;
    parser.end()?;
    if !tokens.is_empty() {
        return Err(de::Error::custom("signed JSON token order"));
    }
    Ok(result)
}

enum Token<'a> {
    Number(&'a [u8]),
    Other,
}
/// Classify raw value starts only; serde still validates every byte of JSON.
/// This keeps typed numeric deserialization independent of Cargo's unified
/// arbitrary_precision feature, whose deserialize_any number path is a map.
/// Quoted keys are excluded; duplicate decoded keys remain the visitor's job.
fn value_tokens(bytes: &[u8]) -> VecDeque<Token<'_>> {
    let mut tokens = VecDeque::new();
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'"' => {
                at += 1;
                while at < bytes.len() {
                    match bytes[at] {
                        b'\\' => at = at.saturating_add(2).min(bytes.len()),
                        b'"' => {
                            at += 1;
                            break;
                        }
                        _ => at += 1,
                    }
                }
                let mut next = at;
                while bytes.get(next).is_some_and(|b| b" \t\r\n".contains(b)) {
                    next += 1;
                }
                if bytes.get(next) != Some(&b':') {
                    tokens.push_back(Token::Other);
                }
            }
            b'{' | b'[' => {
                tokens.push_back(Token::Other);
                at += 1;
            }
            b'-' | b'0'..=b'9' => {
                let start = at;
                while bytes
                    .get(at)
                    .is_some_and(|b| b"0123456789+-.eE".contains(b))
                {
                    at += 1;
                }
                tokens.push_back(Token::Number(&bytes[start..at]));
            }
            b't' | b'n' => {
                tokens.push_back(Token::Other);
                at = (at + 4).min(bytes.len());
            }
            b'f' => {
                tokens.push_back(Token::Other);
                at = (at + 5).min(bytes.len());
            }
            _ => at += 1,
        }
    }
    tokens
}
struct Unique<'a, 'input> {
    tokens: &'a mut VecDeque<Token<'input>>,
}
impl<'de> DeserializeSeed<'de> for Unique<'_, '_> {
    type Value = Value;
    fn deserialize<D: de::Deserializer<'de>>(self, parser: D) -> Result<Value, D::Error> {
        match self
            .tokens
            .pop_front()
            .ok_or_else(|| de::Error::custom("signed JSON token order"))?
        {
            Token::Number(token) => {
                // Typed numeric methods never expose arbitrary_precision's
                // synthetic private map. Retain the original integer-vs-float
                // token distinction and exactly the existing visitor policy.
                if token == b"-0" || token.iter().any(|b| b".eE".contains(b)) {
                    let value = f64::deserialize(parser)?;
                    self.visit_f64(value)
                } else if token.starts_with(b"-") {
                    let value = i64::deserialize(parser)?;
                    self.visit_i64(value)
                } else {
                    let value = u64::deserialize(parser)?;
                    self.visit_u64(value)
                }
            }
            // Retain serde_json's existing recursion budget; do not narrow the
            // previously supported signed-document domain with a separate cap.
            Token::Other => parser.deserialize_any(self),
        }
    }
}
impl<'de> Visitor<'de> for Unique<'_, '_> {
    type Value = Value;
    fn expecting(&self, out: &mut fmt::Formatter) -> fmt::Result {
        out.write_str("unambiguous signed JSON")
    }
    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
        if v.unsigned_abs() > 9_007_199_254_740_991 {
            return Err(E::custom("safe JSON integer"));
        }
        Ok(v.into())
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
        if v > 9_007_199_254_740_991 {
            return Err(E::custom("safe JSON integer"));
        }
        Ok(v.into())
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        if v.abs() > 9_007_199_254_740_991.0 {
            return Err(E::custom("safe JSON number"));
        }
        serde_json::Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("finite JSON number"))
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_string<E: de::Error>(self, v: String) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(value) = seq.next_element_seed(Unique {
            tokens: &mut *self.tokens,
        })? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut values = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(de::Error::custom("duplicate signed JSON key"));
            }
            values.insert(
                key,
                map.next_value_seed(Unique {
                    tokens: &mut *self.tokens,
                })?,
            );
        }
        Ok(Value::Object(values))
    }
}
