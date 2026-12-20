//! Keep only deletion IDs for repeated visibility checks. Equal length and
//! modification time are insufficient when an older workspace replaces a file.
use super::{fail, path, read, Result};
use codevalanche_projects::fs::verified_file_revision;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

type Ids = Arc<BTreeSet<String>>;
type Entries = BTreeMap<PathBuf, (String, Ids)>;
static CACHE: LazyLock<Mutex<Entries>> = LazyLock::new(Default::default);

pub(crate) fn deletions(root: &Path) -> Result<Ids> {
    let file = path(root, ".creator/archive-deletions.json", false)?;
    crate::projection::slice_witness::observe(&file);
    let stamp = match verified_file_revision(&file) {
        Ok(Some(stamp)) => Some(stamp),
        Ok(None) => return Ok(Ids::default()),
        Err(_) => None,
    };
    if let Some(expected) = &stamp {
        if let Ok(cache) = CACHE.lock() {
            if let Some((seen, ids)) = cache.get(&file) {
                if seen == expected {
                    return Ok(ids.clone());
                }
            }
        }
    }
    let ids = Arc::new(load(&file)?);
    if let Some(before) = stamp {
        if ids.len() <= 16_384
            && ids.iter().map(String::len).sum::<usize>() <= 1_048_576
            && verified_file_revision(&file).ok().flatten().as_ref() == Some(&before)
        {
            if let Ok(mut cache) = CACHE.lock() {
                if cache.len() >= 16 { cache.clear(); }
                cache.insert(file, (before, ids.clone()));
            }
        }
    }
    Ok(ids)
}

fn load(file: &Path) -> Result<BTreeSet<String>> {
    let rows: Option<Value> = read(file)?;
    match rows {
        None => Ok(BTreeSet::new()),
        Some(Value::Array(v)) => v
            .into_iter()
            .map(|r| {
                r["conversationId"]
                    .as_str()
                    .map(String::from)
                    .ok_or_else(|| fail("conversation_deletions_malformed"))
            })
            .collect(),
        _ => Err(fail("conversation_deletions_malformed")),
    }
}

#[cfg(test)]
#[test]
fn unchanged_deletion_ids_avoid_reparsing_and_refresh_on_replacement() {
    use super::{assert_visible, OBSERVED_READS};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir(root.join(".creator")).unwrap();
    let file = root.join(".creator/archive-deletions.json");
    let rows = (0..4096).map(|i| serde_json::json!({
        "conversationId": format!("deleted-{i:04}"), "projectId": "cws_fixture",
        "deletedAt": "2026-12-11T22:00:00.000Z", "runIds": []
    })).collect::<Vec<_>>();
    let data = serde_json::to_string(&rows).unwrap();
    std::fs::write(&file, &data).unwrap();
    assert_eq!(deletions(root).unwrap().len(), 4096);
    let supported = codevalanche_projects::fs::verified_file_revision(&file).ok().flatten().is_some();
    OBSERVED_READS.with(|reads| reads.replace(Some(Vec::new())));
    let start = std::time::Instant::now();
    for _ in 0..50 {
        assert_eq!(assert_visible(root, "deleted-0000").unwrap_err().status, 410);
        assert_visible(root, "another-0000").unwrap();
    }
    let reads = OBSERVED_READS.with(|reads| reads.take()).unwrap().len();
    eprintln!("100 visibility checks / 4096 rows: {:?}, {reads} payload reads, {} bytes",
        start.elapsed(), reads * data.len());

    let other = data.replace("deleted-0000", "another-0000");
    assert_eq!(other.len(), data.len());
    codevalanche_projects::fs::write_atomic(&file, other.as_bytes()).unwrap();
    assert_visible(root, "deleted-0000").unwrap();
    assert_eq!(assert_visible(root, "another-0000").unwrap_err().status, 410);
    codevalanche_projects::fs::write_atomic(&file, b"[{}]").unwrap();
    assert!(deletions(root).is_err());
    if supported {
        assert_eq!(reads, 0);
    }
}
