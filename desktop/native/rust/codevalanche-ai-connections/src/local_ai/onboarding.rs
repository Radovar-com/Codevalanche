//! First-run onboarding facts owned by Local AI: where the model store lives
//! and what the catalogue says about the starter model. Projects measures the
//! volume itself; nothing here reads or changes model configuration.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

/// The first-run starter model (`CODEVALANCHE_DESKTOP_FIRST_RUN_STARTER_MODEL_ID`).
pub const STARTER_MODEL_ID: &str = "creator-local:qwen3.8:27b";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct StarterFacts {
    pub label: Option<String>,
    pub size_bytes: Option<u64>,
    pub memory_bytes: Option<u64>,
    /// "recommended" or "minimum".
    pub memory_kind: Option<&'static str>,
}

/// The managed engine's model store, as the engine resolves it: the operator
/// override when set, otherwise `<user data>/codevalanche-models`. A relative
/// override is resolved against `working_directory`, as Node's `path.resolve`
/// resolves it against the server's.
pub fn model_store_root(
    user_data: &Path,
    env: &BTreeMap<String, String>,
    working_directory: &Path,
) -> Option<PathBuf> {
    let configured = env
        .get("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE")
        .or_else(|| env.get("CREATOR_MANAGED_ENGINE_MODEL_STORE"))
        .map(|value| value.trim())
        .filter(|value| !value.is_empty());
    let root = match configured {
        Some(value) if Path::new(value).is_absolute() => PathBuf::from(value),
        Some(value) => working_directory.join(value),
        None => user_data.join("codevalanche-models"),
    };
    root.is_absolute().then_some(root)
}

/// `parseCodevalancheDesktopLocalAiMemoryGuidance`: "64GB RAM recommended".
pub fn memory_guidance(label: &str) -> Option<(u64, &'static str)> {
    let words: Vec<&str> = label.split_whitespace().collect();
    let (amount, rest) = match words.as_slice() {
        // Compared as BYTES: a `str` slice at `len - 2` panics when that byte is
        // inside a multi-byte character ("1€"). Two trailing ASCII bytes make
        // `len - 2` a character boundary, so the slice below is then safe.
        [amount, ram, kind] if amount.len() > 2 && amount.as_bytes()[amount.len() - 2..].eq_ignore_ascii_case(b"gb") => {
            (&amount[..amount.len() - 2], [*ram, *kind])
        }
        [amount, gb, ram, kind] if gb.eq_ignore_ascii_case("gb") => (*amount, [*ram, *kind]),
        _ => return None,
    };
    if !rest[0].eq_ignore_ascii_case("ram") {
        return None;
    }
    let kind = if rest[1].eq_ignore_ascii_case("minimum") {
        "minimum"
    } else if rest[1].eq_ignore_ascii_case("recommended") {
        "recommended"
    } else {
        return None;
    };
    let (whole, fraction) = amount.split_once('.').unwrap_or((amount, "0"));
    if whole.is_empty()
        || fraction.is_empty()
        || !whole.bytes().chain(fraction.bytes()).all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let gibibytes: f64 = amount.parse().ok()?;
    if !gibibytes.is_finite() || gibibytes <= 0.0 {
        return None;
    }
    Some(((gibibytes * 1024.0 * 1024.0 * 1024.0).round() as u64, kind))
}

/// The starter model's catalogue row, from the same generated catalogue the
/// Local AI routes display.
pub fn starter_facts() -> StarterFacts {
    let catalog = super::status::display_catalog();
    let starter = catalog["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|section| section["models"].as_array().into_iter().flatten())
        .find(|model| model["modelId"] == STARTER_MODEL_ID);
    let Some(starter) = starter else {
        return StarterFacts::default();
    };
    let memory = starter["hardwareLabel"].as_str().and_then(memory_guidance);
    StarterFacts {
        label: starter["label"].as_str().map(str::to_owned),
        size_bytes: starter["gguf"]["sizeBytes"].as_u64(),
        memory_bytes: memory.map(|m| m.0),
        memory_kind: memory.map(|m| m.1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn starter_and_guidance_match_the_catalogue() {
        let facts = starter_facts();
        assert_eq!(facts.label.as_deref(), Some("Qwen3.8 27B"));
        assert_eq!(facts.size_bytes, Some(16_464_440_224));
        assert_eq!(facts.memory_bytes, Some(64 * 1024 * 1024 * 1024));
        assert_eq!(facts.memory_kind, Some("recommended"));
        assert_eq!(memory_guidance(" 16 GB RAM Minimum "), Some((16 << 30, "minimum")));
        assert_eq!(memory_guidance("1.5GB RAM recommended"), Some((1_610_612_736, "recommended")));
        assert_eq!(memory_guidance("GB RAM minimum"), None);
        assert_eq!(memory_guidance("16GB VRAM minimum"), None);
    }

    /// The label is catalogue text: a multi-byte character where the "GB"
    /// suffix would sit is an unparseable label, never a panic on a byte
    /// slice that lands inside the character.
    #[test]
    fn a_multibyte_amount_is_refused_without_panicking() {
        for label in [
            "1€ RAM minimum",
            "🙂 RAM recommended",
            "8日 RAM minimum",
            "64ГБ RAM recommended",
            "1.5€GB RAM minimum",
        ] {
            let outcome = std::panic::catch_unwind(|| memory_guidance(label));
            assert_eq!(outcome.ok(), Some(None), "{label:?} must parse to None without panicking");
        }
        assert_eq!(memory_guidance("16gB RAM minimum"), Some((16 << 30, "minimum")));
    }
}
