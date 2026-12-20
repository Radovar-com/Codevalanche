//! The bounded walk: a directory tree in, a [`Catalog`] out.
//!
//! Every hard part of this module is something a real workspace has already
//! done to an indexer: a `node_modules` with a quarter of a million files, a
//! junction pointing at its own grandparent, a 2 GB log sitting next to the
//! source, a file an editor holds open with an exclusive lock. None of those may
//! hang the walk and none may abort it. Each one is either a bound reached — a
//! flag, or a refusal recorded against the path that caused it — or an entry
//! cataloged with less information than usual and honest about which.
//!
//! ## Two caps, two different answers
//!
//! [`IndexLimits::max_depth`] is a **local anomaly**. One pathological branch —
//! a generated `.pnpm` chain, a fixture that nests forty directories to test a
//! parser — says nothing about the rest of the tree, so the branch is refused,
//! the refusal is recorded in [`WalkReport::errors`] with the path, and the walk
//! carries on. Aborting the whole index because one corner is deep would throw
//! away a correct answer about everything else.
//!
//! [`IndexLimits::max_entries`] is a **global budget**. Once it is spent there
//! is nothing left to spend on the rest of the tree, so the walk stops and
//! [`Catalog::truncated`] says the catalog is a prefix rather than the whole.
//! One flag on the catalog, not a per-path error, because the fact worth
//! carrying is "this catalog is incomplete", and every consumer of an incomplete
//! catalog needs to see it without reading a list of strings.
//!
//! Neither is an `Err`. A walk that refuses to produce anything because a
//! workspace is large is a walk the product cannot ship; a walk that says
//! exactly what it left out is one it can.
//!
//! ## Order is a contract
//!
//! `read_dir` returns entries in whatever order the filesystem finds cheap, and
//! that order differs between NTFS and ext4, between a fresh clone and one
//! that has been edited for a month. If the walk inherited it, then the prefix
//! that survives [`IndexLimits::max_entries`] and the set of files that fit
//! inside [`IndexLimits::max_pass_bytes`] would differ run to run on the same
//! tree — two indexes of one workspace, disagreeing, with nothing in the output
//! to explain why. So every directory listing is sorted before it is used, and
//! recursion is an explicit stack: a directory's whole listing is recorded in
//! name order, then its subdirectories are descended in that same order, depth
//! first. Shallow entries therefore land before deep ones, which is also the
//! prefix worth keeping when the budget runs out.
//!
//! ## What the walk reads
//!
//! Content is read only for the digest, only for files under
//! [`IndexLimits::max_indexed_file_bytes`], and only while the pass budget
//! lasts. Past either bound the file is still cataloged — knowing a 2 GB log
//! exists and changed size is useful even when reading it is not affordable —
//! with `content_skipped` set and no digest, which the staleness rule then reads
//! as "unknown", never as "unchanged".

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use codevalanche_text_core::encoding::{decode, DecodeOptions};
use codevalanche_text_core::TextLimits;
use serde::{Deserialize, Serialize};

use crate::catalog::{Catalog, CatalogDelta, FileEntry, FileIdentity};
use crate::error::{IndexError, IndexErrorCode, IndexResult};
use crate::ignore::IgnoreRules;
use crate::limits::IndexLimits;

/// The rule files a walk picks up from the workspace root, in the order they
/// are consulted — later files win, so `.creatorignore` is the last word.
///
/// Public because a caller that wants to re-index when the rules change has to
/// know which paths to watch, and hardcoding the list a second time in the host
/// is how the two drift apart.
pub const IGNORE_FILE_NAMES: &[&str] = &[".gitignore", ".ignore", ".creatorignore"];

/// Bytes pulled from a file per read. Streaming rather than
/// `fs::read`-then-hash: the size the walk stat'ed is a claim about the past,
/// and a file that grew into a 40 GB log between the stat and the read must not
/// become a 40 GB allocation.
const HASH_CHUNK_BYTES: usize = 64 * 1024;

/// How many per-path refusals a report carries before it starts counting
/// instead of listing. An unreadable `node_modules` can produce one error per
/// file, and a report that grows with the damage is a second way to run a
/// machine out of memory.
const MAX_REPORTED_ERRORS: usize = 256;

/// How a walk is bounded and filtered.
///
/// The three booleans are all defaulted to the safe side by
/// [`WalkOptions::default_for`] and all three are the kind of choice that must
/// be the caller's: whether to trust the tree's links, whether directories are
/// worth cataloging, and whether the index is allowed to spend I/O buying
/// certainty about file content.
#[derive(Debug, Clone)]
pub struct WalkOptions {
    /// Follow symlinks, junctions, and other reparse points.
    ///
    /// Off by default. An unfollowed link is still cataloged, with
    /// [`FileEntry::is_link`] set, so the tree is described honestly; it is
    /// simply not descended and its target is not read.
    ///
    /// On, the walk keeps the canonicalized path of every directory it opens
    /// and refuses to follow a link into one already opened, which is what
    /// makes a cycle terminate. The cut is reported in [`WalkReport::errors`]
    /// rather than passed over in silence — a workspace whose links form a
    /// cycle is a workspace whose index is missing something, and the user is
    /// entitled to know which link did it.
    pub follow_links: bool,
    /// Put directories in the catalog too.
    ///
    /// Off by default: the directory structure is implied by the file paths,
    /// and on a large tree the directory entries are pure overhead for every
    /// consumer that only ever asks about files. Turn it on when the shape of
    /// the tree is the answer — a file-tree panel, an "is this directory
    /// empty" question.
    pub include_dirs: bool,
    /// Hash file content into [`FileIdentity::sha256`].
    ///
    /// On by default, because this crate exists to answer "is the cached
    /// answer still valid" with certainty, and size-and-mtime can only answer
    /// "probably". The cost is bounded twice over, by the per-file and the
    /// per-pass byte limits.
    pub hash_content: bool,
    /// The rule set every path is judged against.
    pub ignore: IgnoreRules,
    /// Extra gitignore lines for this one walk, appended after `ignore` so they
    /// are the last word — that is what makes a caller-supplied exclusion able
    /// to override the workspace's own rules rather than merely join them.
    ///
    /// Kept as unparsed text rather than a second [`IgnoreRules`] so a bad line
    /// fails the walk that used it, at the point of use, with the line quoted.
    pub extra_ignores: Vec<String>,
}

impl WalkOptions {
    /// The options a workspace index starts from: no links followed, files
    /// only, content hashed, no rules of its own.
    ///
    /// "No rules" is not "no filtering". Two layers sit outside the rule set:
    /// [`crate::credential_policy`], which cannot be overridden at all, and
    /// [`crate::generated_dir`], which any rule may override but which applies
    /// when none does. A caller who genuinely ships a `dist/` tree writes a
    /// negation and gets it.
    ///
    /// What is NOT included is the workspace's own `.gitignore` — see
    /// [`WalkOptions::for_root`] for why that has to be asked for.
    ///
    /// # Errors
    ///
    /// [`IndexErrorCode::RootMissing`] when `root` is not a directory, and
    /// whatever [`load_ignore_files`] refuses.
    pub fn default_for(root: &Path) -> IndexResult<Self> {
        Self::for_root(root, false)
    }

    /// Walk options for `root`, choosing whether the workspace's own ignore
    /// files take part.
    ///
    /// # Why reading `.gitignore` is OFF by default
    ///
    /// It is the more accurate answer — a project's own ignore file is the best
    /// statement of what in it is derived — and it is a capability the
    /// TypeScript this vertical replaces does not have at all. That asymmetry is
    /// precisely why it cannot be the default: while both implementations are
    /// live, a Rust walk that honours `.gitignore` and a TypeScript walk that
    /// does not are looking at two different workspaces, and every parity claim
    /// between them is then measuring the wrong thing.
    ///
    /// So it waits behind an explicit request, and the request is where that
    /// decision gets recorded.
    ///
    /// Note what is no longer loaded here: the flat `DEFAULT_IGNORES` glob list.
    /// Its entries live in [`crate::generated_dir`] now, consulted as a default
    /// BENEATH the rules rather than compiled as rules — because as rules they
    /// hid `app/target/page.tsx`, which is a page a human wrote.
    pub fn for_root(root: &Path, use_workspace_ignore_files: bool) -> IndexResult<Self> {
        // The root is checked here even when no rule file is going to be read.
        // It used to be checked as a side effect of reading them, and losing
        // that when the read became optional would move the refusal for a
        // missing root from "building the options" to "somewhere inside the
        // walk" — later, and further from the caller that got the path wrong.
        if !root.is_dir() {
            return Err(IndexError::new(
                IndexErrorCode::RootMissing,
                if root.exists() { "walk root is not a directory" } else { "walk root does not exist" },
            )
            .with_path(root.display().to_string()));
        }
        let mut ignore = IgnoreRules::empty();
        if use_workspace_ignore_files {
            ignore.extend(load_ignore_files(root, &IndexLimits::DEFAULT)?)?;
        }
        Ok(Self {
            follow_links: false,
            include_dirs: false,
            hash_content: true,
            ignore,
            extra_ignores: Vec::new(),
        })
    }
}

/// The catalog a walk produced and what it cost to produce.
///
/// The counters are not statistics for a log line. They are the evidence for
/// the question every user of a file index eventually asks — "why is my file
/// not in there?" — and each one points at a different answer: `ignored` says a
/// rule excluded it, `skipped_links` says the walk stopped at a link,
/// `truncated` on the catalog says the budget ran out before reaching it, and
/// `errors` says the filesystem refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkReport {
    pub catalog: Catalog,
    /// Entries the walk stat'ed and accepted. Larger than `catalog.len()` when
    /// `include_dirs` is off, because a directory still costs a listing whether
    /// or not it is recorded.
    pub visited: usize,
    /// Entries a rule excluded. A pruned directory counts **once**, not once
    /// per file underneath it: the walk never opened it, so it cannot know how
    /// many that would have been, and inventing a number would be worse than a
    /// small one.
    pub ignored: usize,
    /// Links recorded but not traversed, which is exactly the number of catalog
    /// entries carrying [`FileEntry::is_link`].
    pub skipped_links: usize,
    /// Per-path refusals, each prefixed with the workspace-relative path. Capped
    /// at [`MAX_REPORTED_ERRORS`], after which a final line counts the rest.
    pub errors: Vec<String>,
}

/// Walks `root` and returns the catalog it produced.
///
/// # Errors
///
/// [`IndexErrorCode::RootMissing`] when `root` is not a readable directory, and
/// [`IndexErrorCode::MalformedRule`] when `options.extra_ignores` does not
/// parse. Nothing the tree itself contains produces an `Err`: a file that
/// cannot be read, a branch that is too deep, and a link loop are all recorded
/// and walked past, because a walk that dies on the first locked file in a
/// user's workspace is a walk that never finishes on Windows.
pub fn walk(root: &Path, options: &WalkOptions, limits: &IndexLimits) -> IndexResult<WalkReport> {
    walk_while(root, options, limits, &|| true)
}

/// A stopped walk always marks the catalog incomplete.
pub fn walk_while(
    root: &Path,
    options: &WalkOptions,
    limits: &IndexLimits,
    active: &dyn Fn() -> bool,
) -> IndexResult<WalkReport> {
    let mut walker = Walker::new(root, options, limits, None)?;
    walker.run(root, active);
    Ok(walker.finish())
}

/// Re-walks `root`, reusing digests from `previous` for every entry whose cheap
/// identity is unchanged, and returns the new catalog with the delta from the
/// old one.
///
/// The reuse is the entire point of the incremental path: hashing a 300 MB
/// workspace takes seconds, and a coding agent asks "what changed" between
/// every turn. Reuse is gated on size **and** mtime both matching, and only
/// ever copies a digest the previous walk actually computed — a missing digest
/// is never upgraded to "unchanged", which is the substitution the staleness
/// rule forbids.
///
/// # Errors
///
/// Everything [`walk`] refuses, plus [`IndexErrorCode::PathInvalid`] when
/// `previous` was built for a different root. Pairing a catalog with the wrong
/// tree would silently reuse digests from unrelated files, which is the worst
/// failure this crate has — an agent editing a file whose content it believes
/// it knows.
pub fn refresh(
    root: &Path,
    previous: &Catalog,
    options: &WalkOptions,
    limits: &IndexLimits,
) -> IndexResult<(Catalog, CatalogDelta)> {
    let mut walker = Walker::new(root, options, limits, Some(previous))?;
    walker.run(root, &|| true);
    let next = walker.finish().catalog;
    let delta = previous.delta_to(&next);
    Ok((next, delta))
}

/// Reads the ignore rule files sitting in the workspace root, in
/// [`IGNORE_FILE_NAMES`] order.
///
/// Root only. A nested `.gitignore` needs a base directory to be scoped to, and
/// discovering nested rule files means walking the tree those very rules are
/// supposed to bound; a caller that wants them can add them with
/// [`IgnoreRules::extend`] and the base spelled out. The cost of the omission is
/// indexing more than the repository would — slower, never wrong — which is the
/// right way round for a filter.
///
/// Bytes go through the text kernel's decoder rather than
/// [`String::from_utf8`], because a `.gitignore` saved by a Windows editor opens
/// with a UTF-8 BOM, and a BOM left in place turns the first rule into
/// `\u{feff}node_modules/` — a rule that matches nothing, silently, and lands a
/// quarter of a million files in the index.
///
/// # Errors
///
/// [`IndexErrorCode::RootMissing`] when `root` is not a directory,
/// [`IndexErrorCode::ReadFailed`] when a rule file exists but cannot be read,
/// [`IndexErrorCode::LimitExceeded`] when one is larger than
/// [`IndexLimits::max_indexed_file_bytes`], [`IndexErrorCode::TextKernel`] when
/// one is not text, and [`IndexErrorCode::MalformedRule`] for a bad line. A
/// rule file that exists is never skipped on error: half a filter is a filter
/// nobody can reason about.
pub fn load_ignore_files(root: &Path, limits: &IndexLimits) -> IndexResult<IgnoreRules> {
    check_root(root)?;
    let mut rules = IgnoreRules::empty();
    for name in IGNORE_FILE_NAMES {
        let path = root.join(name);
        // Absent is the common case and not an error; present-but-unreadable is.
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if meta.len() > limits.max_indexed_file_bytes {
            return Err(IndexError::limit_exceeded(format!(
                "ignore file is {} bytes, over the {}-byte content bound",
                meta.len(),
                limits.max_indexed_file_bytes
            ))
            .with_path(display_path(&path)));
        }
        let bytes = fs::read(&path).map_err(|error| {
            IndexError::read_failed(display_path(&path), format!("ignore file: {error}"))
        })?;
        let decoded = decode(&bytes, &DecodeOptions::STRICT, &TextLimits::DEFAULT)
            .map_err(|error| IndexError::from_text(&error, Some(&display_path(&path))))?;
        rules.extend(IgnoreRules::parse(&decoded.text, "", limits)?)?;
    }
    Ok(rules)
}

/// One directory the walk still owes a listing to.
struct Frame {
    path: PathBuf,
    /// Workspace-relative, forward-slash separated; empty for the root.
    rel: String,
    /// Path segments below the root. The root is 0, its children are 1.
    depth: usize,
}

/// What hashing one file cost and produced.
struct Hashed {
    /// `None` when the file outgrew the per-file bound between the stat and the
    /// read, which is a growing log file, not a stable one worth a digest.
    digest: Option<String>,
    bytes_read: u64,
}

/// The walk's mutable state, in one place so the traversal reads as a loop
/// rather than as a function with fourteen out-parameters.
struct Walker<'a> {
    options: &'a WalkOptions,
    limits: &'a IndexLimits,
    rules: Cow<'a, IgnoreRules>,
    previous: Option<&'a Catalog>,
    catalog: Catalog,
    visited: usize,
    ignored: usize,
    skipped_links: usize,
    errors: Vec<String>,
    suppressed: usize,
    bytes_read: u64,
    /// Canonicalized directories already descended, populated only when links
    /// are followed. Without it, `a/link -> a` is an infinite walk.
    seen_dirs: BTreeSet<PathBuf>,
    /// Reused across files so a 250 000-file walk does not allocate a 64 KiB
    /// buffer 250 000 times.
    buffer: Vec<u8>,
}

impl<'a> Walker<'a> {
    fn new(
        root: &Path,
        options: &'a WalkOptions,
        limits: &'a IndexLimits,
        previous: Option<&'a Catalog>,
    ) -> IndexResult<Self> {
        let label = root_label(root);
        if let Some(previous) = previous.filter(|old| old.root != label) {
            return Err(IndexError::new(
                IndexErrorCode::PathInvalid,
                format!(
                    "previous catalog was built for root `{}`, refresh was asked for `{label}`",
                    previous.root
                ),
            )
            .with_path(label));
        }
        check_root(root)?;
        let mut rules = Cow::Borrowed(&options.ignore);
        if !options.extra_ignores.is_empty() {
            let extra = IgnoreRules::parse(&options.extra_ignores.join("\n"), "", limits)?;
            rules.to_mut().extend(extra)?;
        }
        Ok(Self {
            options,
            limits,
            rules,
            previous,
            catalog: Catalog::new(label),
            visited: 0,
            ignored: 0,
            skipped_links: 0,
            errors: Vec::new(),
            suppressed: 0,
            bytes_read: 0,
            seen_dirs: BTreeSet::new(),
            buffer: Vec::new(),
        })
    }

    /// The traversal. An explicit stack, never recursion: the depth of a
    /// user-supplied tree is not something the call stack should be asked to
    /// survive, and a stack overflow is the one failure mode that cannot be
    /// turned into a typed refusal.
    fn run(&mut self, root: &Path, active: &dyn Fn() -> bool) {
        if self.options.follow_links {
            match fs::canonicalize(root) {
                Ok(real) => {
                    self.seen_dirs.insert(real);
                }
                // Not fatal: the guard still catches the cycle one step later,
                // when the link's target canonicalizes to a directory already
                // in the set.
                Err(error) => {
                    self.record_error("", &format!("root cannot be canonicalized: {error}"))
                }
            }
        }

        let mut stack = vec![Frame { path: root.to_path_buf(), rel: String::new(), depth: 0 }];
        while let Some(frame) = stack.pop() {
            if !active() {
                self.catalog.truncated = true;
                break;
            }
            let Some(names) = self.list_dir(&frame, active) else {
                if self.catalog.truncated {
                    break;
                }
                continue;
            };
            let first_child = stack.len();
            for name in names {
                if !active() || self.visited >= self.limits.max_entries {
                    self.catalog.truncated = true;
                    break;
                }
                if let Some(next) = self.visit(&frame, name) {
                    stack.push(next);
                }
            }
            if self.catalog.truncated {
                break;
            }
            // Reverse only this directory's children, preserving pending siblings.
            stack[first_child..].reverse();
        }
    }

    /// Sorted names, or no listing on refusal, cancellation or exhausted budget.
    fn list_dir(&mut self, frame: &Frame, active: &dyn Fn() -> bool) -> Option<Vec<String>> {
        let reader = match fs::read_dir(&frame.path) {
            Ok(reader) => reader,
            Err(error) => {
                self.record_error(&frame.rel, &format!("directory cannot be listed: {error}"));
                return None;
            }
        };
        let mut names = Vec::new();
        for entry in reader {
            if !active() {
                self.catalog.truncated = true;
                return None;
            }
            match entry {
                Ok(entry) => match entry.file_name().into_string() {
                    // At the exact cap empty directories still fit. One more usable
                    // name proves truncation without collecting or sorting the rest.
                    Ok(_) if self.visited >= self.limits.max_entries => {
                        self.catalog.truncated = true;
                        return None;
                    }
                    Ok(name) => names.push(name),
                    // A lossy path is a path that cannot be reopened, and a
                    // catalog entry nobody can act on is worse than a gap the
                    // report names.
                    Err(raw) => self.record_error(
                        &frame.rel,
                        &format!(
                            "entry `{}` is not valid Unicode and has no catalog path",
                            raw.to_string_lossy()
                        ),
                    ),
                },
                Err(error) => {
                    self.record_error(&frame.rel, &format!("directory entry unreadable: {error}"));
                }
            }
        }
        names.sort_unstable();
        Some(names)
    }

    /// Stats one child, catalogs it, and returns the frame to descend into when
    /// it is a directory the walk is allowed to open.
    fn visit(&mut self, frame: &Frame, name: String) -> Option<Frame> {
        let child = frame.path.join(&name);
        let rel =
            if frame.rel.is_empty() { name } else { format!("{}/{name}", frame.rel) };

        let link_meta = match fs::symlink_metadata(&child) {
            Ok(meta) => meta,
            Err(error) => {
                self.record_error(&rel, &format!("cannot be stat'ed: {error}"));
                return None;
            }
        };
        let is_link = link_meta.file_type().is_symlink();

        // An unfollowed link is a leaf whatever it points at, and is judged by
        // the ignore rules as one: the walk will not open it, so calling it a
        // directory would let `build/` hide a link that is not a build tree.
        let (meta, is_dir, follow) = if is_link && self.options.follow_links {
            match fs::metadata(&child) {
                Ok(target) => {
                    let target_is_dir = target.is_dir();
                    (target, target_is_dir, true)
                }
                Err(error) => {
                    self.record_error(
                        &rel,
                        &format!("link target unreadable, cataloging the link itself: {error}"),
                    );
                    (link_meta, false, false)
                }
            }
        } else if is_link {
            (link_meta, false, false)
        } else {
            let plain_is_dir = link_meta.is_dir();
            (link_meta, plain_is_dir, false)
        };

        if self.rules.is_ignored(&rel, is_dir) {
            self.ignored += 1;
            return None;
        }
        self.visited += 1;

        let depth = frame.depth + 1;
        let descend = is_dir && (!is_link || follow)
            && self.can_descend(&child, &rel, depth, is_link);
        if descend && !self.options.include_dirs {
            return Some(Frame { path: child, rel, depth });
        }

        // "Followed" means the walk used the target: descended it, or read it.
        // Anything else is a link the catalog must flag, and the flag and the
        // counter are the same fact so they are computed from the same value.
        let followed = follow && (!is_dir || descend);
        let recorded_link = is_link && !followed;
        if recorded_link {
            self.skipped_links += 1;
        }

        // Directory size is forced to zero: Unix reports the size of the
        // directory file itself (4096, typically) and Windows reports nothing,
        // so keeping it would make one catalog per platform out of one tree.
        let size = if is_dir { 0 } else { meta.len() };
        let mut identity = FileIdentity { size, modified_ms: modified_ms(&meta), sha256: None };
        let mut content_skipped = false;
        if self.options.hash_content && !is_dir && !recorded_link {
            match self.digest_for(&child, &rel, &identity) {
                Digest::Computed(hex) => identity.sha256 = Some(hex),
                Digest::Skipped => content_skipped = true,
            }
        }

        let next = descend.then(|| Frame { path: child, rel: rel.clone(), depth });
        if !is_dir || self.options.include_dirs {
            self.catalog.insert(FileEntry {
                path: rel,
                identity,
                is_dir,
                is_link: recorded_link,
                content_skipped,
            });
        }
        next
    }

    fn can_descend(&mut self, child: &Path, rel: &str, depth: usize, is_link: bool) -> bool {
        if let Err(error) = self.limits.check_depth(depth + 1) {
            self.record_error(rel, &format!("{}; branch not descended", error.detail));
            return false;
        }
        !self.options.follow_links || self.claim_directory(child, rel, is_link)
    }

    /// Records a directory as visited and says whether the walk may descend it.
    ///
    /// Only a **link** is refused for landing on a directory already seen. That
    /// asymmetry is the whole guard: every cycle has to pass through a link, so
    /// checking links alone is enough to terminate, while checking real
    /// directories too would drop `real/` from the catalog whenever a `link/`
    /// that sorts earlier happened to claim the same target — hiding a tree
    /// behind the one name the user never typed.
    fn claim_directory(&mut self, child: &Path, rel: &str, is_link: bool) -> bool {
        match fs::canonicalize(child) {
            Ok(real) => {
                if self.seen_dirs.insert(real) || !is_link {
                    return true;
                }
                self.record_error(
                    rel,
                    "link target was already visited through another path and is not followed \
                     again, which is what makes a link loop terminate",
                );
                false
            }
            Err(error) => {
                self.record_error(rel, &format!("cannot be canonicalized: {error}"));
                // A link whose target cannot be resolved cannot be guarded, and
                // an unguarded link is how a walk runs forever. A real
                // directory needs no guard, so it still gets walked.
                !is_link
            }
        }
    }

    /// The digest for one file: reused from the previous catalog when the cheap
    /// identity says nothing moved, computed when the budget allows, skipped
    /// otherwise.
    fn digest_for(&mut self, child: &Path, rel: &str, identity: &FileIdentity) -> Digest {
        if let Some(reused) = self.reusable_digest(rel, identity) {
            return Digest::Computed(reused);
        }
        if !self.limits.indexes_content(identity.size) {
            return Digest::Skipped;
        }
        // The stat size is the estimate the budget is spent against; the read
        // itself is capped at the per-file bound, so the overshoot from a file
        // growing mid-read is bounded by that bound and not by the file.
        if self.bytes_read.saturating_add(identity.size) > self.limits.max_pass_bytes {
            return Digest::Skipped;
        }
        let bound = self.limits.max_indexed_file_bytes;
        match hash_file(child, bound, &mut self.buffer) {
            Ok(hashed) => {
                self.bytes_read = self.bytes_read.saturating_add(hashed.bytes_read);
                match hashed.digest {
                    Some(hex) => Digest::Computed(hex),
                    None => Digest::Skipped,
                }
            }
            Err(error) => {
                self.record_error(rel, &format!("content cannot be read: {error}"));
                Digest::Skipped
            }
        }
    }

    /// The previous walk's digest, when the cheap identity is unchanged.
    ///
    /// Size and mtime both, and only when the previous entry actually carried a
    /// digest. This is the one place the crate trades certainty for speed, and
    /// it trades it exactly as far as [`FileIdentity::probably_matches`] admits
    /// to: a filesystem with coarse mtime resolution can hide a same-size edit
    /// made inside one tick. The alternative — re-hashing a whole workspace
    /// every turn — is the cost the incremental path exists to avoid.
    fn reusable_digest(&self, rel: &str, identity: &FileIdentity) -> Option<String> {
        let previous = self.previous?.get(rel)?;
        if previous.is_dir || !previous.identity.probably_matches(identity) {
            return None;
        }
        previous.identity.sha256.clone()
    }

    fn record_error(&mut self, rel: &str, detail: &str) {
        if self.errors.len() >= MAX_REPORTED_ERRORS {
            self.suppressed += 1;
            return;
        }
        let path = if rel.is_empty() { "." } else { rel };
        self.errors.push(format!("{path}: {detail}"));
    }

    fn finish(mut self) -> WalkReport {
        if self.suppressed > 0 {
            self.errors.push(format!(
                "{} further errors were suppressed; the report lists at most \
                 {MAX_REPORTED_ERRORS}",
                self.suppressed
            ));
        }
        WalkReport {
            catalog: self.catalog,
            visited: self.visited,
            ignored: self.ignored,
            skipped_links: self.skipped_links,
            errors: self.errors,
        }
    }
}

/// What came of trying to hash one file. Two outcomes rather than an
/// `Option<String>` so the call site cannot forget that "no digest" is a state
/// the catalog has to record, not an absence to shrug at.
enum Digest {
    Computed(String),
    Skipped,
}

/// Streams a file into a SHA-256, stopping if it turns out to be larger than
/// `max_bytes`.
///
/// The size check is inside the read loop, not before it: the walk stat'ed the
/// file some milliseconds ago, and a log being appended to right now would
/// otherwise be hashed in full and charged to a budget that had already agreed
/// to something smaller.
fn hash_file(path: &Path, max_bytes: u64, buffer: &mut Vec<u8>) -> std::io::Result<Hashed> {
    let mut file = File::open(path)?;
    if buffer.len() != HASH_CHUNK_BYTES {
        buffer.resize(HASH_CHUNK_BYTES, 0);
    }
    let mut hasher = codevalanche_sha256::Sha256::new();
    let mut bytes_read: u64 = 0;
    loop {
        let read = file.read(buffer)?;
        if read == 0 {
            break;
        }
        bytes_read = bytes_read.saturating_add(read as u64);
        if bytes_read > max_bytes {
            return Ok(Hashed { digest: None, bytes_read });
        }
        hasher.update(&buffer[..read]);
    }
    Ok(Hashed { digest: Some(codevalanche_sha256::to_hex(&hasher.finalize())), bytes_read })
}

/// Milliseconds since the Unix epoch, negative before it.
///
/// `None` when the platform has no mtime for this file rather than a zero: a
/// zero would compare equal to another zero and let two unrelated files look
/// unchanged to [`FileIdentity::probably_matches`].
fn modified_ms(meta: &fs::Metadata) -> Option<i64> {
    let modified = meta.modified().ok()?;
    match modified.duration_since(UNIX_EPOCH) {
        Ok(since) => i64::try_from(since.as_millis()).ok(),
        Err(before) => i64::try_from(before.duration().as_millis()).ok().map(|ms| -ms),
    }
}

/// The root is checked once, up front, so "you pointed me at a file" is a typed
/// refusal instead of an empty catalog the caller has to interpret.
fn check_root(root: &Path) -> IndexResult<()> {
    match fs::metadata(root) {
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(IndexError::new(
            IndexErrorCode::RootMissing,
            "index root exists but is not a directory",
        )
        .with_path(display_path(root))),
        Err(error) => Err(IndexError::new(
            IndexErrorCode::RootMissing,
            format!("index root cannot be read: {error}"),
        )
        .with_path(display_path(root))),
    }
}

/// A path in the spelling the catalog and the error messages use: forward
/// slashes, no `\\?\` prefix. Windows accepts both spellings and prints the
/// backslash one, which would put two spellings of the same root in two
/// catalogs and make them compare unequal.
fn display_path(path: &Path) -> String {
    let slashed = path.to_string_lossy().replace('\\', "/");
    slashed.strip_prefix("//?/").unwrap_or(&slashed).to_owned()
}

/// The root as [`Catalog::root`] records it: [`display_path`] without a trailing
/// separator, so `C:/work` and `C:/work/` produce one catalog and not two.
fn root_label(root: &Path) -> String {
    let shown = display_path(root);
    match shown.strip_suffix('/') {
        // `C:` and `` are not roots anyone meant; only a redundant slash goes.
        Some(rest) if !rest.is_empty() && !rest.ends_with(':') => rest.to_owned(),
        _ => shown,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    static NEXT_TREE: AtomicUsize = AtomicUsize::new(0);

    /// A throwaway tree under the OS temp directory, removed on drop. Nothing
    /// in this module's tests reads or writes anything outside one of these.
    pub(super) struct TempTree {
        pub(super) root: PathBuf,
    }

    impl TempTree {
        pub(super) fn new(tag: &str) -> Self {
            let unique = NEXT_TREE.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir()
                .join(format!("codevalanche-index-walk-{tag}-{}-{unique}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).expect("temp root");
            Self { root }
        }

        fn path(&self, rel: &str) -> PathBuf {
            let mut path = self.root.clone();
            for segment in rel.split('/') {
                path.push(segment);
            }
            path
        }

        pub(super) fn file(&self, rel: &str, contents: &str) -> PathBuf {
            let path = self.path(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("parents");
            }
            fs::write(&path, contents).expect("write file");
            path
        }

        pub(super) fn dir(&self, rel: &str) -> PathBuf {
            let path = self.path(rel);
            fs::create_dir_all(&path).expect("create dir");
            path
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    /// Options with no ignore rules at all, so a test says exactly what it
    /// filters instead of inheriting the floor.
    pub(super) fn bare(hash_content: bool) -> WalkOptions {
        WalkOptions {
            follow_links: false,
            include_dirs: false,
            hash_content,
            ignore: IgnoreRules::empty(),
            extra_ignores: Vec::new(),
        }
    }

    fn rules(text: &str) -> IgnoreRules {
        IgnoreRules::parse(text, "", &IndexLimits::DEFAULT).expect("rules parse")
    }

    pub(super) fn paths(catalog: &Catalog) -> Vec<&str> {
        catalog.entries.keys().map(String::as_str).collect()
    }

    fn digests(catalog: &Catalog) -> usize {
        catalog.files().filter(|entry| entry.identity.sha256.is_some()).count()
    }

    #[test]
    fn a_nested_tree_produces_the_same_catalog_on_every_run() {
        let tree = TempTree::new("stable");
        tree.file("a.txt", "alpha");
        tree.file("m/b.txt", "beta");
        tree.file("m/n/c.txt", "gamma");
        tree.file("z.txt", "zulu");

        let options = bare(true);
        let first = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");
        let second = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");

        assert_eq!(first.catalog, second.catalog, "the same tree must catalog identically");
        assert_eq!(paths(&first.catalog), ["a.txt", "m/b.txt", "m/n/c.txt", "z.txt"]);
        assert!(!first.catalog.truncated);
        assert!(first.errors.is_empty(), "{:?}", first.errors);
        assert_eq!(first.ignored, 0);
        assert_eq!(first.skipped_links, 0);
        // Two directories were listed but not cataloged.
        assert_eq!(first.visited, 6);
        assert_eq!(first.catalog.len(), 4);
        assert_eq!(first.catalog.total_bytes, 5 + 4 + 5 + 4);
        assert_eq!(digests(&first.catalog), 4);
        assert_eq!(
            first.catalog.get("a.txt").expect("a.txt").identity.sha256.as_deref(),
            Some(codevalanche_sha256::sha256_hex(b"alpha").as_str())
        );
        assert_eq!(first.catalog.root, root_label(&tree.root));
        assert!(paths(&first.catalog).iter().all(|path| !path.contains('\\')));
        assert_eq!(first.catalog.fingerprint(), second.catalog.fingerprint());
    }

    #[test]
    fn ignore_rules_prune_directories_and_are_counted_once_each() {
        let tree = TempTree::new("ignore");
        tree.file("a.log", "x");
        tree.file("keep.log", "x");
        tree.file("node_modules/react/index.js", "x");
        tree.file("node_modules/react/deep/more.js", "x");
        tree.file("src/main.rs", "fn main() {}");
        tree.file("target/debug/app.exe", "x");

        // `node_modules` and `target` are no longer supplied as RULES here: they
        // come from the generated-artifact default underneath the rule set, which
        // is what lets `app/target/page.tsx` stay while `target/debug/app.exe`
        // goes. The rules this test supplies are only the ones it is about.
        let ignore = rules("*.log\n!keep.log\n");
        let options = WalkOptions { ignore, ..bare(true) };
        let report = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");

        assert_eq!(paths(&report.catalog), ["keep.log", "src/main.rs"]);
        // a.log, node_modules, target: the pruned directories count once each,
        // because the walk never opened them and cannot know what was inside.
        assert_eq!(report.ignored, 3);
        assert_eq!(report.visited, 3);
        assert!(report.errors.is_empty(), "{:?}", report.errors);
    }

    #[test]
    fn extra_ignores_are_the_callers_last_word_and_a_bad_one_refuses_the_walk() {
        let tree = TempTree::new("extra");
        tree.file("keep.log", "x");
        tree.file("src/main.rs", "x");

        let options = WalkOptions {
            ignore: rules("*.log\n!keep.log\n"),
            extra_ignores: vec!["keep.log".to_owned()],
            ..bare(false)
        };
        let report = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");
        assert_eq!(paths(&report.catalog), ["src/main.rs"], "the extra rule overrides the set");

        let broken = WalkOptions { extra_ignores: vec!["a**b".to_owned()], ..bare(false) };
        let error = walk(&tree.root, &broken, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::MalformedRule);
        assert!(error.detail.contains("a**b"), "the refusal quotes the line: {}", error.detail);
    }

    #[test]
    fn a_too_deep_branch_is_refused_locally_and_the_walk_keeps_going() {
        let tree = TempTree::new("depth");
        tree.file("flat.txt", "x");
        tree.file("one/two/three/four.txt", "x");
        tree.file("other/deep.txt", "x");

        let limits = IndexLimits { max_depth: 2, ..IndexLimits::DEFAULT };
        let report = walk(&tree.root, &bare(false), &limits).expect("walk");

        assert_eq!(paths(&report.catalog), ["flat.txt", "other/deep.txt"]);
        assert!(!report.catalog.truncated, "a deep branch is a local anomaly, not a global cap");
        assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
        let error = &report.errors[0];
        assert!(error.starts_with("one/two: "), "{error}");
        assert!(error.contains("limit is 2"), "{error}");
        assert!(error.contains("not descended"), "{error}");
        // `other` sorts after `one`, so its file proves the walk continued past
        // the refusal instead of unwinding.
        assert!(report.catalog.get("other/deep.txt").is_some());
    }

    #[test]
    fn hashing_is_optional_and_off_means_no_digest_rather_than_a_wrong_one() {
        let tree = TempTree::new("hash");
        tree.file("a.txt", "alpha");

        let with = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT).expect("walk");
        let entry = with.catalog.get("a.txt").expect("a.txt");
        assert_eq!(
            entry.identity.sha256.as_deref(),
            Some(codevalanche_sha256::sha256_hex(b"alpha").as_str())
        );
        assert!(!entry.content_skipped);

        let without = walk(&tree.root, &bare(false), &IndexLimits::DEFAULT).expect("walk");
        let entry = without.catalog.get("a.txt").expect("a.txt");
        assert_eq!(entry.identity.sha256, None);
        assert!(!entry.content_skipped, "nothing was skipped; nothing was asked for");
        assert_eq!(entry.identity.size, 5);
        assert!(entry.identity.modified_ms.is_some());

        // The cheap identity is the same either way; only certainty differs.
        assert!(entry.identity.probably_matches(&with.catalog.get("a.txt").unwrap().identity));
        assert_eq!(
            entry.identity.certainly_matches(&with.catalog.get("a.txt").unwrap().identity),
            None
        );
    }

    #[test]
    fn a_file_over_the_content_bound_is_cataloged_without_a_digest() {
        let tree = TempTree::new("big");
        tree.file("small.txt", "tiny");
        tree.file("big.txt", &"x".repeat(200));

        let limits = IndexLimits { max_indexed_file_bytes: 100, ..IndexLimits::DEFAULT };
        let report = walk(&tree.root, &bare(true), &limits).expect("walk");

        let big = report.catalog.get("big.txt").expect("big.txt");
        assert!(big.content_skipped, "the flag is how a consumer learns the digest is absent");
        assert_eq!(big.identity.sha256, None);
        assert_eq!(big.identity.size, 200, "it is still cataloged by identity");

        let small = report.catalog.get("small.txt").expect("small.txt");
        assert!(!small.content_skipped);
        assert!(small.identity.sha256.is_some());
        assert!(report.errors.is_empty(), "over the bound is not an error");

        // Exactly at the bound is inside it.
        let exact = IndexLimits { max_indexed_file_bytes: 200, ..IndexLimits::DEFAULT };
        let report = walk(&tree.root, &bare(true), &exact).expect("walk");
        assert!(report.catalog.get("big.txt").expect("big.txt").identity.sha256.is_some());
    }

    #[test]
    fn the_pass_budget_stops_hashing_instead_of_stopping_the_walk() {
        let tree = TempTree::new("budget");
        for name in ["a", "b", "c", "d"] {
            tree.file(&format!("{name}.txt"), &"x".repeat(100));
        }

        let limits = IndexLimits { max_pass_bytes: 250, ..IndexLimits::DEFAULT };
        let report = walk(&tree.root, &bare(true), &limits).expect("walk");

        assert_eq!(report.catalog.len(), 4, "every file is still cataloged");
        assert_eq!(digests(&report.catalog), 2, "the budget bought two digests");
        assert!(report.catalog.get("a.txt").expect("a").identity.sha256.is_some());
        assert!(report.catalog.get("d.txt").expect("d").identity.sha256.is_none());
        assert!(report.catalog.get("d.txt").expect("d").content_skipped);
        assert!(report.errors.is_empty(), "a spent budget is not a failure");
    }

    #[test]
    fn refresh_reports_adds_changes_and_removals_and_reuses_digests() {
        let tree = TempTree::new("refresh");
        for name in ["a", "c", "d", "e"] {
            tree.file(&format!("{name}.txt"), &"x".repeat(400));
        }
        tree.file("b.txt", &"x".repeat(100));

        let options = bare(true);
        let tight = IndexLimits { max_pass_bytes: 1700, ..IndexLimits::DEFAULT };
        let first = walk(&tree.root, &options, &tight).expect("walk");
        assert_eq!(digests(&first.catalog), 5, "the first pass paid for all five");

        // One added, one changed (a different length, so the cheap identity
        // cannot miss it), one removed.
        tree.file("f.txt", &"x".repeat(100));
        tree.file("b.txt", &"y".repeat(60));
        fs::remove_file(tree.path("c.txt")).expect("remove");

        // A budget of exactly what the changed and the new file cost to read:
        // 60 + 100. A cold walk under it runs out and leaves three files
        // without digests; the refresh reads the same 160 bytes and comes back
        // with all five, which is what "the bytes read went down" looks like
        // from outside.
        let starved = IndexLimits { max_pass_bytes: 160, ..IndexLimits::DEFAULT };
        let cold = walk(&tree.root, &options, &starved).expect("walk");
        assert_eq!(digests(&cold.catalog), 2, "a cold walk under this budget hashes two files");

        let (next, delta) =
            refresh(&tree.root, &first.catalog, &options, &starved).expect("refresh");
        assert_eq!(digests(&next), 5, "reuse means the same budget covers everything");
        assert_eq!(delta.added.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["f.txt"]);
        assert_eq!(delta.changed.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["b.txt"]);
        assert_eq!(delta.removed, vec!["c.txt".to_owned()]);
        assert_eq!(delta.unchanged, 3);
        assert_eq!(delta.touched_paths(), ["b.txt", "c.txt", "f.txt"]);
        assert_eq!(
            next.get("a.txt").expect("a").identity.sha256,
            first.catalog.get("a.txt").expect("a").identity.sha256,
            "an untouched file keeps the digest it already had"
        );
        assert_ne!(
            next.get("b.txt").expect("b").identity.sha256,
            first.catalog.get("b.txt").expect("b").identity.sha256
        );

        // A refresh over an unchanged tree is a no-op with nothing re-read.
        let (again, empty) = refresh(&tree.root, &next, &options, &starved).expect("refresh");
        assert!(empty.is_empty(), "{empty:?}");
        assert_eq!(empty.unchanged, 5);
        assert_eq!(again.fingerprint(), next.fingerprint());
    }

    #[test]
    fn reuse_is_exactly_as_trusting_as_the_cheap_identity_admits_to() {
        // Adversarial: the same size and a restored mtime is the one case the
        // documented trade-off gets wrong, and it must get it wrong the way
        // `probably_matches` says it will — by not reading the file at all.
        // That is also the proof that the refresh path skips the read.
        let tree = TempTree::new("reuse");
        let path = tree.file("a.txt", "one");
        let stamp = fs::metadata(&path).expect("meta").modified().expect("mtime");

        let options = bare(true);
        let first = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");
        let before = first.catalog.get("a.txt").expect("a").identity.sha256.clone();
        assert_eq!(before.as_deref(), Some(codevalanche_sha256::sha256_hex(b"one").as_str()));

        fs::write(&path, "two").expect("rewrite");
        File::options().write(true).open(&path).expect("open").set_modified(stamp).expect("stamp");

        let (next, delta) =
            refresh(&tree.root, &first.catalog, &options, &IndexLimits::DEFAULT).expect("refresh");
        assert_eq!(next.get("a.txt").expect("a").identity.sha256, before);
        assert_eq!(delta.unchanged, 1, "the cheap identity saw nothing, so nothing was read");

        // And a plain walk, which reads, sees the truth immediately.
        let cold = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");
        assert_eq!(
            cold.catalog.get("a.txt").expect("a").identity.sha256.as_deref(),
            Some(codevalanche_sha256::sha256_hex(b"two").as_str())
        );
    }

    #[test]
    fn refresh_refuses_a_catalog_that_belongs_to_another_tree() {
        let tree = TempTree::new("pairing");
        tree.file("a.txt", "x");
        let stranger = Catalog::new("/somewhere/else");

        let error = refresh(&tree.root, &stranger, &bare(true), &IndexLimits::DEFAULT)
            .expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::PathInvalid);
        assert!(error.code.is_caller_fixable());
        assert!(error.detail.contains("/somewhere/else"), "{}", error.detail);

        // A trailing slash on the root is the same tree, not another one.
        let first = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT).expect("walk");
        let slashed = tree.root.join("");
        refresh(&slashed, &first.catalog, &bare(true), &IndexLimits::DEFAULT).expect("same root");
    }

    #[test]
    fn a_missing_or_non_directory_root_is_a_typed_refusal() {
        let tree = TempTree::new("root");
        let file = tree.file("a.txt", "x");

        let missing = tree.path("nope");
        let error = walk(&missing, &bare(false), &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::RootMissing);
        assert!(error.path.is_some());

        let error = walk(&file, &bare(false), &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::RootMissing);
        assert!(error.detail.contains("not a directory"), "{}", error.detail);

        assert_eq!(
            load_ignore_files(&missing, &IndexLimits::DEFAULT).expect_err("refused").code,
            IndexErrorCode::RootMissing
        );
        assert_eq!(
            WalkOptions::default_for(&missing).expect_err("refused").code,
            IndexErrorCode::RootMissing
        );
    }

    #[test]
    fn opting_in_picks_up_the_root_rule_files_bom_and_all() {
        let tree = TempTree::new("defaults");
        // A UTF-8 BOM, exactly as a Windows editor writes it. Left in place it
        // would turn the first rule into one that matches nothing.
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"*.tmp\n");
        fs::write(tree.path(".gitignore"), &bytes).expect("write .gitignore");
        fs::write(tree.path(".creatorignore"), "!keep.tmp\n").expect("write .creatorignore");
        tree.file("scratch.tmp", "x");
        tree.file("keep.tmp", "x");
        tree.file("src/main.rs", "x");
        tree.file("node_modules/react/index.js", "x");

        // `for_root(.., true)` and not `default_for`: reading the workspace's own
        // rule files is opt-in now, because the TypeScript search this vertical
        // replaces cannot read them at all and a default that diverges from the
        // incumbent makes every parity measurement meaningless.
        let options = WalkOptions::for_root(&tree.root, true).expect("options");
        assert!(!options.follow_links);
        assert!(!options.include_dirs);
        assert!(options.hash_content);

        // And the other half of the switch: the default leaves them alone.
        let ignored_by_default = WalkOptions::default_for(&tree.root).expect("options");
        let default_report =
            walk(&tree.root, &ignored_by_default, &IndexLimits::DEFAULT).expect("walk");
        assert!(
            paths(&default_report.catalog).contains(&"scratch.tmp"),
            "the default walk applied .gitignore, which the incumbent cannot",
        );

        let report = walk(&tree.root, &options, &IndexLimits::DEFAULT).expect("walk");
        let found = paths(&report.catalog);
        assert!(found.contains(&"src/main.rs"));
        assert!(found.contains(&"keep.tmp"), "the later rule file has the last word");
        assert!(!found.contains(&"scratch.tmp"), "the BOM must not neuter the first rule");
        assert!(!found.iter().any(|path| path.starts_with("node_modules/")));
        // The rule files themselves are ordinary files and stay in the index.
        assert!(found.contains(&".gitignore"));
    }

    #[test]
    fn a_broken_rule_file_refuses_rather_than_filtering_half_way() {
        let tree = TempTree::new("badrules");
        fs::write(tree.path(".gitignore"), "*.log\na**b\n").expect("write");
        let error = load_ignore_files(&tree.root, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::MalformedRule);

        fs::write(tree.path(".gitignore"), "*.log\n").expect("write");
        fs::write(tree.path(".ignore"), b"*.log\n\xFF\xFE").expect("write");
        let error = load_ignore_files(&tree.root, &IndexLimits::DEFAULT).expect_err("refused");
        assert_eq!(error.code, IndexErrorCode::TextKernel, "{error}");
        assert!(error.upstream.is_some(), "the text kernel's own code is preserved");

        fs::remove_file(tree.path(".ignore")).expect("remove");
        fs::write(tree.path(".gitignore"), "#".repeat(5000)).expect("write");
        let error =
            load_ignore_files(&tree.root, &IndexLimits::TINY).expect_err("over the byte bound");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert!(error.path.is_some());

        // A root with no rule files at all is an empty set, not a failure.
        let bare_tree = TempTree::new("norules");
        assert!(load_ignore_files(&bare_tree.root, &IndexLimits::DEFAULT)
            .expect("no rule files")
            .is_empty());
    }

    #[test]
    fn unicode_paths_survive_the_walk_intact() {
        let tree = TempTree::new("unicode");
        tree.file("café/naïve.txt", "x");
        tree.file("日本/テスト.md", "y");
        tree.file("🚀.txt", "z");
        tree.file("Ünïcödé/mod.rs", "w");

        let report = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT).expect("walk");
        let found = paths(&report.catalog);
        assert!(found.contains(&"café/naïve.txt"), "{found:?}");
        assert!(found.contains(&"日本/テスト.md"), "{found:?}");
        assert!(found.contains(&"🚀.txt"), "{found:?}");
        assert!(found.contains(&"Ünïcödé/mod.rs"), "{found:?}");
        assert_eq!(digests(&report.catalog), 4);

        // And the ignore path agrees about the same names.
        let filtered = WalkOptions { ignore: rules("café/\n"), ..bare(false) };
        let report = walk(&tree.root, &filtered, &IndexLimits::DEFAULT).expect("walk");
        assert!(!paths(&report.catalog).iter().any(|path| path.starts_with("café/")));
        assert_eq!(report.ignored, 1);
    }

    #[test]
    fn a_flood_of_per_path_refusals_is_capped_and_counted() {
        // Adversarial: 300 branches the depth cap refuses. The report must stay
        // bounded — a walk whose error list grows with the damage is a second
        // way to run the machine out of memory.
        let tree = TempTree::new("flood");
        for index in 0..300 {
            tree.dir(&format!("branch{index:03}"));
        }

        let limits = IndexLimits { max_depth: 1, ..IndexLimits::DEFAULT };
        let options = WalkOptions { include_dirs: true, ..bare(false) };
        let report = walk(&tree.root, &options, &limits).expect("walk");

        assert_eq!(report.catalog.len(), 300, "every branch was still cataloged");
        assert_eq!(report.errors.len(), MAX_REPORTED_ERRORS + 1);
        let last = report.errors.last().expect("the tail line");
        assert!(last.contains("44 further errors were suppressed"), "{last}");
        assert!(report.errors[0].starts_with("branch000: "), "{:?}", report.errors[0]);
    }

    #[test]
    fn the_report_serializes_in_camel_case() {
        let tree = TempTree::new("serde");
        tree.file("a.txt", "x");
        let report = walk(&tree.root, &bare(false), &IndexLimits::DEFAULT).expect("walk");

        let json = serde_json::to_string(&report).expect("serialize");
        assert!(json.contains("\"skippedLinks\":0"), "{json}");
        assert!(json.contains("\"visited\":1"), "{json}");
        let back: WalkReport = serde_json::from_str(&json).expect("round trip");
        assert_eq!(back, report);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_recorded_but_not_descended_unless_asked() {
        use std::os::unix::fs::symlink;

        let tree = TempTree::new("links");
        tree.file("real/inner.txt", "content");
        symlink(tree.path("real"), tree.path("link")).expect("symlink");

        let report = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT).expect("walk");
        assert_eq!(paths(&report.catalog), ["link", "real/inner.txt"]);
        let link = report.catalog.get("link").expect("link");
        assert!(link.is_link, "an unfollowed link is described honestly");
        assert!(!link.is_dir, "the walk will not open it, so it is a leaf");
        assert_eq!(link.identity.sha256, None, "reading the target would be following it");
        assert_eq!(report.skipped_links, 1);
        assert_eq!(
            report.skipped_links,
            report.catalog.entries.values().filter(|entry| entry.is_link).count()
        );

        let following = WalkOptions { follow_links: true, ..bare(true) };
        let report = walk(&tree.root, &following, &IndexLimits::DEFAULT).expect("walk");
        assert_eq!(paths(&report.catalog), ["link/inner.txt", "real/inner.txt"]);
        assert_eq!(report.skipped_links, 0, "a followed link is not a skipped one");
        assert!(report.errors.is_empty(), "{:?}", report.errors);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_loop_terminates_and_says_so() {
        use std::os::unix::fs::symlink;

        let tree = TempTree::new("loop");
        tree.file("inner/file.txt", "x");
        // The classic: a directory containing a link to itself.
        symlink(tree.path("inner"), tree.path("inner/self")).expect("symlink");
        symlink(&tree.root, tree.path("inner/up")).expect("symlink");

        let following = WalkOptions { follow_links: true, ..bare(false) };
        let report = walk(&tree.root, &following, &IndexLimits::DEFAULT).expect("walk");

        assert!(report.catalog.get("inner/file.txt").is_some());
        assert_eq!(report.skipped_links, 2, "both loops were cut, not followed");
        assert_eq!(
            report.errors.iter().filter(|error| error.contains("link loop")).count(),
            2,
            "a cut loop is reported, never silent: {:?}",
            report.errors
        );
        assert!(!report.catalog.truncated, "termination came from the guard, not from the cap");
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_directory_is_recorded_and_the_walk_continues() {
        use std::os::unix::fs::PermissionsExt;

        let tree = TempTree::new("perm");
        tree.file("aaa.txt", "x");
        let locked = tree.dir("locked");
        fs::write(locked.join("hidden.txt"), "x").expect("write");
        tree.file("zzz.txt", "x");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod");
        if fs::read_dir(&locked).is_ok() {
            // Root ignores the mode bits, so there is nothing to prove on this
            // host. Skipped rather than faked.
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).expect("restore");
            return;
        }

        let report = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT);
        // Restore before any assertion can unwind past the cleanup.
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).expect("restore");
        let report = report.expect("an unreadable directory is not a failed walk");

        assert_eq!(paths(&report.catalog), ["aaa.txt", "zzz.txt"]);
        assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
        assert!(report.errors[0].starts_with("locked: "), "{}", report.errors[0]);
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_file_is_recorded_and_the_walk_continues() {
        // The Windows shape of "unreadable": an exclusive share mode, which is
        // what an editor or a scanner holding a file looks like. Unix gets the
        // same guarantee through a directory with no permissions; neither
        // platform can express the other's case, so each tests its own.
        use std::os::windows::fs::OpenOptionsExt;

        let tree = TempTree::new("locked");
        tree.file("aaa.txt", "x");
        let target = tree.file("locked.bin", "secret");
        tree.file("zzz.txt", "x");

        let handle = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&target)
            .expect("exclusive handle");

        let report = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT)
            .expect("a locked file is not a failed walk");
        drop(handle);

        assert!(report.catalog.get("aaa.txt").expect("aaa").identity.sha256.is_some());
        assert!(report.catalog.get("zzz.txt").is_some(), "the walk got past the lock");
        assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
        assert!(report.errors[0].starts_with("locked.bin: "), "{}", report.errors[0]);
        // Whether the stat succeeded is up to the platform; the digest is not.
        if let Some(entry) = report.catalog.get("locked.bin") {
            assert_eq!(entry.identity.sha256, None);
            assert!(entry.content_skipped);
        }
    }
}

#[cfg(test)]
#[path = "walk_budget_tests.rs"]
mod budget_tests;
