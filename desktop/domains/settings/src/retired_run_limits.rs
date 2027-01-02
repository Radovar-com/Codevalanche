//! `composer.runMaxSteps` and `composer.runMaxTokens`, the per-run limits that left
//! Settings on 17 Oct 2026. Nothing in the app reads them as a limit. They stay in
//! the normal form of the file, so a file written before then opens as it did, with
//! the same revision, and keeps a number the person once chose.

use crate::json::{JsonMap as Map, JsonValue as Value};
use crate::lossless_json as json;

const KEYS: [&str; 2] = ["runMaxSteps", "runMaxTokens"];

/// A positive whole number, or null (off). `retired` is the default the old rows
/// wrote by themselves: it was never a choice.
pub(crate) fn read(v: &Value, retired: i64) -> Value {
    match v.as_f64() {
        Some(n) if n > 0. && n.fract() == 0. && n <= 9007199254740991. && n != retired as f64 => json!(n as i64),
        _ => Value::Null,
    }
}

/// The screens no longer know these two: a save that leaves them out keeps the file's.
pub(crate) fn keep(merged: &mut Map, imported: &Value, current: &Value) {
    let Some(sent) = imported.get("composer").filter(|v| v.is_object()) else { return };
    let mut composer = merged.get("composer").cloned().unwrap_or(Value::Null);
    for key in KEYS {
        if sent.get(key).is_none() {
            composer[key] = current["composer"][key].clone();
        }
    }
    merged.insert("composer".into(), composer);
}
