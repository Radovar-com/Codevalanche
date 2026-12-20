use crate::{AgentError, AgentResult};
use codevalanche_agent_control::{
    canonical_json,
    steer::{intent_key, run_key, validate_receipt, ReceiptPersistence, ReceiptTransaction},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
/// Native-only audit key capability. Never debugged, serialized, or generated implicitly.
pub struct ReceiptKey(String);
impl ReceiptKey {
    pub fn new(secret: String) -> AgentResult<Self> {
        if secret.len() < 32 {
            return Err(AgentError::new(
                500,
                "steer_store_configuration_invalid",
                "steer_store_configuration_invalid",
            ));
        }
        Ok(Self(secret))
    }
}
pub fn receipt_mac(key: &ReceiptKey, receipt: &Value) -> String {
    let mut block = [0u8; 64];
    let key = key.0.as_bytes();
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key))
    } else {
        block[..key.len()].copy_from_slice(key)
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(b"codevalanche.steer_receipt.v1\0");
    inner.update(canonical_json(receipt).as_bytes());
    let digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(digest);
    format!("{:x}", outer.finalize())
}
pub struct ReceiptStore {
    root: PathBuf,
    key: ReceiptKey,
}
/// The runtime's shared steer receipt authority over the store at `root`,
/// for compositions outside this crate.
pub fn shared(root: &Path, key: ReceiptKey) -> AgentResult<super::SharedReceipts> {
    Ok(std::sync::Mutex::new(
        codevalanche_agent_control::steer::ReceiptAuthority {
            persistence: ReceiptStore::open(root, key)?,
        },
    ))
}
impl ReceiptStore {
    pub fn open(root: &Path, key: ReceiptKey) -> AgentResult<Self> {
        if !root.is_absolute() {
            return Err(AgentError::new(
                500,
                "steer_store_configuration_invalid",
                "steer_store_configuration_invalid",
            ));
        }
        codevalanche_projects::fs::assert_physical_directory(root)?;
        Ok(Self {
            root: root.join("steer-receipts-v1"),
            key,
        })
    }
    fn checked(&self, run: &str, intent: &str) -> Result<PathBuf, String> {
        if ![run, intent].iter().all(|v| {
            v.len() == 64
                && v.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }) {
            return Err("steer_scope_invalid".into());
        }
        for folder in [&self.root, &self.root.join(run)] {
            std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
            codevalanche_projects::fs::assert_physical_directory(folder)
                .map_err(|e| e.to_string())?;
        }
        codevalanche_projects::fs::checked_path(&self.root, &format!("{run}/{intent}.json"), true)
            .map_err(|e| e.to_string())
    }
    fn load(&self, file: &Path, run: &str, intent: &str) -> Result<Option<Value>, String> {
        let meta = match std::fs::symlink_metadata(file) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 2_097_152 {
            return Err("steer_receipt_invalid".into());
        }
        let envelope: Value =
            serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
                .map_err(|_| "steer_receipt_invalid")?;
        let receipt = &envelope["receipt"];
        let signature = envelope["mac"].as_str().ok_or("steer_receipt_invalid")?;
        let expected = receipt_mac(&self.key, receipt);
        if envelope.as_object().is_none_or(|m| m.len() != 2)
            || signature.len() != expected.len()
            || signature
                .bytes()
                .zip(expected.bytes())
                .fold(0u8, |a, (x, y)| a | (x ^ y))
                != 0
            || run_key(&receipt["scope"]) != run
            || intent_key(&receipt["scope"]) != intent
        {
            return Err("steer_receipt_invalid".into());
        }
        validate_receipt(
            receipt,
            &receipt["scope"],
            receipt["message"].as_str().ok_or("steer_receipt_invalid")?,
        )
        .map_err(|_| "steer_receipt_invalid")?;
        Ok(Some(receipt.clone()))
    }
}
impl ReceiptPersistence for ReceiptStore {
    fn transaction(
        &mut self,
        run: &str,
        intent: &str,
        operation: &mut dyn FnMut(Option<Value>, usize) -> Result<ReceiptTransaction, String>,
    ) -> Result<Value, String> {
        let file = self.checked(run, intent)?;
        let _guard = codevalanche_agent_durable_writer::FileLock::take(
            file.parent().unwrap().join(".write.lock"),
        )?;
        let existing = self.load(&file, run, intent)?;
        let count = std::fs::read_dir(file.parent().unwrap())
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|s| s == "json"))
            .count();
        let tx = operation(existing, count)?;
        if let Some(receipt) = tx.commit {
            validate_receipt(
                &receipt,
                &receipt["scope"],
                receipt["message"].as_str().ok_or("steer_receipt_invalid")?,
            )?;
            if run_key(&receipt["scope"]) != run || intent_key(&receipt["scope"]) != intent {
                return Err("steer_scope_mismatch".into());
            }
            let mac = receipt_mac(&self.key, &receipt);
            codevalanche_projects::fs::write_json(&file, &json!({"receipt":receipt,"mac":mac}))
                .map_err(|e| e.to_string())?;
        }
        Ok(tx.output)
    }
}
