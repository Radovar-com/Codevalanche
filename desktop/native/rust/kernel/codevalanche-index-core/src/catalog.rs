//! The file catalog: what exists, and whether it is still what it was.
//!
//! ## Identity, not timestamps
//!
//! A cached answer is only safe to serve if the inputs it was derived from
//! still have the identity they had when it was computed. [`FileIdentity`]
//! is that identity, and it is deliberately layered: size and mtime are cheap
//! and answer "probably unchanged", a content digest is expensive and answers
//! "certainly unchanged". The catalog stores both and lets each consumer choose,
//! rather than picking for them — a 200 MB asset and a 40-line source file do
//! not deserve the same check.
//!
//! What the catalog will not do is decide by clock. A TTL in a coding agent
//! produces an edit applied to a file the agent believes has different content,
//! and no amount of tuning the TTL removes that; only comparing identities does.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// What a path was, cheaply comparable.
///
/// `sha256` is `None` when the file was too large to hash under the pass
/// budget, or when the catalog was built in metadata-only mode. A consumer that
/// requires certainty must treat `None` as "unknown", never as "unchanged" —
/// that substitution is the bug this field's optionality exists to make
/// visible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIdentity {
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

impl FileIdentity {
    /// Cheap comparison: same size, same mtime.
    ///
    /// Honest about what it proves. A filesystem with one-second mtime
    /// resolution can hide an edit that preserved the size, so this answers
    /// "probably the same" and the method name says so.
    pub fn probably_matches(&self, other: &Self) -> bool {
        self.size == other.size && self.modified_ms == other.modified_ms
    }

    /// Certain comparison, available only when both sides carry a digest.
    ///
    /// Returns `None` when either digest is missing: a caller that needs
    /// certainty must see the absence rather than receive a `false` it might
    /// read as "changed" or a `true` it might read as "safe".
    pub fn certainly_matches(&self, other: &Self) -> Option<bool> {
        match (&self.sha256, &other.sha256) {
            (Some(left), Some(right)) => Some(left == right),
            _ => None,
        }
    }
}

/// One entry in the catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    /// Workspace-relative, forward-slash separated. The catalog never stores an
    /// absolute path: a catalog that did could not be moved with its workspace,
    /// and the first thing anyone does with a workspace is move it.
    pub path: String,
    pub identity: FileIdentity,
    pub is_dir: bool,
    /// True when the walk saw a symlink, junction, or other reparse point and
    /// did not follow it.
    pub is_link: bool,
    /// True when the file was over the content-index size bound, so it is
    /// cataloged by identity but its content was never read.
    pub content_skipped: bool,
}

impl FileEntry {
    /// The file extension, lowercased, without the dot. `None` for a dotfile
    /// with no extension or a path that has none.
    pub fn extension(&self) -> Option<String> {
        let name = self.path.rsplit('/').next()?;
        let dot = name.rfind('.')?;
        if dot == 0 {
            return None;
        }
        Some(name[dot + 1..].to_ascii_lowercase())
    }
}

/// What changed between two catalogs.
///
/// Ordered vectors, not sets: a consumer replaying a delta needs a stable order
/// to produce a stable result, and "which order" is not a question worth
/// leaving to a hash map's iteration.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDelta {
    pub added: Vec<FileEntry>,
    pub changed: Vec<FileEntry>,
    pub removed: Vec<String>,
    /// Entries whose cheap identity matched, so their content was not re-read.
    pub unchanged: usize,
}

impl CatalogDelta {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.changed.is_empty() && self.removed.is_empty()
    }

    #[inline]
    pub fn touched(&self) -> usize {
        self.added.len() + self.changed.len() + self.removed.len()
    }

    /// Every path the delta mentions, in stable order, for cache invalidation.
    pub fn touched_paths(&self) -> Vec<&str> {
        let mut paths: Vec<&str> = self
            .added
            .iter()
            .chain(self.changed.iter())
            .map(|entry| entry.path.as_str())
            .chain(self.removed.iter().map(String::as_str))
            .collect();
        paths.sort_unstable();
        paths.dedup();
        paths
    }
}

/// The catalog format version, carried in the persisted form.
pub const CATALOG_FORMAT: &str = "codevalanche-index-catalog/v1";

/// A snapshot of a workspace tree.
///
/// A `BTreeMap` rather than a `HashMap`: every operation that serializes,
/// diffs, or hashes a catalog needs a deterministic order, and getting that by
/// sorting at each use site is both slower and easy to forget once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub format: String,
    /// Workspace root the paths are relative to, recorded so a catalog cannot
    /// be silently applied to the wrong tree.
    pub root: String,
    pub entries: BTreeMap<String, FileEntry>,
    /// True when the walk hit its entry cap, so the catalog is a prefix of the
    /// tree rather than the whole of it.
    pub truncated: bool,
    /// Total bytes of the files cataloged.
    pub total_bytes: u64,
}

impl Catalog {
    pub fn new(root: impl Into<String>) -> Self {
        Self {
            format: CATALOG_FORMAT.to_owned(),
            root: root.into(),
            entries: BTreeMap::new(),
            truncated: false,
            total_bytes: 0,
        }
    }

    pub fn insert(&mut self, entry: FileEntry) {
        if !entry.is_dir {
            self.total_bytes = self.total_bytes.saturating_add(entry.identity.size);
        }
        self.entries.insert(entry.path.clone(), entry);
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&self, path: &str) -> Option<&FileEntry> {
        self.entries.get(path)
    }

    /// Files only, in path order.
    pub fn files(&self) -> impl Iterator<Item = &FileEntry> {
        self.entries.values().filter(|entry| !entry.is_dir)
    }

    /// Compares this catalog against a newer one.
    ///
    /// The comparison uses the certain digest when both sides have one and
    /// falls back to the cheap identity otherwise — and an entry whose old side
    /// had a digest while the new side does not counts as **changed**, not
    /// unchanged. Losing certainty is not evidence of sameness.
    pub fn delta_to(&self, next: &Self) -> CatalogDelta {
        let mut delta = CatalogDelta::default();
        for (path, entry) in &next.entries {
            match self.entries.get(path) {
                None => delta.added.push(entry.clone()),
                Some(previous) => {
                    let same = match previous.identity.certainly_matches(&entry.identity) {
                        Some(verdict) => verdict,
                        None => {
                            previous.identity.sha256.is_none()
                                && entry.identity.sha256.is_none()
                                && previous.identity.probably_matches(&entry.identity)
                                && previous.is_dir == entry.is_dir
                        }
                    };
                    if same && previous.is_dir == entry.is_dir {
                        delta.unchanged += 1;
                    } else {
                        delta.changed.push(entry.clone());
                    }
                }
            }
        }
        for path in self.entries.keys() {
            if !next.entries.contains_key(path) {
                delta.removed.push(path.clone());
            }
        }
        delta
    }

    /// A stable digest over the catalog, so a derived artifact can record which
    /// exact tree state it was built from.
    pub fn fingerprint(&self) -> String {
        let mut hasher = codevalanche_sha256::Sha256::new();
        hasher.update(self.root.as_bytes());
        hasher.update(&[0]);
        for (path, entry) in &self.entries {
            hasher.update(path.as_bytes());
            hasher.update(&[0]);
            hasher.update(&entry.identity.size.to_le_bytes());
            hasher.update(entry.identity.modified_ms.unwrap_or(0).to_le_bytes().as_slice());
            hasher.update(entry.identity.sha256.as_deref().unwrap_or("").as_bytes());
            hasher.update(&[u8::from(entry.is_dir), u8::from(entry.is_link), 0]);
        }
        codevalanche_sha256::to_hex(&hasher.finalize())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str, size: u64, mtime: i64, sha: Option<&str>) -> FileEntry {
        FileEntry {
            path: path.to_owned(),
            identity: FileIdentity {
                size,
                modified_ms: Some(mtime),
                sha256: sha.map(str::to_owned),
            },
            is_dir: false,
            is_link: false,
            content_skipped: false,
        }
    }

    #[test]
    fn a_missing_digest_is_unknown_rather_than_unchanged() {
        let with = FileIdentity { size: 1, modified_ms: Some(1), sha256: Some("a".repeat(64)) };
        let without = FileIdentity { size: 1, modified_ms: Some(1), sha256: None };
        assert_eq!(with.certainly_matches(&without), None);
        assert_eq!(without.certainly_matches(&without), None);
        // The cheap check still answers, and says so in its name.
        assert!(with.probably_matches(&without));
    }

    #[test]
    fn losing_a_digest_counts_as_changed_not_unchanged() {
        let mut before = Catalog::new("/w");
        before.insert(entry("a.rs", 10, 100, Some(&"1".repeat(64))));
        let mut after = Catalog::new("/w");
        after.insert(entry("a.rs", 10, 100, None));

        let delta = before.delta_to(&after);
        assert_eq!(delta.unchanged, 0);
        assert_eq!(delta.changed.len(), 1, "losing certainty is not evidence of sameness");
    }

    #[test]
    fn the_delta_reports_additions_changes_and_removals_in_stable_order() {
        let mut before = Catalog::new("/w");
        before.insert(entry("keep.rs", 1, 1, Some(&"a".repeat(64))));
        before.insert(entry("edit.rs", 2, 2, Some(&"b".repeat(64))));
        before.insert(entry("gone.rs", 3, 3, Some(&"c".repeat(64))));

        let mut after = Catalog::new("/w");
        after.insert(entry("keep.rs", 1, 1, Some(&"a".repeat(64))));
        after.insert(entry("edit.rs", 9, 9, Some(&"d".repeat(64))));
        after.insert(entry("new.rs", 4, 4, Some(&"e".repeat(64))));

        let delta = before.delta_to(&after);
        assert_eq!(delta.unchanged, 1);
        assert_eq!(delta.changed.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["edit.rs"]);
        assert_eq!(delta.added.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["new.rs"]);
        assert_eq!(delta.removed, vec!["gone.rs".to_owned()]);
        assert_eq!(delta.touched(), 3);
        assert_eq!(delta.touched_paths(), ["edit.rs", "gone.rs", "new.rs"]);
        assert!(!delta.is_empty());
    }

    #[test]
    fn a_catalog_compared_with_itself_reports_nothing_changed() {
        let mut catalog = Catalog::new("/w");
        catalog.insert(entry("a.rs", 1, 1, Some(&"a".repeat(64))));
        catalog.insert(entry("b.rs", 2, 2, None));
        let delta = catalog.delta_to(&catalog);
        assert!(delta.is_empty(), "{delta:?}");
        assert_eq!(delta.unchanged, 2);
    }

    #[test]
    fn the_fingerprint_changes_with_content_and_is_order_independent() {
        let mut one = Catalog::new("/w");
        one.insert(entry("a.rs", 1, 1, Some(&"a".repeat(64))));
        one.insert(entry("b.rs", 2, 2, Some(&"b".repeat(64))));

        let mut two = Catalog::new("/w");
        // Inserted in the opposite order; the BTreeMap makes the digest identical.
        two.insert(entry("b.rs", 2, 2, Some(&"b".repeat(64))));
        two.insert(entry("a.rs", 1, 1, Some(&"a".repeat(64))));
        assert_eq!(one.fingerprint(), two.fingerprint());

        let mut three = Catalog::new("/w");
        three.insert(entry("a.rs", 1, 1, Some(&"a".repeat(64))));
        three.insert(entry("b.rs", 2, 2, Some(&"c".repeat(64))));
        assert_ne!(one.fingerprint(), three.fingerprint());

        // A different root is a different catalog even with identical entries.
        let mut elsewhere = Catalog::new("/other");
        elsewhere.insert(entry("a.rs", 1, 1, Some(&"a".repeat(64))));
        elsewhere.insert(entry("b.rs", 2, 2, Some(&"b".repeat(64))));
        assert_ne!(one.fingerprint(), elsewhere.fingerprint());
    }

    #[test]
    fn total_bytes_counts_files_and_ignores_directories() {
        let mut catalog = Catalog::new("/w");
        catalog.insert(entry("a.rs", 100, 1, None));
        let mut dir = entry("src", 999, 1, None);
        dir.is_dir = true;
        catalog.insert(dir);
        assert_eq!(catalog.total_bytes, 100);
        assert_eq!(catalog.len(), 2);
        assert_eq!(catalog.files().count(), 1);
    }

    #[test]
    fn extensions_are_lowercased_and_dotfiles_have_none() {
        assert_eq!(entry("a/b/C.RS", 0, 0, None).extension().as_deref(), Some("rs"));
        assert_eq!(entry("a/.env", 0, 0, None).extension(), None);
        assert_eq!(entry("a/.env.local", 0, 0, None).extension().as_deref(), Some("local"));
        assert_eq!(entry("Makefile", 0, 0, None).extension(), None);
    }

    #[test]
    fn the_catalog_round_trips_through_json() {
        let mut catalog = Catalog::new("/w");
        catalog.insert(entry("a.rs", 1, 1, Some(&"a".repeat(64))));
        catalog.truncated = true;
        let json = serde_json::to_string(&catalog).expect("serialize");
        let back: Catalog = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, catalog);
        assert_eq!(back.format, CATALOG_FORMAT);
    }
}
