//! File observations and the conditions under which they still cover a delivery.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) fn sha256_file(path: &std::path::Path) -> Option<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = Sha256::new();
    let mut block = [0; 32 * 1024];
    loop {
        let n = file.read(&mut block).ok()?;
        if n == 0 { break; }
        hash.update(&block[..n]);
    }
    Some(format!("{:x}", hash.finalize()))
}

#[derive(Clone, Debug)]
pub(crate) enum Resource {
    File(String),
    Missing,
    Unknown,
}

/// Receipts can also come from a restored profile. Only relative project
/// paths are eligible. A refused or unreadable path is never a deletion.
pub(crate) fn resource(folder: &str, path: &str) -> Resource {
    use std::path::Path;
    let root = Path::new(folder);
    if !root.is_absolute() || !root.is_dir() || path.contains([':', '\\'])
        || path.split('/').any(|p| matches!(p, "" | "." | ".."))
        || codevalanche_projects::files::is_protected_path(path)
    {
        return Resource::Unknown;
    }
    let mut file = root.to_path_buf();
    for part in path.split('/') {
        file.push(part);
        match std::fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_symlink() => return Resource::Unknown,
            Ok(meta) => {
                if codevalanche_platform::paths::is_reparse(&meta) { return Resource::Unknown; }
                if !meta.is_dir() && !meta.is_file() { return Resource::Unknown; }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Resource::Missing,
            Err(_) => return Resource::Unknown,
        }
    }
    sha256_file(&file).map_or(Resource::Unknown, Resource::File)
}

impl Resource {
    fn into_hash(self) -> Option<String> {
        match self {
            Self::File(hash) => Some(hash),
            _ => None,
        }
    }
}

fn normalized_paths(paths: &[String]) -> Vec<String> {
    let mut paths: Vec<_> = paths.iter().map(|p| crate::report::normalize_path(p)).collect();
    paths.sort();
    paths.dedup();
    paths
}

fn read_files<'a>(folder: &'a str, paths: &'a [String]) -> impl Iterator<Item = (&'a str, Option<String>)> {
    paths.iter().map(move |path| (path.as_str(), resource(folder, path).into_hash()))
}

/// `{path, sha256}` of each file under `folder` (`null` for a file that is gone).
pub(super) fn fingerprints(folder: &str, paths: &[String]) -> Vec<Value> {
    read_files(folder, &normalized_paths(paths)).map(|(path, hash)| json!({"path": path, "sha256": hash})).collect()
}

/// Use the same byte sequence for a fresh observation and a stored list of fingerprints.
fn work_digest<'a, H: AsRef<str>>(run: &str, folder: &str, files: impl Iterator<Item = (&'a str, Option<H>)>) -> String {
    let mut sha = Sha256::new();
    sha.update(run.as_bytes());
    sha.update([0]);
    sha.update(folder.as_bytes());
    for (path, hash) in files {
        sha.update([0]);
        sha.update(path.as_bytes());
        sha.update([0]);
        if let Some(hash) = hash {
            sha.update(hash.as_ref().as_bytes());
        }
    }
    format!("{:x}", sha.finalize())
}

pub(crate) fn same_observation(work: &Value, run: &str, folder: &str, files: &[Value]) -> bool {
    let entries = files.iter().map(|f| (f["path"].as_str().unwrap_or_default(), f["sha256"].as_str()));
    !files.is_empty() && work["digest"] == work_digest(run, folder, entries)
}

/// Keep only the sorted paths and digest. Each file hash can be dropped as soon as it is fed in.
pub(crate) fn observe_work(run: &str, folder: &str, paths: &[String]) -> Value {
    let paths = normalized_paths(paths);
    let digest = work_digest(run, folder, read_files(folder, &paths));
    json!({"paths": paths, "digest": digest})
}

/// K6.9: whether a file of a fingerprint evidence (no own checkout, K5.12)
/// changed since. Only evidence without a candidate commit is read so.
pub fn files_changed(evidence: &Value) -> bool {
    // An own checkout is bound at delivery instead (`evidence_covers`): the
    // owner leaving held files out changes files that are not delivered.
    if evidence["candidateCommit"].is_string() || evidence["ownCheckout"] == true {
        return false;
    }
    let Some(folder) = evidence["folder"].as_str() else { return false };
    evidence["files"].as_array().into_iter().flatten().any(|f| {
        let path = f["path"].as_str().unwrap_or_default();
        !path.is_empty() && resource(folder, path).into_hash().as_deref() != f["sha256"].as_str()
    })
}

/// A candidate has both content and a base. The same tree may be recreated
/// as a new commit, but a matching commit never excuses inconsistent metadata.
pub fn evidence_matches(evidence: &Value, candidate: &Value) -> bool {
    let same = |a: &str, b: &str| evidence[a].as_str()
        .is_some_and(|v| !v.is_empty() && Some(v) == candidate[b].as_str());
    same("candidateTree", "tree") && same("targetSha", "target")
        && candidate["commit"].as_str().is_some_and(|s| !s.is_empty())
        && evidence["candidateCommit"].as_str().is_some_and(|s| !s.is_empty())
}

/// Only a read or a cross can follow a rebuilt candidate by content.
/// Holding files back is fine. An empty or malformed inventory proves nothing.
pub fn evidence_covers(evidence: &Value, candidate: &Value) -> bool {
    let Some(folder) = evidence["folder"].as_str().filter(|s| !s.is_empty()) else { return false };
    if candidate["worktree"] != folder {
        return false;
    }
    let Some(paths) = candidate["files"].as_array().filter(|a| !a.is_empty()) else { return false };
    let Some(files) = evidence["files"].as_array() else { return false };
    let exact = evidence_matches(evidence, candidate);
    if !exact && evidence["candidateCommit"].is_string() && evidence["candidateCommit"] == candidate["commit"] {
        return false;
    }
    if !exact && !matches!(evidence["kind"].as_str(), Some("read" | "cross")) {
        return false;
    }
    let recorded: std::collections::HashMap<_, _> = files.iter()
        .filter_map(|f| Some((f["path"].as_str()?, f))).collect();
    if recorded.len() != files.len() {
        return false;
    }
    paths.iter().all(|item| {
        let Some(path) = item.as_str().filter(|s| !s.is_empty()) else { return false };
        let Some(file) = recorded.get(path) else { return false };
        let Some(hash) = file.get("sha256") else { return false };
        // A deletion needs the exact Git tree. Two failed disk reads
        // (or two missing files) never constitute a byte comparison.
        if exact {
            return (hash.is_null() && file["change"] == "deleted")
                || hash.as_str().is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()));
        }
        hash.as_str().is_some_and(|expected| resource(folder, path).into_hash().as_deref() == Some(expected))
    })
}
