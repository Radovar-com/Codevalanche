//! What of a project a text answer can read: every file with its text or why it
//! was left out.
use super::readable;
use crate::compare::replies::{Field, Skipped};
use crate::read_scope::{assert_listable, unless_unreadable};
use crate::ProjectsResult;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

#[derive(Clone)]
pub struct ProjectTextFile {
    pub path: String,
    pub content: Option<String>,
    pub size: u64,
    pub skip: Option<&'static str>,
}
/// Nothing is known about what this entry holds. The path of a folder ends in
/// `/` and stands for everything below it.
pub(crate) const UNREADABLE: &str = "unreadable";
fn unreadable(path: String) -> ProjectTextFile {
    ProjectTextFile {
        path,
        content: None,
        size: 0,
        skip: Some(UNREADABLE),
    }
}
/// Whether an answer may say this name. A name that reads refuse is said only
/// for an entry that was not read, and a protected one never.
pub(super) fn nameable(path: &str, skip: Option<&str>) -> bool {
    readable(path) || (skip == Some(UNREADABLE) && !crate::files::tree::protected(path))
}
/// Why an answer about the project's text left this entry out, if it did and
/// may say so. A binary file is not missing from such an answer.
fn left_out(file: &ProjectTextFile) -> Option<&'static str> {
    file.skip
        .filter(|reason| *reason != "binary" && nameable(&file.path, Some(*reason)))
}
pub(crate) fn left_out_count(files: &[ProjectTextFile]) -> usize {
    files.iter().filter(|file| left_out(file).is_some()).count()
}
/// What one answer left out: every entry counted, only the first ones named.
#[derive(Default)]
pub struct AnswerGaps {
    unread: Vec<Skipped>,
    limited: Vec<Skipped>,
    count: usize,
}
impl AnswerGaps {
    /// A healthy project can have tens of thousands of files over a limit.
    const MAX_ROWS: usize = 200;

    pub fn of(files: &[ProjectTextFile]) -> Self {
        let mut skipped = Self::default();
        for file in files {
            let Some(reason) = left_out(file) else { continue };
            skipped.count += 1;
            let rows = if reason == UNREADABLE { &mut skipped.unread } else { &mut skipped.limited };
            if rows.len() < Self::MAX_ROWS {
                rows.push(Skipped { path: file.path.clone(), reason: reason.into() });
            }
        }
        skipped
    }
    /// An entry of the inventory whose later read failed.
    pub fn add_unread(&mut self, root: &Path, path: &str) {
        let Some(row) = unread_row(root, path) else { return };
        self.count += 1;
        if self.unread.len() < Self::MAX_ROWS {
            self.unread.push(row);
        }
    }
    /// Unread entries come first. An answer that left nothing out stays as is.
    pub fn write_to(self, answer: &mut Value) {
        if let Some((rows, count)) = self.into_rows() {
            answer["skippedFiles"] = rows.encode();
            answer["skippedFileCount"] = json!(count);
        }
    }
    pub(crate) fn into_rows(mut self) -> Option<(Vec<Skipped>, usize)> {
        if self.count == 0 {
            return None;
        }
        self.unread.append(&mut self.limited);
        self.unread.truncate(Self::MAX_ROWS);
        Some((self.unread, self.count))
    }
}
/// The row of an entry whose read failed, unless it was deleted since.
pub(super) fn unread_row(root: &Path, path: &str) -> Option<Skipped> {
    (nameable(path, Some(UNREADABLE)) && !gone(root, path))
        .then(|| Skipped { path: path.into(), reason: UNREADABLE.into() })
}
/// Deleted since it was listed. A name that a path may not carry, or carries
/// with a replacement character, cannot be asked about and is not gone.
fn gone(root: &Path, path: &str) -> bool {
    let path = path.trim_end_matches('/');
    readable(path)
        && !path.contains(char::REPLACEMENT_CHARACTER)
        && std::fs::symlink_metadata(root.join(path))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}
pub(super) const FILE_LIMIT: u64 = 256 * 1024;
const INVENTORY_LIMIT: u64 = 64 * 1024 * 1024;
pub fn inventory_entries(
    root: &Path,
    candidates: Option<&BTreeSet<String>>,
) -> ProjectsResult<Vec<ProjectTextFile>> {
    collect_inventory(root, InventoryRead::Search(candidates))
}

/// Keep complete short texts from the binary check for this invocation.
/// Larger files without a skip reason are deferred to inventory_body.
pub fn tool_inventory(root: &Path) -> ProjectsResult<Vec<ProjectTextFile>> {
    collect_inventory(root, InventoryRead::Deferred(None))
}

#[derive(Clone, Copy)]
pub(super) enum InventoryRead<'a> {
    Search(Option<&'a BTreeSet<String>>),
    Deferred(Option<&'a BTreeSet<String>>),
}

pub(super) fn collect_inventory(root: &Path, mode: InventoryRead<'_>) -> ProjectsResult<Vec<ProjectTextFile>> {
    let mut files = vec![];
    let (mut bytes, mut unread) = (0, 0);
    inventory_walk(root, "", 0, mode, &mut bytes, &mut unread, &mut files)?;
    settle_unreadable(root, &mut files)?;
    files.sort_by(|a, b| crate::recovery::locale_compare(&a.path, &b.path));
    Ok(files)
}
/// Entries fail alike when they are deleted and when the project folder is
/// lost. The first is no gap, and the second is an error, not many gaps.
fn settle_unreadable(root: &Path, files: &mut Vec<ProjectTextFile>) -> ProjectsResult<()> {
    if files.iter().all(|f| f.skip != Some(UNREADABLE)) {
        return Ok(());
    }
    assert_listable(root)?;
    files.retain(|f| f.skip != Some(UNREADABLE) || !gone(root, &f.path));
    assert_listable(root)
}
pub(super) fn binary_extension(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    [
        "bin", "class", "dll", "dylib", "exe", "gif", "gz", "ico", "jar", "jpeg", "jpg", "mp3",
        "mp4", "otf", "pdf", "png", "so", "tar", "ttf", "wav", "webp", "woff", "woff2", "zip",
    ]
    .contains(&ext.as_str())
}

/// Mark an entry that could not be read. In a lost network folder each failure
/// takes long, so the folder is checked at the first one and now and then.
fn mark_unreadable(
    root: &Path,
    path: String,
    unread: &mut usize,
    out: &mut Vec<ProjectTextFile>,
) -> ProjectsResult<()> {
    if unread.is_multiple_of(256) {
        assert_listable(root)?;
    }
    *unread += 1;
    out.push(unreadable(path));
    Ok(())
}

fn folder_entries(root: &Path, parent: &str) -> ProjectsResult<Vec<(String, std::fs::DirEntry)>> {
    let dir = if parent.is_empty() {
        root.to_path_buf()
    } else {
        crate::fs::checked_path(root, parent, false)?
    };
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        crate::read_scope::check()?;
        let entry = entry?;
        entries.push((entry.file_name().to_string_lossy().into_owned(), entry));
    }
    entries.sort_by(|a, b| crate::recovery::locale_compare(&a.0, &b.0));
    Ok(entries)
}

fn inventory_walk(
    root: &Path,
    parent: &str,
    depth: usize,
    mode: InventoryRead<'_>,
    total: &mut u64,
    unread: &mut usize,
    out: &mut Vec<ProjectTextFile>,
) -> ProjectsResult<()> {
    crate::read_scope::check()?;
    let entries = folder_entries(root, parent);
    let entries = if parent.is_empty() {
        entries?
    } else if let Some(entries) = unless_unreadable(entries)? {
        entries
    } else {
        return mark_unreadable(root, format!("{parent}/"), unread, out);
    };
    for (name, e) in entries {
        crate::read_scope::check()?;
        let path = if parent.is_empty() {
            name.clone()
        } else {
            format!("{parent}/{name}")
        };
        let Ok(kind) = e.file_type() else {
            mark_unreadable(root, path, unread, out)?;
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if !crate::files::tree::generated(&name, parent) {
                inventory_walk(root, &path, depth + 1, mode, total, unread, out)?;
            }
            continue;
        }
        match unless_unreadable(inventory_file(root, &path, depth, mode, total))? {
            Some(file) => out.push(file),
            None => mark_unreadable(root, path, unread, out)?,
        }
    }
    Ok(())
}

fn inventory_file(
    root: &Path,
    path: &str,
    depth: usize,
    mode: InventoryRead<'_>,
    total: &mut u64,
) -> ProjectsResult<ProjectTextFile> {
    use std::io::Read;
    let target = crate::fs::checked_path(root, path, false)?;
    let metadata = std::fs::metadata(&target)?;
    let size = metadata.len();
    let mut f = ProjectTextFile {
        path: path.to_owned(),
        content: None,
        size,
        skip: None,
    };
    if depth > 12 {
        f.skip = Some("depth_cap");
        return Ok(f);
    }
    if binary_extension(path) || !metadata.is_file() {
        f.skip = Some("binary");
        return Ok(f);
    }
    let mut file = std::fs::File::open(&target)?;
    let mut sniff = Vec::with_capacity(size.min(1024) as usize + 1);
    file.by_ref().take(1024).read_to_end(&mut sniff)?;
    if sniff.contains(&0) {
        f.skip = Some("binary")
    } else if size > FILE_LIMIT {
        f.skip = Some("size_cap")
    } else if total.saturating_add(size) > INVENTORY_LIMIT {
        f.skip = Some("total_cap")
    } else {
        let selected = match mode {
            InventoryRead::Search(candidates) => candidates.is_none_or(|p| p.contains(path)),
            InventoryRead::Deferred(candidates) => {
                size <= 1024 && candidates.is_none_or(|p| p.contains(path)) && readable(path)
            }
        };
        if selected {
            let limit = FILE_LIMIT.min(INVENTORY_LIMIT - *total);
            sniff.reserve_exact((size as usize).saturating_sub(sniff.len()) + 1);
            read_inventory_tail(&mut file, &mut sniff, limit)?;
            f.size = sniff.len() as u64;
            if f.size > limit {
                f.size = file.metadata()?.len().max(f.size);
                f.skip = Some(if f.size > FILE_LIMIT { "size_cap" } else { "total_cap" });
                return Ok(f);
            }
            f.content = Some(String::from_utf8(sniff)
                .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()));
        } else if matches!(mode, InventoryRead::Search(_)) {
            f.content = Some(String::new())
        }
        *total += f.size;
    }
    Ok(f)
}

fn read_inventory_tail(
    file: &mut impl std::io::Read,
    bytes: &mut Vec<u8>,
    limit: u64,
) -> std::io::Result<()> {
    use std::io::Read;
    let remaining = (limit + 1).saturating_sub(bytes.len() as u64);
    file.take(remaining).read_to_end(bytes)?;
    Ok(())
}

#[cfg(test)]
mod inventory_read_tests {
    use super::*;

    #[test]
    fn inventory_stops_at_the_smaller_remaining_limit_even_when_a_file_grows() {
        for limit in [1250, 262144] {
            let data = vec![b'x'; 512 * 1024];
            let mut reader = &data[1024..];
            let mut prefix = data[..1024].to_vec();
            read_inventory_tail(&mut reader, &mut prefix, limit).unwrap();
            assert_eq!(prefix.len(), limit as usize + 1);
            assert_eq!(reader.len(), data.len() - prefix.len());
        }
    }

    #[test]
    fn regular_inventory_reads_text_across_the_sniff_boundary() {
        let parent = std::env::var_os("FN1_TEST_ROOT").expect("synthetic projects fixture root");
        std::fs::create_dir_all(&parent).unwrap();
        let fixture = tempfile::tempdir_in(parent).unwrap();
        let root = fixture.path();
        let mut text = "a".repeat(1023);
        text.push('€');
        text.push_str(&"b".repeat(262144 - text.len()));
        std::fs::write(root.join("text.txt"), &text).unwrap();
        std::fs::write(root.join("binary.txt"), b"a\0b").unwrap();
        std::fs::write(root.join("empty.txt"), "").unwrap();
        std::fs::write(root.join("too-large.txt"), "a".repeat(262145)).unwrap();

        let files = inventory_entries(root, None).unwrap();
        let find = |name| files.iter().find(|f| f.path == name).unwrap();
        assert_eq!(find("text.txt").content.as_deref(), Some(text.as_str()));
        assert_eq!(find("empty.txt").content.as_deref(), Some(""));
        assert_eq!(find("binary.txt").skip, Some("binary"));
        assert_eq!(find("too-large.txt").skip, Some("size_cap"));

        let candidates = BTreeSet::from(["empty.txt".to_owned()]);
        let selected = inventory_entries(root, Some(&candidates)).unwrap();
        let skipped_text = selected.iter().find(|f| f.path == "text.txt").unwrap();
        assert_eq!(skipped_text.content.as_deref(), Some(""));
    }

    #[test]
    fn a_deleted_file_is_no_gap_and_a_lost_project_folder_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("kept.txt"), "").unwrap();
        let marked = || {
            ["kept.txt", "deleted.txt", "deleted/", "odd\u{fffd}.txt"]
                .map(|path| unreadable(path.to_owned()))
                .into_iter()
                .collect::<Vec<_>>()
        };
        let mut files = marked();
        settle_unreadable(&root, &mut files).unwrap();
        let left = files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>();
        assert_eq!(left, ["kept.txt", "odd\u{fffd}.txt"]);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(settle_unreadable(&root, &mut marked()).unwrap_err().status, 404);
        // Nothing was marked, so nothing depends on the folder any more.
        settle_unreadable(&root, &mut Vec::new()).unwrap();
    }

    #[test]
    fn a_lost_project_folder_ends_the_walk_at_the_first_and_at_later_marks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let (mut unread, mut out) = (0, vec![]);
        mark_unreadable(&root, "a.txt".into(), &mut unread, &mut out).unwrap();
        std::fs::remove_dir(&root).unwrap();
        while mark_unreadable(&root, "b.txt".into(), &mut unread, &mut out).is_ok() {
            assert!(unread < 1000, "a lost folder was never noticed");
        }
        assert_eq!((unread, out.len()), (256, 256));
        mark_unreadable(&root, "c.txt".into(), &mut 0, &mut vec![]).unwrap_err();
    }

    #[test]
    fn a_long_list_of_skipped_files_is_cut_after_the_unread_ones_and_counted_whole() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("late.txt"), "").unwrap();
        let row = |path: String, reason| ProjectTextFile { skip: Some(reason), ..unreadable(path) };
        let mut files = (0..300)
            .map(|i| row(format!("big{i:03}.txt"), "size_cap"))
            .collect::<Vec<_>>();
        files.push(row("picture.png".into(), "binary"));
        files.push(row(".env.local".into(), UNREADABLE));
        files.push(row("closed/".into(), UNREADABLE));
        let mut skipped = AnswerGaps::of(&files);
        skipped.add_unread(dir.path(), "late.txt");
        skipped.add_unread(dir.path(), "deleted.txt");
        let mut answer = json!({});
        skipped.write_to(&mut answer);
        assert_eq!(answer["skippedFileCount"], 302);
        assert_eq!(left_out_count(&files), 301);
        let rows = answer["skippedFiles"].as_array().unwrap();
        assert_eq!(rows.len(), 200);
        let first = ["closed/", "late.txt", "big000.txt"];
        assert!(rows.iter().zip(first).all(|(row, path)| row["path"] == path), "{answer}");
        assert_eq!(rows[1]["reason"], "unreadable");
        assert_eq!(rows[2]["reason"], "size_cap");

        let mut whole = json!({});
        AnswerGaps::of(&files[300..301]).write_to(&mut whole);
        assert_eq!(whole, json!({}));
    }

    #[test]
    fn a_gap_of_the_first_pass_is_named_unless_protected_or_deleted() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("reopened")).unwrap();
        std::fs::create_dir(dir.path().join("secrets")).unwrap();
        let gaps = ["deleted.txt", "reopened/", "secrets/"].map(str::to_owned);
        let rows = gaps
            .iter()
            .filter_map(|gap| unread_row(dir.path(), gap))
            .map(Field::encode)
            .collect::<Vec<_>>();
        assert_eq!(rows, [json!({"path":"reopened/","reason":"unreadable"})]);
    }
}

/// Read a previously admitted text candidate. Re-resolve the path for this
/// access and charge at most its reservation plus the overflow sentinel.
/// A changed size or classification invalidates the selection.
pub fn inventory_body(root: &Path, file: &ProjectTextFile) -> ProjectsResult<String> {
    let path = crate::files::tree::readable(&file.path)?;
    let target = crate::fs::checked_path(root, &path, false)?;
    let changed = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    if path != file.path || file.skip.is_some() || file.size > FILE_LIMIT || !std::fs::metadata(&target)?.is_file() {
        return Err(changed().into());
    }
    let mut handle = std::fs::File::open(target)?;
    let mut bytes = Vec::with_capacity(file.size as usize + 1);
    read_inventory_tail(&mut handle, &mut bytes, file.size)?;
    if bytes.len() as u64 != file.size || bytes[..bytes.len().min(1024)].contains(&0) {
        return Err(changed().into());
    }
    Ok(String::from_utf8(bytes)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

pub fn inventory(root: &Path) -> ProjectsResult<BTreeMap<String, Vec<u8>>> {
    Ok(inventory_entries(root, None)?
        .into_iter()
        .filter_map(|f| f.content.map(|s| (f.path, s.into_bytes())))
        .collect())
}
