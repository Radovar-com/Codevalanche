//! The text an editor save left on disk, when it is not the text it sent.
use crate::{files::tree, fs};
use serde_json::{json, Value};
use std::path::Path;

/// A file keeps its byte-order mark and its line endings, so a save may write
/// more than the editor sent. The answer then carries the written text: the
/// editor compares the file with it, and would take its own save for a change
/// made outside. A file changed again since is left to the editor's next look.
pub(in crate::files) fn answer(root: &Path, result: &Value, raw: &str) -> Value {
    let mut out = json!({"ok":true,"workspace":result["workspace"],"path":raw});
    if let Some(text) = written(root, result) {
        out["content"] = json!(text);
    }
    out
}

fn written(root: &Path, result: &Value) -> Option<String> {
    let file = &result["mutationReceipt"]["files"][0];
    let (false, Some(path)) = (file["verified"] != false, file["relativePath"].as_str()) else { return None };
    let text = std::fs::read_to_string(fs::checked_path(root, path, false).ok()?).ok()?;
    (file["actualContentSha256"] == tree::hash(text.as_bytes())).then_some(text)
}
