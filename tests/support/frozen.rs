//! Compares the recorded answers of the removed TypeScript engine with the answers of today's code.
//! All rows are read before the test fails; a row that is meant to differ is named with its reason.
#![allow(dead_code)]
use serde_json::Value;

/// The recordings name folders such as `/fixture`, a whole path on the system they were made on. On
/// Windows a whole path starts with a drive, and the code rightly refuses one without it. The
/// recorded question and the recorded answer get the drive together; nothing else in them changes.
pub fn on_this_system(recorded: &str, folder: &str) -> String {
    recorded.replace(folder, &here(folder))
}
/// One recorded folder, as a whole path of this system.
pub fn here(folder: &str) -> String {
    match cfg!(windows) {
        true => format!("C:{folder}"),
        false => folder.to_owned(),
    }
}

#[derive(Default)]
pub struct Frozen {
    rows: usize,
    differences: Vec<(String, String)>,
}
impl Frozen {
    pub fn row(&mut self, name: &str, frozen: &Value, native: &Value) {
        self.rows += 1;
        if frozen != native {
            let (frozen, native) = (frozen.to_string(), native.to_string());
            let at = frozen.chars().zip(native.chars()).take_while(|(old, new)| old == new).count();
            let around = |text: &str| text.chars().skip(at.saturating_sub(160)).take(500).collect::<String>();
            self.differences.push((name.to_owned(), format!("{name} (from character {at})\n  frozen {}\n  native {}", around(&frozen), around(&native))));
        }
    }
    /// One row for each value inside the answer, so that a difference names its field; a field that
    /// is missing on one side is not the same as `null`.
    pub fn fields(&mut self, name: &str, frozen: Option<&Value>, native: Option<&Value>) {
        match (frozen, native) {
            (Some(Value::Object(a)), Some(Value::Object(b))) if !a.is_empty() || !b.is_empty() => {
                for key in a.keys().chain(b.keys().filter(|key| !a.contains_key(*key))) {
                    self.fields(&format!("{name}.{key}"), a.get(key), b.get(key));
                }
            }
            (Some(Value::Array(a)), Some(Value::Array(b))) if !a.is_empty() || !b.is_empty() => {
                for index in 0..a.len().max(b.len()) {
                    self.fields(&format!("{name}[{index}]"), a.get(index), b.get(index));
                }
            }
            _ => {
                let missing = Value::from("<missing>");
                self.row(name, frozen.unwrap_or(&missing), native.unwrap_or(&missing));
            }
        }
    }
    /// The same answer as text: key order and escapes count too.
    pub fn text(&mut self, name: &str, frozen: &str, native: &str) {
        self.row(name, &Value::from(frozen), &Value::from(native));
    }
    pub fn same(self) {
        self.same_except(&[]);
    }
    /// Exactly the named rows differ, each for its reason: one that becomes equal again fails too.
    pub fn same_except(self, known: &[(&str, &str)]) {
        assert!(self.rows > 0, "the recording has no rows");
        let expected = |name: &str| known.iter().any(|(row, _)| *row == name);
        let new: Vec<_> = self.differences.iter().filter(|(name, _)| !expected(name)).map(|(_, text)| text.as_str()).collect();
        assert!(new.is_empty(), "{} of {} rows differ\n{}", new.len(), self.rows, new.join("\n"));
        for (row, reason) in known {
            assert!(self.differences.iter().any(|(name, _)| name == row), "{row} is equal again, though: {reason}");
        }
    }
}
