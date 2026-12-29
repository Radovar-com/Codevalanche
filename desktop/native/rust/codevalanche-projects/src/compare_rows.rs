//! Lines of one compared file, with the unchanged stretches shortened for the preview.
use serde_json::{json, Value};

#[derive(Clone)]
pub(super) struct Row {
    pub(super) kind: &'static str,
    pub(super) value: String,
    pub(super) old: Option<usize>,
    pub(super) new: Option<usize>,
    pub(super) oc: usize,
    pub(super) nc: usize,
}
impl Row {
    pub(super) fn json(&self) -> Value {
        json!({"type":self.kind,"value":self.value})
    }
}
pub(super) fn trimmed(rows: &[Row]) -> Vec<Value> {
    let mut out = vec![];
    let mut i = 0;
    while i < rows.len() {
        if rows[i].kind != "context" {
            out.push(rows[i].json());
            i += 1;
            continue;
        }
        let start = i;
        while i < rows.len() && rows[i].kind == "context" {
            i += 1
        }
        let block = &rows[start..i];
        if start == 0 || i == rows.len() {
            out.extend(block[block.len().saturating_sub(3)..].iter().map(Row::json));
        } else if block.len() <= 6 {
            out.extend(block.iter().map(Row::json));
        } else {
            out.extend(block[..3].iter().map(Row::json));
            out.push(json!({"type":"context","value":"..."}));
            out.extend(block[block.len() - 3..].iter().map(Row::json));
        }
    }
    out.truncate(120);
    out
}
