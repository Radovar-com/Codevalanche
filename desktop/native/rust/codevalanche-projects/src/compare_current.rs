//! The files of now, for a comparison. The inventory leaves some out on purpose (too large, too
//! deep, over the budget): those are read here when the older side has them, so that a file which
//! is still on disk is never called removed.
use crate::{read_scope::unless_unreadable_in, search::{self, ProjectTextFile}, ProjectsResult};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, time::SystemTime};

/// When the version compared with was saved.
pub(super) fn saved_at(index: &Value, snapshot_id: &str) -> Option<SystemTime> {
    let row = index["snapshots"].as_array()?.iter().find(|s| s["id"] == snapshot_id)?;
    Some(chrono::DateTime::parse_from_rfc3339(row["createdAt"].as_str()?).ok()?.into())
}

/// Whether a file was here, as it is, before that version. A copy keeps the older change time,
/// so the time the file appeared counts too, and on Unix the time it was renamed or moved here.
fn untouched(path: &Path, since: SystemTime) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    meta.modified().is_ok_and(|at| at < since) && !meta.created().is_ok_and(|at| at >= since) && !moved(&meta, since)
}
#[cfg(unix)]
fn moved(meta: &std::fs::Metadata, since: SystemTime) -> bool {
    use std::os::unix::fs::MetadataExt;
    let at = since.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |t| t.as_nanos() as i128);
    i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec()) >= at
}
#[cfg(not(unix))]
fn moved(_: &std::fs::Metadata, _: SystemTime) -> bool {
    false
}

type Texts = BTreeMap<String, String>;

/// The files of now with their text, and what nothing can be said about.
pub(super) fn files(
    root: &Path,
    inventory: Vec<ProjectTextFile>,
    base: &BTreeMap<String, String>,
    since: Option<SystemTime>,
) -> ProjectsResult<(Texts, Vec<ProjectTextFile>)> {
    let (mut now, mut left_out) = (Texts::new(), Vec::new());
    for mut file in inventory {
        crate::read_scope::check()?;
        if file.skip == Some(search::UNREADABLE) {
            left_out.push(file);
            continue;
        }
        if !search::readable(&file.path) {
            continue;
        }
        let over_a_limit = file.skip.is_some_and(|reason| reason != "binary");
        if !base.contains_key(&file.path) {
            // Most files of a folder the person already had are in no saved version at all.
            if since.is_some_and(|at| untouched(&root.join(&file.path), at)) {
                continue;
            }
            if over_a_limit {
                left_out.push(file);
                continue;
            }
        }
        // The text inventory may have decoded with replacement or only
        // sampled the first KiB for NUL. Require actual UTF-8 for comparison.
        let uncertain = file.content.as_ref().is_some_and(|s| s.contains(['\0', '\u{fffd}']));
        if uncertain || (file.content.is_none() && base.contains_key(&file.path)) {
            match unless_unreadable_in(root, text(root, &file.path))? {
                Some(Text::Of(content)) => file.content = content,
                Some(Text::TooLarge) => {
                    file.skip = Some("size_cap");
                    left_out.push(file);
                    continue;
                }
                None => {
                    file.skip = Some(search::UNREADABLE);
                    left_out.push(file);
                    continue;
                }
            }
        }
        if let Some(content) = file.content {
            now.insert(file.path, content);
        } else if base.contains_key(&file.path) || uncertain {
            file.skip = Some("not_text");
            left_out.push(file);
        }
    }
    Ok((now, left_out))
}

enum Text {
    /// `None` for a file that is not text now.
    Of(Option<String>),
    TooLarge,
}
/// The text the inventory did not keep.
fn text(root: &Path, path: &str) -> ProjectsResult<Text> {
    let target = crate::fs::checked_path(root, path, false)?;
    if std::fs::metadata(&target)?.len() > crate::files::tree::MAX_BYTES {
        return Ok(Text::TooLarge);
    }
    use std::io::Read;
    let mut bytes = Vec::new();
    let limit = crate::files::tree::MAX_BYTES;
    std::fs::File::open(target)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Ok(Text::TooLarge);
    }
    Ok(Text::Of(if bytes.contains(&0) { None } else { String::from_utf8(bytes).ok() }))
}

/// A file moved into the project keeps the times it was written and created.
#[cfg(unix)]
#[test]
fn a_file_moved_here_since_that_version_is_not_untouched() {
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let (from, to) = (dir.path().join("a"), dir.path().join("b"));
    std::fs::write(&from, "text").unwrap();
    std::fs::rename(&from, &to).unwrap();
    let meta = std::fs::metadata(&to).unwrap();
    let now = SystemTime::now();
    assert!(moved(&meta, now - Duration::from_secs(5)));
    assert!(!moved(&meta, now + Duration::from_secs(5)));
}
