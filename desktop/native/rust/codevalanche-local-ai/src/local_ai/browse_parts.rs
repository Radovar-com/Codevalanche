//! Bug 11: the further parts of a split GGUF set, read from a checked artifact spec.
use codevalanche_engine_control::catalog::ArtifactPart;
use serde_json::Value;

/// Every listed part, or None when one of them lacks a coordinate.
pub(super) fn extra_parts(spec: &Value) -> Option<Vec<ArtifactPart>> {
    spec["extraParts"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|part| {
            Some(ArtifactPart {
                file: part["file"].as_str()?.to_owned(),
                size_bytes: part["sizeBytes"].as_u64()?,
                sha256: part["sha256"].as_str()?.to_owned(),
                download_url: part["url"].as_str()?.to_owned(),
            })
        })
        .collect()
}
