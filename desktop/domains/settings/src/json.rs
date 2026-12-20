use crate::js_json::{self, JsValue as J, JsValueGuard};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::{
    fmt,
    ops::{Deref, Index, IndexMut},
};

/// A settings string, including isolated UTF-16 units. UTF-8 is an explicit
/// projection used only when inspecting scalar values. JSON uses the original units.
#[derive(Clone, Default, PartialEq, Eq, Hash)]
pub struct Text {
    units: Vec<u16>,
    utf8: String,
}
impl Text {
    pub fn from_units(units: Vec<u16>) -> Self {
        let utf8 = String::from_utf16_lossy(&units);
        Self { units, utf8 }
    }
    pub fn units(&self) -> &[u16] {
        &self.units
    }
    pub fn into_units(self) -> Vec<u16> {
        self.units
    }
    pub fn utf8(&self) -> &str {
        &self.utf8
    }
    pub fn is_empty(&self) -> bool {
        self.units.is_empty()
    }
    pub fn len(&self) -> usize {
        self.utf8.len()
    }
    pub fn unit_len(&self) -> usize {
        self.units.len()
    }
    pub fn has_unpaired_units(&self) -> bool {
        char::decode_utf16(self.units.iter().copied()).any(|c| c.is_err())
    }
    pub fn as_bytes(&self) -> &[u8] {
        self.utf8.as_bytes()
    }
    pub fn slice_units(&self, start: usize, end: usize) -> Self {
        Self::from_units(
            self.units[start.min(self.units.len())
                ..end.min(self.units.len()).max(start.min(self.units.len()))]
                .to_vec(),
        )
    }
    pub fn trim_units(&self) -> Self {
        let space = |v: &u16| matches!(v,0x09..=0x0d|0x20|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
        let start = self
            .units
            .iter()
            .position(|u| !space(u))
            .unwrap_or(self.units.len());
        let end = self
            .units
            .iter()
            .rposition(|u| !space(u))
            .map(|i| i + 1)
            .unwrap_or(start);
        Self::from_units(self.units[start..end].to_vec())
    }
    pub fn without_nuls(&self) -> Self {
        Self::from_units(self.units.iter().copied().filter(|u| *u != 0).collect())
    }
    /// Prefix using Array.from's code point iteration: a paired surrogate is
    /// one entry, while an isolated unit remains an isolated unit.
    pub fn prefix_scalars(&self, count: usize) -> Self {
        let mut end = 0;
        for _ in 0..count {
            if end >= self.units.len() {
                break;
            }
            if (0xd800..=0xdbff).contains(&self.units[end])
                && self
                    .units
                    .get(end + 1)
                    .is_some_and(|u| (0xdc00..=0xdfff).contains(u))
            {
                end += 2;
            } else {
                end += 1;
            }
        }
        self.slice_units(0, end)
    }
    pub fn collapse_whitespace(&self) -> Self {
        let mut units = Vec::new();
        let mut pending = false;
        for unit in self.units.iter().copied() {
            let white = matches!(unit,0x09..=0x0d|0x20|0xa0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff);
            if white {
                pending = !units.is_empty();
            } else {
                if pending {
                    units.push(32);
                    pending = false;
                }
                units.push(unit);
            }
        }
        Self::from_units(units)
    }
    pub fn join(values: &[Self], separator: &str) -> Self {
        let sep = separator.encode_utf16().collect::<Vec<_>>();
        let mut units = Vec::new();
        for (i, value) in values.iter().enumerate() {
            if i > 0 {
                units.extend(&sep);
            }
            units.extend(&value.units);
        }
        Self::from_units(units)
    }
    pub fn split_lines(&self) -> Vec<Self> {
        self.units
            .split(|u| *u == 10)
            .map(|s| Self::from_units(s.to_vec()))
            .collect()
    }
    pub fn json_source(&self) -> String {
        let mut output = String::new();
        for unit in char::decode_utf16(self.units.iter().copied()) {
            match unit {
                Ok(ch) => output.push(ch),
                Err(error) => output.push_str(&format!("\\u{:04x}", error.unpaired_surrogate())),
            }
        }
        output
    }
}
impl Deref for Text {
    type Target = str;
    fn deref(&self) -> &str {
        &self.utf8
    }
}
impl AsRef<[u8]> for Text {
    fn as_ref(&self) -> &[u8] {
        self.as_bytes()
    }
}
impl From<&str> for Text {
    fn from(s: &str) -> Self {
        Self::from_units(s.encode_utf16().collect())
    }
}
impl From<String> for Text {
    fn from(s: String) -> Self {
        Self::from(s.as_str())
    }
}
impl From<&String> for Text {
    fn from(s: &String) -> Self {
        Self::from(s.as_str())
    }
}
impl From<&Text> for Text {
    fn from(s: &Text) -> Self {
        s.clone()
    }
}
impl fmt::Display for Text {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.utf8)
    }
}
impl fmt::Debug for Text {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&js_json::stringify(&J::String(self.units.clone()), false))
    }
}
impl PartialEq<str> for Text {
    fn eq(&self, other: &str) -> bool {
        self.units.iter().copied().eq(other.encode_utf16())
    }
}
impl PartialEq<&str> for Text {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}
impl PartialEq<String> for Text {
    fn eq(&self, other: &String) -> bool {
        self == other.as_str()
    }
}
impl Serialize for Text {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let raw = serde_json::value::RawValue::from_string(js_json::stringify(
            &J::String(self.units.clone()),
            false,
        ))
        .map_err(serde::ser::Error::custom)?;
        raw.serialize(s)
    }
}
impl<'de> Deserialize<'de> for Text {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = JsonValue::deserialize(d)?;
        match value {
            JsonValue::String(s) => Ok(s),
            _ => Err(serde::de::Error::custom("expected string")),
        }
    }
}
#[derive(Clone, Debug, Default)]
pub struct JsonMap(Vec<(Text, JsonValue)>);
impl PartialEq for JsonMap {
    fn eq(&self, other: &Self) -> bool {
        self.0.len() == other.0.len()
            && self
                .0
                .iter()
                .all(|(key, value)| other.0.iter().any(|(k, v)| k == key && v == value))
    }
}
impl JsonMap {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn insert(&mut self, key: Text, value: JsonValue) -> Option<JsonValue> {
        if let Some((_, old)) = self.0.iter_mut().find(|(k, _)| *k == key) {
            Some(std::mem::replace(old, value))
        } else {
            self.0.push((key, value));
            None
        }
    }
    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut JsonValue> {
        self.0.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    pub fn contains_key(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn shift_remove(&mut self, key: impl Into<Text>) -> Option<JsonValue> {
        let key = key.into();
        self.0
            .iter()
            .position(|(k, _)| *k == key)
            .map(|i| self.0.remove(i).1)
    }
    pub fn into_values(self) -> impl Iterator<Item = JsonValue> {
        self.0.into_iter().map(|(_, v)| v)
    }
    pub fn iter(&self) -> impl Iterator<Item = (&Text, &JsonValue)> {
        self.0.iter().map(|(k, v)| (k, v))
    }
    pub fn extend(&mut self, other: Self) {
        for (k, v) in other.0 {
            self.insert(k, v);
        }
    }
}
impl FromIterator<(Text, JsonValue)> for JsonMap {
    fn from_iter<T: IntoIterator<Item = (Text, JsonValue)>>(iter: T) -> Self {
        let mut m = Self::new();
        for (k, v) in iter {
            m.insert(k, v);
        }
        m
    }
}
impl<'a> IntoIterator for &'a JsonMap {
    type Item = (&'a Text, &'a JsonValue);
    type IntoIter = std::iter::Map<
        std::slice::Iter<'a, (Text, JsonValue)>,
        fn(&(Text, JsonValue)) -> (&Text, &JsonValue),
    >;
    fn into_iter(self) -> Self::IntoIter {
        self.0.iter().map(|(k, v)| (k, v))
    }
}
impl IntoIterator for JsonMap {
    type Item = (Text, JsonValue);
    type IntoIter = std::vec::IntoIter<Self::Item>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}
impl Serialize for JsonMap {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        JsonValue::Object(self.clone()).serialize(s)
    }
}

#[derive(Clone, Debug, PartialEq, Default)]
pub enum JsonValue {
    #[default]
    Null,
    Bool(bool),
    Number(f64),
    String(Text),
    Array(Vec<JsonValue>),
    Object(JsonMap),
}
impl JsonValue {
    pub fn from_js(value: J) -> Self {
        match value {
            J::Null => Self::Null,
            J::Bool(v) => Self::Bool(v),
            J::Number(v) => Self::Number(v),
            J::String(v) => Self::String(Text::from_units(v)),
            J::Array(v) => Self::Array(v.into_iter().map(Self::from_js).collect()),
            J::Object(v) => {
                let mut m = JsonMap::new();
                for (k, v) in v {
                    m.insert(Text::from_units(k), Self::from_js(v));
                }
                Self::Object(m)
            }
        }
    }
    pub fn to_js(&self) -> J {
        match self {
            Self::Null => J::Null,
            Self::Bool(v) => J::Bool(*v),
            Self::Number(v) => J::Number(*v),
            Self::String(v) => J::String(v.units.clone()),
            Self::Array(v) => J::Array(v.iter().map(Self::to_js).collect()),
            Self::Object(v) => J::Object(
                v.iter()
                    .map(|(k, v)| (k.units.clone(), v.to_js()))
                    .collect(),
            ),
        }
    }
    #[allow(clippy::result_unit_err)]
    pub fn parse(source: &str) -> Result<Self, ()> {
        let raw = JsValueGuard::new(js_json::parse(source)?);
        let mut pending = vec![(&*raw, 0)];
        while let Some((v, depth)) = pending.pop() {
            if depth > 128 {
                return Err(());
            }
            match v {
                J::Array(a) => pending.extend(a.iter().map(|v| (v, depth + 1))),
                J::Object(a) => pending.extend(a.iter().map(|(_, v)| (v, depth + 1))),
                _ => {}
            }
        }
        Ok(Self::from_js((*raw).clone()))
    }
    pub fn to_serde_lossy(&self) -> serde_json::Value {
        match self {
            Self::Null => serde_json::Value::Null,
            Self::Bool(v) => serde_json::json!(v),
            Self::Number(v) => serde_json::from_str(&js_json::stringify(&J::Number(*v), false))
                .expect("serialized JSON number"),
            Self::String(v) => serde_json::json!(v.utf8()),
            Self::Array(v) => {
                serde_json::Value::Array(v.iter().map(Self::to_serde_lossy).collect())
            }
            Self::Object(v) => serde_json::Value::Object(
                v.iter()
                    .map(|(k, v)| (k.utf8().to_owned(), v.to_serde_lossy()))
                    .collect(),
            ),
        }
    }
    pub fn as_text(&self) -> Option<&Text> {
        if let Self::String(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        self.as_text().map(Text::utf8)
    }
    pub fn as_bool(&self) -> Option<bool> {
        if let Self::Bool(v) = self {
            Some(*v)
        } else {
            None
        }
    }
    pub fn as_f64(&self) -> Option<f64> {
        if let Self::Number(v) = self {
            Some(*v)
        } else {
            None
        }
    }
    pub fn as_u64(&self) -> Option<u64> {
        self.as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n < u64::MAX as f64)
            .map(|n| n as u64)
    }
    pub fn as_i64(&self) -> Option<i64> {
        self.as_f64()
            .filter(|n| {
                n.is_finite() && n.fract() == 0. && *n >= i64::MIN as f64 && *n < i64::MAX as f64
            })
            .map(|n| n as i64)
    }
    pub fn as_array_mut(&mut self) -> Option<&mut Vec<Self>> {
        if let Self::Array(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn as_object_mut(&mut self) -> Option<&mut JsonMap> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn is_number(&self) -> bool {
        matches!(self, Self::Number(_))
    }
    pub fn is_string(&self) -> bool {
        matches!(self, Self::String(_))
    }
    pub fn as_array(&self) -> Option<&Vec<Self>> {
        if let Self::Array(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn as_object(&self) -> Option<&JsonMap> {
        if let Self::Object(v) = self {
            Some(v)
        } else {
            None
        }
    }
    pub fn get(&self, key: &str) -> Option<&Self> {
        self.as_object()?.get(key)
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
    pub fn is_object(&self) -> bool {
        matches!(self, Self::Object(_))
    }
    pub fn is_array(&self) -> bool {
        matches!(self, Self::Array(_))
    }
    pub fn is_boolean(&self) -> bool {
        matches!(self, Self::Bool(_))
    }
}
impl fmt::Display for JsonValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&js_json::stringify(&self.to_js(), false))
    }
}
impl Index<&str> for JsonValue {
    type Output = Self;
    fn index(&self, key: &str) -> &Self {
        self.get(key).unwrap_or(&JsonValue::Null)
    }
}
impl Index<&&str> for JsonValue {
    type Output = Self;
    fn index(&self, key: &&str) -> &Self {
        &self[*key]
    }
}
impl Index<usize> for JsonValue {
    type Output = Self;
    fn index(&self, key: usize) -> &Self {
        self.as_array()
            .and_then(|v| v.get(key))
            .unwrap_or(&JsonValue::Null)
    }
}
impl IndexMut<&str> for JsonValue {
    fn index_mut(&mut self, key: &str) -> &mut Self {
        if self.is_null() {
            *self = Self::Object(JsonMap::new());
        }
        let Self::Object(map) = self else {
            panic!("object index")
        };
        if !map.contains_key(key) {
            map.insert(key.into(), Self::Null);
        }
        map.get_mut(key).unwrap()
    }
}
impl Serialize for JsonValue {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let raw = serde_json::value::RawValue::from_string(self.to_string())
            .map_err(serde::ser::Error::custom)?;
        raw.serialize(s)
    }
}
impl<'de> Deserialize<'de> for JsonValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let raw = Box::<serde_json::value::RawValue>::deserialize(d)?;
        Self::parse(raw.get()).map_err(|_| serde::de::Error::custom("invalid settings JSON"))
    }
}
impl From<serde_json::Value> for JsonValue {
    fn from(value: serde_json::Value) -> Self {
        Self::parse(&value.to_string()).expect("JSON value")
    }
}
impl PartialEq<bool> for JsonValue {
    fn eq(&self, b: &bool) -> bool {
        self.as_bool() == Some(*b)
    }
}
impl PartialEq<str> for JsonValue {
    fn eq(&self, s: &str) -> bool {
        self.as_text().is_some_and(|v| v == s)
    }
}
impl PartialEq<&str> for JsonValue {
    fn eq(&self, s: &&str) -> bool {
        self == *s
    }
}
impl PartialEq<String> for JsonValue {
    fn eq(&self, s: &String) -> bool {
        self == s.as_str()
    }
}
impl PartialEq<JsonValue> for String {
    fn eq(&self, value: &JsonValue) -> bool {
        value == self
    }
}
impl PartialEq<JsonValue> for Text {
    fn eq(&self, value: &JsonValue) -> bool {
        value.as_text() == Some(self)
    }
}
macro_rules! numeric_eq{($($ty:ty),*)=>{$(impl PartialEq<$ty> for JsonValue{fn eq(&self,n:&$ty)->bool{self.as_f64()==Some(*n as f64)}})*};}
numeric_eq!(usize, u64, u32, i32, i64);
pub fn to_value(value: &impl Serialize) -> JsonValue {
    JsonValue::parse(&serde_json::to_string(value).expect("settings JSON serialization"))
        .expect("serialized settings JSON")
}
#[macro_export]
macro_rules! lossless_json {
    (null)=>{$crate::json::JsonValue::Null};
    ([])=>{$crate::json::JsonValue::Array(Vec::new())};
    ({})=>{$crate::json::JsonValue::Object($crate::json::JsonMap::new())};
    ([$($tokens:tt)*])=>{$crate::json::JsonValue::Array($crate::lossless_json!(@items [];$($tokens)*,))};
    ({$($tokens:tt)*})=>{{let mut values=$crate::json::JsonMap::new();$crate::lossless_json!(@object values;$($tokens)*,);$crate::json::JsonValue::Object(values)}};
    (@items [$($done:expr,)*];)=>{vec![$($done,)*]};
    (@items [$($done:expr,)*];, $($rest:tt)*)=>{$crate::lossless_json!(@items [$($done,)*];$($rest)*)};
    (@items [$($done:expr,)*];null,$($rest:tt)*)=>{$crate::lossless_json!(@items [$($done,)*$crate::json::JsonValue::Null,];$($rest)*)};
    (@items [$($done:expr,)*];{$($inner:tt)*},$($rest:tt)*)=>{$crate::lossless_json!(@items [$($done,)*$crate::lossless_json!({$($inner)*}),];$($rest)*)};
    (@items [$($done:expr,)*];[$($inner:tt)*],$($rest:tt)*)=>{$crate::lossless_json!(@items [$($done,)*$crate::lossless_json!([$($inner)*]),];$($rest)*)};
    (@items [$($done:expr,)*];$value:expr,$($rest:tt)*)=>{$crate::lossless_json!(@items [$($done,)*$crate::json::to_value(&$value),];$($rest)*)};
    (@object $values:ident;)=>{};
    (@object $values:ident;,$($rest:tt)*)=>{$crate::lossless_json!(@object $values;$($rest)*);};
    (@object $values:ident;$key:literal:null,$($rest:tt)*)=>{$values.insert($key.into(),$crate::json::JsonValue::Null);$crate::lossless_json!(@object $values;$($rest)*);};
    (@object $values:ident;$key:literal:{$($inner:tt)*},$($rest:tt)*)=>{$values.insert($key.into(),$crate::lossless_json!({$($inner)*}));$crate::lossless_json!(@object $values;$($rest)*);};
    (@object $values:ident;$key:literal:[$($inner:tt)*],$($rest:tt)*)=>{$values.insert($key.into(),$crate::lossless_json!([$($inner)*]));$crate::lossless_json!(@object $values;$($rest)*);};
    (@object $values:ident;$key:literal:$value:expr,$($rest:tt)*)=>{$values.insert($key.into(),$crate::json::to_value(&$value));$crate::lossless_json!(@object $values;$($rest)*);};
    ($value:expr)=>{$crate::json::to_value(&$value)};
}
