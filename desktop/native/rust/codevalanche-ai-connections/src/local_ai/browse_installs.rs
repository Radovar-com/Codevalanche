//! The Browse (discovery) installs this profile registered, read the way
//! `listCodevalancheDesktopLocalAiBrowseInstalls` reads them: one file under
//! the user data root, its format checked, every entry passed through
//! `readSpec` (an entry that fails is dropped, the rest kept), and nothing
//! repaired. `find` is `findCodevalancheDesktopLocalAiBrowseInstall`; the
//! projection fields are the ones `projectCodevalancheBrowseInstallAsCatalogModel`
//! gives the context, autotune and label readers.
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const FILE: &str = "codevalanche-local-ai-browse-installs.json";
pub const FORMAT: &str = "codevalanche-local-ai-browse-installs/v1";

/// One readable install (`CodevalancheDesktopLocalAiBrowseInstallSpec`), the
/// fields a run or the engine start reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowseInstall {
    pub model_id: String,
    pub tag: String,
    pub id: String,
    pub display_name: String,
    pub size_bytes: u64,
    pub context_length: Option<u64>,
}

impl BrowseInstall {
    /// `label` of the catalog projection.
    pub fn label(&self) -> String {
        super::local_model_display_name(&self.display_name)
    }
}

pub fn path(user_data_root: &Path) -> PathBuf {
    user_data_root.join(FILE)
}

fn safe_positive(value: &Value) -> Option<u64> {
    value.as_f64().filter(|n| n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0).map(|n| n as u64)
}

/// `readSpec`.
fn read_spec(value: &Value) -> Option<BrowseInstall> {
    let record = value.as_object()?;
    let required = |key: &str| {
        record
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| !crate::trim_ecma(text).is_empty())
            .map(str::to_owned)
    };
    let model_id = required("modelId")?;
    let tag = required("tag")?;
    let id = required("id")?;
    for key in ["repoId", "file", "quant", "revision", "registeredAt"] {
        required(key)?;
    }
    let sha256 = required("sha256")?;
    let display_name = required("displayName")?;
    let url = required("url")?;
    let size_bytes = record.get("sizeBytes").and_then(safe_positive)?;
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return None;
    }
    if !url.starts_with("https://huggingface.co/") {
        return None;
    }
    Some(BrowseInstall {
        model_id,
        tag,
        id,
        display_name,
        size_bytes,
        context_length: record.get("contextLength").and_then(safe_positive),
    })
}

/// `listCodevalancheDesktopLocalAiBrowseInstalls`: a missing, unreadable or
/// foreign file lists nothing.
pub fn list(user_data_root: &Path) -> Vec<BrowseInstall> {
    let Ok(bytes) = std::fs::read(path(user_data_root)) else { return Vec::new() };
    // `JSON.parse(readFileSync(path, "utf8"))`: a BOM is not stripped, so a
    // file that starts with one does not parse.
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else { return Vec::new() };
    if parsed.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Vec::new();
    }
    let Some(installs) = parsed.get("installs").and_then(Value::as_array) else { return Vec::new() };
    installs.iter().filter_map(read_spec).collect()
}

/// `findCodevalancheDesktopLocalAiBrowseInstall(reference)`: model id, tag or
/// store id, the first entry that matches.
pub fn find(user_data_root: &Path, reference: &str) -> Option<BrowseInstall> {
    list(user_data_root)
        .into_iter()
        .find(|install| install.model_id == reference || install.tag == reference || install.id == reference)
}
