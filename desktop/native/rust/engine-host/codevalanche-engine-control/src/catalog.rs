//! The catalog projection — generated from the ONE TypeScript source of truth
//! by `scripts/generate-codevalanche-engine-control-catalog.mts` and baked into the
//! binary. The freshness pin keeps the committed JSON equal to the live
//! catalog, so this module can never hold a private opinion about which
//! artifacts exist.
//!
//! `CODEVALANCHE_ENGINE_CONTROL_CATALOG_PATH` is the TEST SEAM (the fake-engine
//! idiom): conformance graders point it at a projection whose download URLs
//! address a local origin. Fail-closed: when the variable is SET, an unreadable
//! or malformed file refuses startup — it never falls back to the baked
//! catalog, because a test that silently graded the wrong catalog would be a
//! grader in name only.

use serde_json::Value;

const BAKED_CATALOG: &str = include_str!("codevalanche-local-ai-catalog.generated.json");
const CATALOG_FORMAT: &str = "codevalanche-engine-control-catalog/v1";

#[derive(Debug, Clone)]
pub struct CatalogEntry {
    pub id: String,
    pub tag: String,
    pub label: String,
    pub repo: String,
    pub file: String,
    pub quant: String,
    pub size_bytes: u64,
    /// 64 lowercase hex, or empty — an empty digest REFUSES download requests
    /// (the downloader lane's no-digest-free-download law).
    pub sha256: String,
    pub download_url: String,
    pub architecture_runnable: bool,
    pub model_id: String,
    /// The chat-template override the catalog binds to THIS entry's exact GGUF
    /// digest (R16 / H-L10B-08), projected from `gguf.chatTemplateOverride`.
    /// Only baked catalog entries can carry one; store receipts and registry
    /// imports never do. Which launch it applies to is decided by the
    /// artifact's verified digest, never by the tag (`chat_template_launch`).
    pub chat_template: Option<CatalogChatTemplate>,
    /// Bug 11: the parts after the first of a split GGUF set
    /// (`<name>-00002-of-0000N.gguf` …), published beside `file` in the same
    /// model directory, where llama.cpp finds them from the first part. Empty
    /// for a single-file artifact; `file`, `size_bytes` and `sha256` always
    /// describe the first part.
    pub extra_parts: Vec<ArtifactPart>,
}

impl CatalogEntry {
    /// Total artifact byte size across the first file and all split GGUF shards.
    pub fn total_size_bytes(&self) -> u64 {
        self.extra_parts
            .iter()
            .map(|part| part.size_bytes)
            .fold(self.size_bytes, u64::saturating_add)
    }

    /// The vision adapter (`mmproj-*.gguf`) downloaded beside the weights, if
    /// any. Its presence is what lets the engine see images: llama-server is
    /// started with `--mmproj` and the facades pass image blocks through.
    pub fn vision_adapter(&self) -> Option<&ArtifactPart> {
        self.extra_parts.iter().find(|part| is_vision_adapter_file(&part.file))
    }
}

/// A numbered GGUF file is only one part of a larger set. Download
/// limits are applied separately by the discovery client.
pub fn split_gguf_part(file: &str) -> Option<(&str, u32, u32)> {
    let stem = file.get(..file.len().checked_sub(5)?)?;
    if !file[stem.len()..].eq_ignore_ascii_case(".gguf") {
        return None;
    }
    let (left, last) = stem.rsplit_once("-of-")?;
    let (prefix, first) = left.rsplit_once('-')?;
    let digits = |s: &str| s.len() == 5 && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(first) || !digits(last) {
        return None;
    }
    let (index, count) = (first.parse().ok()?, last.parse().ok()?);
    (index >= 1 && index <= count && count >= 2).then_some((prefix, index, count))
}

/// The name llama.cpp publishers give a model's multimodal projector: the word
/// `mmproj` between separators (`mmproj-F16.gguf`, `gemma-4-26B-it-mmproj.gguf`),
/// never inside another word (`mmproject.gguf` is a model file).
pub fn is_vision_adapter_file(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    let separator = |byte: Option<&u8>| matches!(byte, Some(b'-' | b'_' | b'.'));
    lower.ends_with(".gguf")
        && lower.match_indices("mmproj").any(|(at, _)| {
            (at == 0 || separator(lower.as_bytes().get(at - 1))) && separator(lower.as_bytes().get(at + 6))
        })
}

/// The adapter to download among those a repo publishes: F16 (llama.cpp's own
/// default) when present, else the first. The TypeScript Discover pane makes
/// the same choice (`pickCodevalancheDiscoverVisionAdapter`).
pub fn pick_vision_adapter<'a, T>(candidates: &'a [T], file: impl Fn(&T) -> &str) -> Option<&'a T> {
    let f16 = |name: &str| {
        let lower = name.to_ascii_lowercase();
        lower.match_indices("f16").any(|(at, _)| {
            (at == 0 || matches!(lower.as_bytes()[at - 1], b'-' | b'_' | b'.'))
                && matches!(lower.as_bytes().get(at + 3), Some(b'-' | b'_' | b'.'))
        })
    };
    candidates.iter().find(|candidate| f16(file(candidate))).or_else(|| candidates.first())
}

/// One further part of a split GGUF artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactPart {
    pub file: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub download_url: String,
}

/// A template file name (under the shipped chat-template directory) and the
/// pin its bytes must hash to, bound to one GGUF digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogChatTemplate {
    pub gguf_sha256: String,
    pub file: String,
    pub sha256: String,
}

pub fn load_catalog() -> Result<Vec<CatalogEntry>, String> {
    let raw = match std::env::var("CODEVALANCHE_ENGINE_CONTROL_CATALOG_PATH") {
        Ok(path) if !path.trim().is_empty() => std::fs::read_to_string(path.trim())
            .map_err(|error| format!("catalog_override_unreadable: {error}"))?,
        _ => BAKED_CATALOG.to_string(),
    };
    parse_catalog(&raw)
}

/// In-process callers use the compiled projection unless their explicit context supplies bytes.
pub fn catalog_from_text(raw: Option<&str>) -> Result<Vec<CatalogEntry>, String> {
    parse_catalog(raw.unwrap_or(BAKED_CATALOG))
}

fn parse_catalog(raw: &str) -> Result<Vec<CatalogEntry>, String> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|error| format!("catalog_json_invalid: {error}"))?;
    if parsed.get("format").and_then(Value::as_str) != Some(CATALOG_FORMAT) {
        return Err("catalog_format_unsupported".to_string());
    }
    let entries = parsed
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| "catalog_entries_missing".to_string())?;
    let mut catalog = Vec::with_capacity(entries.len());
    for entry in entries {
        catalog.push(parse_entry(entry)?);
    }
    Ok(catalog)
}

/// `chatTemplate`: absent or `null` for an entry without an override; else
/// exactly `{ggufSha256, file, sha256}`, bound to the entry's own digest, naming
/// a bare file and a well-formed pin. A corrupt pin refuses the whole catalog —
/// startup fails — rather than launching the model on its own template.
fn parse_chat_template(entry: &Value, entry_sha256: &str) -> Result<Option<CatalogChatTemplate>, String> {
    let invalid = || "catalog_entry_field_invalid: chatTemplate".to_string();
    let object = match entry.get("chatTemplate") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(object)) if object.len() == 3 => object,
        Some(_) => return Err(invalid()),
    };
    let text = |key: &str| object.get(key).and_then(Value::as_str).map(str::to_string).ok_or_else(invalid);
    let (gguf_sha256, file, sha256) = (text("ggufSha256")?, text("file")?, text("sha256")?);
    let bare_file = !file.is_empty()
        && file != "."
        && file != ".."
        && !file.contains(['/', '\\', ':', '\0']);
    if gguf_sha256 != entry_sha256
        || !is_sha256_pin(&gguf_sha256)
        || !is_sha256_pin(&sha256)
        || !bare_file
    {
        return Err(invalid());
    }
    Ok(Some(CatalogChatTemplate { gguf_sha256, file, sha256 }))
}

fn parse_entry(entry: &Value) -> Result<CatalogEntry, String> {
    let field = |key: &str| -> Result<String, String> {
        entry
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|value| !value.is_empty() || key == "sha256")
            .ok_or_else(|| format!("catalog_entry_field_invalid: {key}"))
    };
    let sha256 = entry
        .get("sha256")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "catalog_entry_field_invalid: sha256".to_string())?;
    let chat_template = parse_chat_template(entry, &sha256)?;
    Ok(CatalogEntry {
        id: field("id")?,
        tag: field("tag")?,
        label: field("label")?,
        repo: field("repo")?,
        file: field("file")?,
        quant: field("quant")?,
        size_bytes: entry
            .get("sizeBytes")
            .and_then(Value::as_u64)
            .ok_or_else(|| "catalog_entry_field_invalid: sizeBytes".to_string())?,
        sha256,
        download_url: field("downloadUrl")?,
        architecture_runnable: entry
            .get("architectureRunnable")
            .and_then(Value::as_bool)
            .ok_or_else(|| "catalog_entry_field_invalid: architectureRunnable".to_string())?,
        model_id: field("modelId")?,
        chat_template,
        extra_parts: parse_vision_adapter(entry)?.into_iter().collect(),
    })
}

/// `visionAdapter`: absent for a text model; else `{file, sizeBytes, sha256,
/// downloadUrl}` naming an `mmproj` file and a pinned digest, downloaded
/// beside the weights. A malformed one refuses the catalog like any field.
fn parse_vision_adapter(entry: &Value) -> Result<Option<ArtifactPart>, String> {
    let Some(adapter) = entry.get("visionAdapter").filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let invalid = || "catalog_entry_field_invalid: visionAdapter".to_string();
    let text = |key: &str| adapter.get(key).and_then(Value::as_str).map(str::to_string).ok_or_else(invalid);
    let (file, sha256, download_url) = (text("file")?, text("sha256")?, text("downloadUrl")?);
    let size_bytes = adapter.get("sizeBytes").and_then(Value::as_u64).filter(|n| *n > 0).ok_or_else(invalid)?;
    if !is_vision_adapter_file(&file) || file.contains(['/', '\\', ':']) || !is_sha256_pin(&sha256) {
        return Err(invalid());
    }
    Ok(Some(ArtifactPart { file, size_bytes, sha256, download_url }))
}

pub fn find_by_tag<'a>(catalog: &'a [CatalogEntry], tag: &str) -> Option<&'a CatalogEntry> {
    catalog.iter().find(|entry| entry.tag == tag)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every publisher spelling of a vision adapter seen on the Hub (10 Dec
    /// 2026), and the model file names that only look alike.
    #[test]
    fn vision_adapter_names_are_recognised_and_f16_is_preferred() {
        for name in ["mmproj-F16.gguf", "mmproj-Qwen4-35B-A3B-Q8_0.gguf", "gemma-4-26B-it-mmproj.gguf", "MMPROJ_bf16.gguf"] {
            assert!(is_vision_adapter_file(name), "{name}");
        }
        for name in ["mmproject.gguf", "model-Q4_K_M.gguf", "mmproj-F16.bin", "notmmproj-F16.gguf"] {
            assert!(!is_vision_adapter_file(name), "{name}");
        }
        let names = ["mmproj-BF16.gguf", "mmproj-F32.gguf", "mmproj-F16.gguf"];
        assert_eq!(pick_vision_adapter(&names, |n| n), Some(&"mmproj-F16.gguf"));
        assert_eq!(pick_vision_adapter(&names[..2], |n| n), Some(&"mmproj-BF16.gguf"));
    }

    #[test]
    fn the_baked_projection_parses_and_carries_real_digests() {
        let catalog = parse_catalog(BAKED_CATALOG).expect("baked catalog parses");
        assert!(!catalog.is_empty(), "projection has entries");
        let qwen = find_by_tag(&catalog, "qwen3.8:27b").expect("qwen3.8 27b projected");
        assert_eq!(qwen.id, "codevalanche-local-qwen3-8-27b");
        assert_eq!(qwen.size_bytes, 16_464_440_224);
        assert_eq!(qwen.sha256.len(), 64, "catalog digest present");
        assert!(qwen
            .download_url
            .starts_with("https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/"));
    }

    /// R16 / H-L10B-08: the baked projection binds llama.cpp's DeepSeek R1
    /// template to that artifact's exact digest, and to nothing else.
    #[test]
    fn the_baked_projection_binds_the_deepseek_template_to_its_exact_digest_only() {
        let catalog = parse_catalog(BAKED_CATALOG).expect("baked catalog parses");
        let deepseek = find_by_tag(&catalog, "deepseek-r1:14b").expect("DeepSeek projected");
        let binding = deepseek.chat_template.as_ref().expect("DeepSeek carries its template binding");
        assert_eq!(binding.gguf_sha256, deepseek.sha256);
        assert_eq!(binding.gguf_sha256, "0b319bd0572f2730bfe11cc751defe82045fad5085b4e60591ac2cd2d9633181");
        assert_eq!(binding.file, "llama-cpp-deepseek-r1.jinja");
        assert_eq!(binding.sha256, "0d11fd8d7cf3f212733d73dfe09ead89a14a18816661dc30ea1fb3147428fba1");
        for other in catalog.iter().filter(|entry| entry.tag != "deepseek-r1:14b") {
            assert_eq!(other.chat_template, None, "{} renders tools with its own template", other.tag);
        }
    }

    /// A corrupt pin, a binding to other bytes, or a file name that escapes the
    /// template directory refuses the whole catalog: startup fails rather than
    /// launching the model on a template that cannot see tools.
    #[test]
    fn a_corrupt_or_misbound_template_pin_refuses_the_catalog() {
        let baked: Value = serde_json::from_str(BAKED_CATALOG).unwrap();
        let index = baked["entries"]
            .as_array()
            .unwrap()
            .iter()
            .position(|entry| entry["tag"] == "deepseek-r1:14b")
            .unwrap();
        let good = baked["entries"][index]["chatTemplate"].clone();
        let with = |field: &str, value: Value| {
            let mut binding = good.clone();
            binding[field] = value;
            binding
        };
        let mut extra = good.clone();
        extra["source"] = Value::String("elsewhere".into());
        let mut missing = good.clone();
        missing.as_object_mut().unwrap().remove("sha256");
        for corrupt in [
            with("sha256", Value::String("0D11".into())),
            with("sha256", Value::String(good["sha256"].as_str().unwrap().to_uppercase())),
            with("ggufSha256", Value::String("c".repeat(64))),
            with("file", Value::String("../llama-cpp-deepseek-r1.jinja".into())),
            with("file", Value::String("templates/llama-cpp-deepseek-r1.jinja".into())),
            with("file", Value::String(String::new())),
            extra,
            missing,
            Value::String("llama-cpp-deepseek-r1.jinja".into()),
        ] {
            let mut document = baked.clone();
            document["entries"][index]["chatTemplate"] = corrupt.clone();
            assert_eq!(
                parse_catalog(&document.to_string()).err().as_deref(),
                Some("catalog_entry_field_invalid: chatTemplate"),
                "{corrupt}",
            );
        }
        // Absent and null both mean "no override", which is every other model.
        let mut absent = baked.clone();
        absent["entries"][index].as_object_mut().unwrap().remove("chatTemplate");
        assert!(parse_catalog(&absent.to_string()).unwrap().iter().all(|entry| entry.chat_template.is_none()));
    }

    #[test]
    fn a_wrong_format_or_broken_entry_refuses() {
        assert!(parse_catalog("{\"format\":\"other/v1\",\"entries\":[]}").is_err());
        assert!(parse_catalog(
            "{\"format\":\"codevalanche-engine-control-catalog/v1\",\"entries\":[{\"id\":\"x\"}]}"
        )
        .is_err());
    }
}

/// A lowercase 64-hex SHA-256 digest.
pub(crate) fn is_sha256_pin(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
