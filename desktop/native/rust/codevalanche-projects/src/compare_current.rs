//! The files of now, for a comparison. The inventory leaves some out on purpose (too large, too
//! deep, over the budget): those are read here when the older side has them, so that a file which
//! is still on disk is never called removed.
use crate::{read_scope::unless_unreadable_in, search::{self, ProjectTextFile}, ProjectsResult};
use serde_json::Value;
use std::{collections::{BTreeMap, BTreeSet}, path::Path, time::SystemTime};

/// When the version compared with was saved.
pub(super) fn saved_at(index: &Value, snapshot_id: &str) -> Option<SystemTime> {
    let row = index["snapshots"].as_array()?.iter().find(|s| s["id"] == snapshot_id)?;
    Some(chrono::DateTime::parse_from_rfc3339(row["createdAt"].as_str()?).ok()?.into())
}

/// A saved version only lists edits. A later write alone does not prove creation.
enum History {
    Untouched,
    Appeared,
    Changed,
    Unknown,
}
fn history(path: &Path, since: Option<SystemTime>) -> History {
    let (Some(since), Ok(meta)) = (since, std::fs::metadata(path)) else {
        return History::Unknown;
    };
    if meta.created().is_ok_and(|at| at >= since) {
        return History::Appeared;
    }
    match meta.modified() {
        Ok(at) if at >= since || moved(&meta, since) => History::Changed,
        Ok(_) => History::Untouched,
        Err(_) => History::Unknown,
    }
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

/// Some subtrees are omitted entirely by search. Confirm absence before
/// reporting a deletion, without walking them or reading their contents.
pub(super) fn removed(root: &Path, path: &str) -> ProjectsResult<bool> {
    let check = crate::fs::checked_path(root, path, false).and_then(|target| {
        match std::fs::symlink_metadata(target) {
            Ok(meta) => Ok(meta.is_dir()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
            Err(e) => Err(e.into()),
        }
    });
    Ok(unless_unreadable_in(root, check)?.unwrap_or(false))
}

/// Current text, gaps, and changes whose earlier text is unknown.
pub(super) fn files(
    root: &Path,
    inventory: Vec<ProjectTextFile>,
    base: &BTreeMap<String, String>,
    since: Option<SystemTime>,
    running_review: bool,
) -> ProjectsResult<(Texts, Vec<ProjectTextFile>, BTreeSet<String>)> {
    let mut partial = BTreeSet::new();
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
        let prior = if base.contains_key(&file.path) {
            None
        } else {
            let state = history(&root.join(&file.path), since);
            if matches!(state, History::Untouched) {
                continue;
            }
            if over_a_limit {
                left_out.push(file);
                continue;
            }
            Some(state)
        };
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
        if file.content.is_some() && matches!(prior, Some(History::Changed | History::Unknown)) {
            if running_review && matches!(prior, Some(History::Changed)) {
                partial.insert(file.path);
            } else {
                file.content = None;
                file.skip = Some("history_incomplete");
                left_out.push(file);
            }
        } else if let Some(content) = file.content {
            now.insert(file.path, content);
        } else if base.contains_key(&file.path) || uncertain {
            file.skip = Some("not_text");
            left_out.push(file);
        }
    }
    Ok((now, left_out, partial))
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
