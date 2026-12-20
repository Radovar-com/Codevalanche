use super::*;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
pub const RECEIPT_FORMAT: &str = "codevalanche-voice-model-receipt/v1";
pub const ACTIVE_FORMAT: &str = "codevalanche-voice-active-model/v1";
pub const DEFAULT_MODEL: &str = "whisper-large-v3-turbo-q5";
#[derive(Clone)]
pub struct ModelStore {
    pub root: PathBuf,
    pub variants: Vec<catalog::Variant>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPaths {
    pub store_root: PathBuf,
    pub model_dir: PathBuf,
    pub receipt_path: PathBuf,
    pub artifact_path: PathBuf,
    pub staging_root: PathBuf,
    pub staging_dir: PathBuf,
    pub staging_artifact_path: PathBuf,
    pub staging_receipt_path: PathBuf,
    pub lock_path: PathBuf,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub format: String,
    pub model_id: String,
    pub repo: String,
    pub file: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub installed_at: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub model_id: String,
    pub size_bytes: u64,
    pub installed_at: String,
}
fn segment(value: &str, label: &str) -> Result<()> {
    if value.is_empty()
        || matches!(value, "." | "..")
        || value.contains(['/', '\\'])
        || Path::new(value).is_absolute()
    {
        Err(refusal("artifact-invalid",format!("The speech-model catalog's {label} \"{value}\" is not a plain file name, so Codevalanche refuses to resolve a path from it.")))
    } else {
        Ok(())
    }
}
impl ModelStore {
    pub fn new(root: PathBuf, variants: Vec<catalog::Variant>) -> Self {
        Self { root, variants }
    }
    pub fn variant(&self, id: &str) -> Result<&catalog::Variant> {
        self.variants.iter().find(|v| v.id == id).ok_or_else(|| {
            refusal(
                "unknown-model",
                format!("Codevalanche has no speech engine called \"{id}\"."),
            )
        })
    }
    pub fn admit(&self, id: &str) -> Result<catalog::Variant> {
        let v = self.variant(id)?;
        if v.digest_status != "captured" || v.sha256.as_ref().is_none_or(|s| s.is_empty()) {
            return Err(refusal("digest-uncaptured","This engine has no verified checksum yet, so Codevalanche will not download it. Run scripts/capture-codevalanche-voice-model-digests.mjs."));
        }
        Ok(v.clone())
    }
    pub fn paths(&self, id: &str) -> Result<ModelPaths> {
        let v = self.variant(id)?;
        segment(&v.id, "model id")?;
        segment(&v.file, "file name")?;
        if !self.root.is_absolute() {
            return Err(refusal(
                "artifact-invalid",
                "Speech model storage must be absolute.",
            ));
        }
        let model = self.root.join(id);
        let staging_root = self.root.join(".staging");
        let staged = staging_root.join(id);
        Ok(ModelPaths {
            store_root: self.root.clone(),
            receipt_path: model.join("model.json"),
            artifact_path: model.join(&v.file),
            model_dir: model,
            staging_artifact_path: staged.join(&v.file),
            staging_receipt_path: staged.join("model.json"),
            staging_dir: staged,
            staging_root,
            lock_path: self.root.join(".locks").join(format!("{id}.lock")),
        })
    }
    pub fn receipt(&self, id: &str) -> Result<Option<Receipt>> {
        let variant = match self.variants.iter().find(|v| v.id == id) {
            Some(v) => v,
            None => return Ok(None),
        };
        let paths = self.paths(id)?;
        if !self.root.exists() {
            return Ok(None);
        }
        let read = (|| -> Result<Option<Receipt>> {
            let Some(bytes) = fs::read(&self.root, &format!("{id}/model.json"))? else {
                return Ok(None);
            };
            let Ok(mut receipt) = serde_json::from_slice::<Receipt>(&bytes) else {
                return Ok(None);
            };
            if !matches!(
                receipt.format.as_str(),
                RECEIPT_FORMAT | "creator-voice-model-receipt/v1"
            ) || receipt.model_id != id
                || receipt.repo != variant.repo
                || receipt.file != variant.file
                || receipt.size_bytes == 0
                || receipt.size_bytes > 9007199254740991
                || receipt.sha256.len() != 64
                || !receipt
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || chrono::DateTime::parse_from_rfc3339(&receipt.installed_at).is_err()
            {
                return Ok(None);
            }
            let file = fs::path(&self.root, &format!("{id}/{}", variant.file), false)?;
            let Ok(meta) = std::fs::symlink_metadata(&file) else {
                return Ok(None);
            };
            if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != receipt.size_bytes
            {
                return Ok(None);
            }
            receipt.format = RECEIPT_FORMAT.into();
            let _ = paths;
            Ok(Some(receipt))
        })();
        Ok(read.unwrap_or(None))
    }
    pub fn installed(&self) -> Result<Vec<Installed>> {
        let mut result = Vec::new();
        for v in &self.variants {
            if let Ok(Some(r)) = self.receipt(&v.id) {
                result.push(Installed {
                    model_id: r.model_id,
                    size_bytes: r.size_bytes,
                    installed_at: r.installed_at,
                });
            }
        }
        Ok(result)
    }
    pub fn artifact(&self, id: &str) -> Result<Option<PathBuf>> {
        Ok(self
            .receipt(id)?
            .map(|_| self.paths(id).unwrap().artifact_path))
    }
    pub fn selected(&self) -> Result<Option<String>> {
        let installed = self.installed()?;
        if installed.is_empty() {
            return Ok(None);
        }
        let selected = fs::json(&self.root, "active.json")
            .ok()
            .flatten()
            .filter(|v| {
                matches!(
                    v["format"].as_str(),
                    Some(ACTIVE_FORMAT | "creator-voice-active-model/v1")
                )
            })
            .and_then(|v| v["modelId"].as_str().map(String::from));
        if let Some(id) = selected.filter(|id| installed.iter().any(|m| m.model_id == *id)) {
            return Ok(Some(id));
        }
        Ok(Some(
            installed
                .iter()
                .find(|m| m.model_id == DEFAULT_MODEL)
                .unwrap_or(&installed[0])
                .model_id
                .clone(),
        ))
    }
    pub fn select(&self, id: &str, now: &str) -> Result<()> {
        let v = self.variant(id)?;
        if self.receipt(id)?.is_none() {
            return Err(refusal(
                "not-installed",
                format!(
                    "{} is not installed, so it cannot be made the active speech engine.",
                    v.label
                ),
            ));
        }
        fs::ensure(&self.root)?;
        self.write_pretty(
            "active.json",
            &json!({"format":ACTIVE_FORMAT,"modelId":id,"selectedAt":now}),
        )
    }
    pub fn write_pretty(&self, relative: &str, value: &Value) -> Result<()> {
        fs::ensure(&self.root)?;
        let mut bytes = codevalanche_projects::fs::json_stringify(value, true).into_bytes();
        bytes.push(b'\n');
        fs::write(&self.root, relative, &bytes)
    }
    pub fn footprint(&self, id: &str) -> Result<(u64, u64)> {
        let v = self.variant(id)?;
        let measure = |relative: &str| -> u64 {
            if !self.root.exists() {
                return 0;
            }
            fs::path(&self.root, relative, false)
                .ok()
                .and_then(|p| std::fs::symlink_metadata(p).ok())
                .filter(|m| m.is_file() && !m.file_type().is_symlink())
                .map_or(0, |m| m.len())
        };
        Ok((
            measure(&format!("{id}/{}", v.file)),
            measure(&format!(".staging/{id}/{}", v.file)),
        ))
    }
    pub fn remove(&self, id: &str) -> Result<()> {
        let v = self.variant(id)?;
        let paths = self.paths(id)?;
        if !paths.model_dir.exists() && !paths.staging_dir.exists() {
            return Err(refusal(
                "not-installed",
                format!("{} is not installed.", v.label),
            ));
        }
        let _lock = super::model_lock::ModelLock::acquire(&self.root, id)?;
        for relative in [id.to_string(), format!(".staging/{id}")] {
            let target = fs::path(&self.root, &relative, true)?;
            if target.exists() {
                codevalanche_projects::fs::assert_physical_directory(&target)?;
                std::fs::remove_dir_all(target)?;
            }
        }
        Ok(())
    }
    pub fn staged_jobs(&self, live: &[String]) -> Result<Vec<Value>> {
        let mut jobs = Vec::new();
        for v in &self.variants {
            if live.contains(&v.id) {
                continue;
            }
            let Ok((installed, staged)) = self.footprint(&v.id) else {
                continue;
            };
            if installed > 0 || staged == 0 {
                continue;
            }
            jobs.push(json!({"modelId":v.id,"phase":"absent","receivedBytes":staged,"totalBytes":v.size_bytes,"percent":percent(staged,v.size_bytes),"bytesPerSecond":null,"etaSeconds":null,"error":null,"resumable":true}));
        }
        Ok(jobs)
    }
}
pub(super) fn percent(bytes: u64, total: u64) -> f64 {
    if total == 0 {
        0.0
    } else {
        ((bytes as f64 / total as f64 * 1000.0).round() / 10.0).min(100.0)
    }
}
