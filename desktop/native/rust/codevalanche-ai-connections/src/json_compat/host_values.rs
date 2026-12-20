//! Explicit typed copies at the boundary with ordinary host JSON. Map keys
//! never acquire the private parser's synthetic-number meaning.
macro_rules! bridge {
    ($name:ident, $source:ident, $target:ident, $number:expr) => {
        pub fn $name(value: &$source::Value) -> $target::Value {
            use $source::Value as Source;
            use $target::Value as Target;
            enum Work<'a> {
                Value(&'a Source),
                Array(usize),
                Object(Vec<String>),
            }
            let mut work = vec![Work::Value(value)];
            let mut output = Vec::new();
            while let Some(item) = work.pop() {
                match item {
                    Work::Value(Source::Array(values)) => {
                        work.push(Work::Array(values.len()));
                        work.extend(values.iter().rev().map(Work::Value));
                    }
                    Work::Value(Source::Object(values)) => {
                        work.push(Work::Object(values.keys().cloned().collect()));
                        work.extend(values.values().rev().map(Work::Value));
                    }
                    Work::Value(Source::Null) => output.push(Target::Null),
                    Work::Value(Source::Bool(value)) => output.push(Target::Bool(*value)),
                    Work::Value(Source::String(value)) => {
                        output.push(Target::String(value.clone()))
                    }
                    Work::Value(Source::Number(value)) => output.push(($number)(value)),
                    Work::Array(count) => {
                        let values = output.split_off(output.len() - count);
                        output.push(Target::Array(values));
                    }
                    Work::Object(keys) => {
                        let values = output.split_off(output.len() - keys.len());
                        output.push(Target::Object(keys.into_iter().zip(values).collect()));
                    }
                }
            }
            output.pop().expect("one copied JSON root")
        }
    };
}
// Host JSON is the ordinary `serde_json` crate, whose feature set is unified
// across the whole build: in the composed shell FN-4 enables
// `arbitrary_precision`, `preserve_order`, `float_roundtrip` and `raw_value` on
// it. Under `arbitrary_precision` a host `Number` keeps its source literal
// ("1e2", "1.50", "-0", even "1e400"), so copying it by text would carry that
// literal into FN-2 and out again. Numbers therefore cross by value, with the
// classification plain serde_json gives a literal: exact u64/i64 integers stay
// integers, "-0" and everything else become the nearest finite f64, and a
// non-finite value becomes FN-2's overflow number (JSON.stringify null) on the
// way in and host `null` on the way out. Map order needs no rule: FN-2 maps are
// sorted, so `preserve_order` on the host sees insertion order == sorted order.
fn from_host_number(number: &host_json::Number) -> serde_json::Value {
    if let Some(value) = number.as_u64() {
        return serde_json::Value::Number(value.into());
    }
    if let Some(value) = number.as_i64().filter(|value| *value != 0) {
        return serde_json::Value::Number(value.into());
    }
    match number.as_f64().and_then(serde_json::Number::from_f64) {
        Some(value) => serde_json::Value::Number(value),
        // Only an arbitrary_precision host can hold a literal outside f64.
        None => number
            .to_string()
            .parse::<serde_json::Number>()
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
    }
}
fn to_host_number(number: &serde_json::Number) -> host_json::Value {
    if let Some(value) = number.as_u64() {
        return host_json::Value::Number(value.into());
    }
    if let Some(value) = number.as_i64().filter(|value| *value != 0) {
        return host_json::Value::Number(value.into());
    }
    number
        .as_f64()
        .and_then(host_json::Number::from_f64)
        .map(host_json::Value::Number)
        .unwrap_or(host_json::Value::Null)
}
bridge!(from_host, host_json, serde_json, from_host_number);
bridge!(to_host, serde_json, host_json, to_host_number);
