//! The packaged build-info record: where it is and which version it names.
use serde_json::Value;
use std::path::{Path, PathBuf};

const BUILD_INFO_RELATIVE_PATH: [&str; 2] = ["build-info", "creator-desktop-build-info.json"];
const MAX_BUILD_INFO_BYTES: u64 = 64 * 1024;

pub(crate) fn packaged_build_info_path(resources: Option<&Path>) -> Option<PathBuf> {
    let resources = resources?;
    let candidate = resources
        .join(BUILD_INFO_RELATIVE_PATH[0])
        .join(BUILD_INFO_RELATIVE_PATH[1]);
    candidate.is_file().then_some(candidate)
}

pub(crate) fn resolve_packaged_current_version(resources: Option<&Path>) -> String {
    packaged_version_identity(resources)
        .map(|(_, artifact)| artifact)
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned())
}

pub(crate) fn packaged_version_identity(resources: Option<&Path>) -> Option<(String, String)> {
    let path = packaged_build_info_path(resources)?;
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_BUILD_INFO_BYTES {
        return None;
    }
    let raw = std::fs::read(path).ok()?;
    let value: Value = serde_json::from_slice(&raw).ok()?;
    let record = value.as_object()?;
    let version = record
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let build_label = record
        .get("buildLabel")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let artifact_version = record
        .get("artifactVersion")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    // A test build's fourth number (`1.1.69+1`, owner 13 Nov 2026) is SemVer
    // build metadata and stays last: 1.1.69-stable-<sha>+1
    // (scripts/codevalanche-desktop-version.mjs `composeCodevalancheDesktopArtifactVersion`).
    let expected = match (build_label.is_empty(), version.split_once('+')) {
        (true, _) => version.to_owned(),
        (false, Some((core, build))) => format!("{core}-{build_label}+{build}"),
        (false, None) => format!("{version}-{build_label}"),
    };
    (!version.is_empty() && artifact_version == expected && artifact_version.len() <= 256)
        .then(|| (version.to_owned(), artifact_version.to_owned()))
}
