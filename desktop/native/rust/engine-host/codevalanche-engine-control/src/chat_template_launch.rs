//! Which chat template a llama-server launch renders with (R16 / H-L10B-08).
//!
//! The GGUF of DeepSeek-R1-Distill-Qwen-14B embeds a template that never reads
//! `tools`, so the model saw none of the tools a harness sent. The catalog binds
//! llama.cpp's own `llama-cpp-deepseek-r1.jinja` (b10453, vendored, pinned) to
//! that artifact's EXACT digest. This module decides, per launch, whether the
//! bytes being launched are those bytes, and if so hands the engine host the
//! shipped template file with its pin — verified here first, so a missing or
//! corrupt template is a typed refusal before any process exists.
//!
//! DIGEST, NEVER TAG. A binding applies when (1) the catalog binds a template
//! to the entry's declared digest and (2) the VERIFIED digest of the installed
//! bytes — the registry record's for an import, else the store receipt the
//! transfer lane wrote after hashing the download — is that same digest. A
//! superseded install, or any other bytes under the same tag, gets no binding
//! and runs on its own template, exactly as before.
//!
//! Format fidelity only: nothing here adds an instruction, filters a tool or
//! refuses a model.

use std::path::Path;

use crate::catalog::{CatalogChatTemplate, CatalogEntry};
use crate::runtime::RuntimeRefusal;

/// A template bound to the weights being launched, and the pin its bytes must
/// hash to (64 lowercase hex characters).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ChatTemplateFile {
    pub(crate) path: String,
    pub(crate) sha256: String,
}

fn is_sha256_pin(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Prove the template is the file its pin names. The host proves it again at
/// every spawn, so a respawn after the file changed is refused there.
fn verify_chat_template_file(template: &ChatTemplateFile) -> Result<(), String> {
    if !is_sha256_pin(&template.sha256) {
        return Err(format!("{:?} is not a SHA-256 pin", template.sha256));
    }
    let path = Path::new(&template.path);
    let metadata = std::fs::metadata(path).map_err(|error| format!("{:?} is unreadable ({error})", template.path))?;
    if !metadata.is_file() || metadata.len() > 1024 * 1024 {
        return Err(format!("{:?} is not a regular template file", template.path));
    }
    let bytes = std::fs::read(path).map_err(|error| format!("{:?} could not be read ({error})", template.path))?;
    let observed = codevalanche_sha256::sha256_hex(&bytes);
    if observed != template.sha256 {
        return Err(format!("{:?} hashes to {observed}, not its pin {}", template.path, template.sha256));
    }
    Ok(())
}

/// The directory the shipped templates live in, computed by the parent
/// (`resources/runtime/chat-templates` packaged, `desktop/chat-templates` in a
/// checkout) and handed down, like every other path this process launches with.
pub(crate) const CHAT_TEMPLATE_DIR_ENV: &str = "CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR";

/// The verified digest of the bytes a launch of `entry` loads, if one is on
/// record. `None` means no binding can be proven, so none is applied.
pub(crate) fn installed_artifact_sha256(store_root: &Path, entry: &CatalogEntry) -> Option<String> {
    if let Some(record) = crate::runtime_registry_record(store_root, entry) {
        return Some(record.sha256);
    }
    let receipt = crate::transfer::final_model_dir(store_root, entry).join("model.json");
    let parsed: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(receipt).ok()?).ok()?;
    let sha256 = parsed.get("sha256")?.as_str()?.to_ascii_lowercase();
    is_sha256_pin(&sha256).then_some(sha256)
}

/// The catalog's template binding for exactly these GGUF bytes.
pub(crate) fn binding_for_gguf(catalog: &[CatalogEntry], gguf_sha256: &str) -> Option<CatalogChatTemplate> {
    catalog
        .iter()
        .filter_map(|entry| entry.chat_template.as_ref())
        .find(|binding| binding.gguf_sha256 == gguf_sha256)
        .cloned()
}

fn catalog() -> Result<Vec<CatalogEntry>, RuntimeRefusal> {
    let selected = crate::runtime::configured_environment::var("CODEVALANCHE_ENGINE_CONTROL_CATALOG_PATH")
        .ok().filter(|path|!path.trim().is_empty())
        .map(|path|std::fs::read_to_string(path.trim()).map_err(|error|format!("catalog_override_unreadable: {error}")));
    selected.transpose().and_then(|raw|crate::catalog::catalog_from_text(raw.as_deref())).map_err(|message| RuntimeRefusal {
        http_status: 500,
        code: "codevalanche_engine_catalog_invalid",
        message,
    })
}

/// The shipped file for a binding, verified against its pin.
pub(crate) fn bound_template_file(binding: &CatalogChatTemplate) -> Result<ChatTemplateFile, RuntimeRefusal> {
    let directory = crate::runtime::configured_environment::var(CHAT_TEMPLATE_DIR_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RuntimeRefusal {
            http_status: 503,
            code: "codevalanche_chat_template_unavailable",
            message: format!(
                "These model weights launch with the pinned chat template {}, and no template directory is \
                 configured ({CHAT_TEMPLATE_DIR_ENV}); the start is refused rather than run on a template that \
                 cannot see tools.",
                binding.file
            ),
        })?;
    let template = ChatTemplateFile {
        path: Path::new(&directory).join(&binding.file).to_string_lossy().into_owned(),
        sha256: binding.sha256.clone(),
    };
    verify_chat_template_file(&template).map_err(|message| RuntimeRefusal {
        http_status: 422,
        code: "codevalanche_chat_template_integrity_refused",
        message: format!("The chat template {message}; the start is refused rather than run on a different template."),
    })?;
    Ok(template)
}

/// The verified template a launch of `entry` must carry, or `None` when these
/// bytes have no binding.
pub(crate) fn chat_template_for_launch(
    store_root: &Path,
    entry: &CatalogEntry,
) -> Result<Option<ChatTemplateFile>, RuntimeRefusal> {
    let Some(binding) = binding_for_gguf(&catalog()?, &entry.sha256) else {
        return Ok(None);
    };
    if installed_artifact_sha256(store_root, entry).as_deref() != Some(binding.gguf_sha256.as_str()) {
        return Ok(None);
    }
    bound_template_file(&binding).map(Some)
}
