// The owners have already assembled these documents. Preserve their order,
// extensions and missing members, including invalid data for the UI to reject.
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

macro_rules! write_cell {
    ($map:ident, $key:literal, $v:ident, Text) => {
        if let Some(text) = $v.as_str() { $map.serialize_entry($key, text)? }
        else { $map.serialize_entry($key, $v)? }
    };
    ($map:ident, $key:literal, $v:ident, Flag) => {
        if let Some(flag) = $v.as_bool() { $map.serialize_entry($key, &flag)? }
        else { $map.serialize_entry($key, $v)? }
    };
    ($map:ident, $key:literal, $v:ident, Count) => {
        if let Some(count) = $v.as_u64() { $map.serialize_entry($key, &count)? }
        else { $map.serialize_entry($key, $v)? }
    };
    ($map:ident, $key:literal, $v:ident, [Text]) => {
        if let Ok(items) = <Vec<String> as serde::Deserialize>::deserialize($v) { $map.serialize_entry($key, &items)? }
        else { $map.serialize_entry($key, $v)? }
    };
    ($map:ident, $key:literal, $v:ident, [$item:ident]) => {
        if let Some(rows) = $v.as_array() {
            $map.serialize_entry($key, &rows.iter().map($item).collect::<Vec<_>>())?
        } else { $map.serialize_entry($key, $v)? }
    };
    ($map:ident, $key:literal, $v:ident, $item:ident) => {
        $map.serialize_entry($key, &$item($v))?
    };
}

macro_rules! documents {
    ($($name:ident { $($key:literal: $ty:tt $(=> $mode:ident)?),+ $(,)? }),+ $(,)?) => {
        $(
            struct $name<'a>(&'a Value);
            impl Serialize for $name<'_> {
                fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                    let Some(fields) = self.0.as_object() else { return self.0.serialize(serializer) };
                    let mut map = serializer.serialize_map(Some(fields.len()))?;
                    for (key, value) in fields {
                        match key.as_str() {
                            $($key => { write_cell!(map, $key, value, $ty); },)+
                            _ => map.serialize_entry(key, value)?,
                        }
                    }
                    map.end()
                }
            }
        )+
        #[cfg(test)]
        fn shapes() -> Value {
            json!({ $( (stringify!($name)): {
                $($key: [stringify!($ty), stringify!($($mode)?) ]),+
            } ),+ })
        }
    };
}
