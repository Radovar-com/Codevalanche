//! Resolving a [`MutationBatch`] into a [`MutationPlan`]: every intent worked
//! out against the bytes currently on disk, every path put to the policy, and
//! nothing written.
//!
//! ## Why planning is a separate stage
//!
//! An edit that resolves and applies in one motion cannot be shown to anybody.
//! Splitting the two gives the product an artifact it can render, hash, store,
//! and hand to [`crate::apply`] later — and it gives the kernel one place where
//! *every* refusal is discovered, before a single byte is at risk.
//!
//! ## The three rules this module enforces
//!
//! 1. **Policy first, always.** Every path of every intent is decided before
//!    any file is opened. A move needs write on *both* endpoints, because a
//!    rename is otherwise a way to walk a file out from under a protective
//!    rule. The optimistic-concurrency baseline needs *read* on every path it
//!    names, because "is this digest still current?" is a content oracle: a
//!    caller could otherwise binary-search a file the policy forbids it to see.
//! 2. **All refusals, then nothing.** Refusals are collected across the whole
//!    batch rather than thrown at the first one — an agent that fixes one path
//!    and resubmits, only to hit the next, burns a turn per path. And when
//!    there is at least one refusal the plan is `None`: a partial plan is an
//!    invitation to a partial apply, which is the outcome the whole kernel
//!    exists to make impossible.
//! 3. **Same bytes in, same plan out.** No clock, no randomness, no map whose
//!    iteration order is unspecified. Two plans of the same batch against the
//!    same tree are byte-identical down to [`plan_sha256`], which is what lets
//!    the cockpit prove the plan it showed the user is the plan that ran.
//!
//! ## Several edits to one file
//!
//! Intents are resolved **in batch order against the accumulating content**, so
//! two edits to one file in one batch both land. The subtlety is what
//! "overlapping" means once the first edit has already changed the file.
//!
//! Each edit resolves its anchor against the file *as the previous edits left
//! it* — not against the original — because that is the text the next edit's
//! author would see and the only text the spans can address. Every edit records
//! the region it wrote as a *claim*, and after each splice the surviving claims
//! are shifted by the edit's length delta so they keep addressing the same
//! material. A later edit whose span touches a claim is
//! [`WorkspaceErrorCode::OverlappingEdits`], and the refusal names both spans.
//!
//! Two consequences worth stating plainly, because they surprise people:
//!
//! * An anchor that only matches text an *earlier edit in the same batch* wrote
//!   is refused. That is deliberate. An agent editing its own fresh output has
//!   almost always double-applied a change it already made.
//! * A whole-file intent — `writeFile`, `applyDiff` — claims only the region it
//!   actually changed, computed as the minimal span between the common prefix
//!   and common suffix of the before and after text. So two diffs touching
//!   different parts of one file both land, while a diff that rewrites a region
//!   an anchor edit already rewrote is refused like any other collision.
//!
//! ## What this module deliberately does not do
//!
//! It does not write, create, rename, or unlink anything, `dry_run` or not.
//! It does not walk the tree — that is [`codevalanche_index_core`]. And it does not
//! resolve symlinks: a link whose target escapes the workspace is a hazard at
//! *write* time, and the durable-write kernel that opens the file is the only
//! layer that can close it without a check-then-use race.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use codevalanche_sha256::sha256_hex;
use codevalanche_text_core::diff::{apply_unified_diff, diff_lines, parse_unified_diff, ApplyOptions};
use codevalanche_text_core::encoding::{decode, encode_like, DecodeOptions, DecodedText};
use codevalanche_text_core::lines::split_lines;
use codevalanche_text_core::normalize::{leading_whitespace, reindent_block};
use codevalanche_text_core::search::literal::find_all;
use codevalanche_text_core::span::ByteSpan;
use codevalanche_text_core::{TextError, TextErrorCode, TextLimits};

use crate::error::{WorkspaceError, WorkspaceErrorCode, WorkspaceResult};
use crate::intent::{
    AnchorResolution, AnchorTolerance, EditIntent, MutationBatch, MutationOptions, MutationPlan,
    PlanContent, PlannedEdit,
};
use crate::policy::{Access, PathPolicy};
use crate::relocate;

/// Domain tag mixed into [`plan_sha256`].
///
/// A bare digest of concatenated fields is a digest whose meaning can change
/// without the format changing. The tag pins the framing to a version, so a
/// future canonical form produces different digests instead of colliding
/// ambiguously with this one.
pub const PLAN_DIGEST_DOMAIN: &str = "codevalanche-workspace-plan/v1";

/// Longest workspace-relative path the kernel will plan.
///
/// Not a style rule: Windows still refuses most APIs past `MAX_PATH` without a
/// manifest opt-in, and a path assembled from agent output is exactly where a
/// pathological length arrives. Refusing at plan time turns it into a typed
/// refusal instead of a mid-apply I/O error with half a batch on disk.
pub const MAX_RELATIVE_PATH_BYTES: usize = 4096;

/// Everything [`plan_batch`] needs, and nothing it could mutate.
///
/// The policy and the batch arrive by reference because the caller owns both
/// and this stage has no business changing either. `limits` is by value because
/// [`TextLimits`] is a small `Copy` envelope that every text call needs a copy
/// of anyway.
#[derive(Debug)]
pub struct PlanInput<'a> {
    pub batch: &'a MutationBatch,
    pub policy: &'a PathPolicy,
    pub limits: TextLimits,
}

/// One intent the kernel would not plan, tied back to its position in the
/// batch.
///
/// `index` is the caller's own array index rather than a path, because a batch
/// may target one path several times and "which of them" is the question the
/// caller has to answer. When a refusal belongs to the batch as a whole rather
/// than to an intent — a baseline entry naming a path no intent touches —
/// `index` is one past the last edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRefusal {
    pub index: usize,
    pub error: WorkspaceError,
}

/// The result of planning: a plan, or the reasons there isn't one.
///
/// Never both. `plan` is `Some` only when `refusals` is empty, so a caller
/// cannot accidentally execute a plan that was missing the third of five edits.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOutcome {
    pub plan: Option<MutationPlan>,
    pub refusals: Vec<PlanRefusal>,
}

impl PlanOutcome {
    /// True when there is a plan to execute.
    #[inline]
    pub const fn is_planned(&self) -> bool {
        self.plan.is_some()
    }
}

/// Resolves a batch against the workspace, refusing rather than guessing.
///
/// Returns `Err` only for conditions that make the *request* unanswerable —
/// an empty batch, more edits than the options allow, a relative root. Anything
/// attributable to a single intent comes back as a [`PlanRefusal`] so the
/// caller learns about all of them at once.
///
/// # Errors
///
/// * [`WorkspaceErrorCode::EmptyBatch`] — no edits, or every edit is a no-op
///   against the current bytes. A batch that changes nothing must not produce a
///   receipt claiming it did.
/// * [`WorkspaceErrorCode::LimitExceeded`] — more edits than
///   [`MutationOptions::max_edits`].
/// * [`WorkspaceErrorCode::PathInvalid`] — the batch root is not absolute.
///   Resolving it against the process working directory would make the plan
///   depend on who launched the host.
pub fn plan_batch(input: PlanInput<'_>) -> WorkspaceResult<PlanOutcome> {
    let PlanInput { batch, policy, limits } = input;
    let options = &batch.options;

    if batch.edits.is_empty() {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::EmptyBatch,
            "the batch contains no edits",
        ));
    }
    if batch.edits.len() > options.max_edits {
        return Err(WorkspaceError::limit_exceeded(format!(
            "the batch has {} edits, the limit is {}",
            batch.edits.len(),
            options.max_edits
        )));
    }
    if !batch.root.is_absolute() {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::PathInvalid,
            format!("the workspace root {} is not absolute", batch.root.display()),
        ));
    }

    let mut planner = Planner {
        root: batch.root.clone(),
        policy,
        options,
        limits,
        work: BTreeMap::new(),
        destinations: BTreeSet::new(),
        edits: Vec::with_capacity(batch.edits.len()),
        refusals: Vec::new(),
    };

    let cleared = planner.decide_paths(batch);
    planner.verify_baseline(batch);

    for (index, intent) in batch.edits.iter().enumerate() {
        let Some(paths) = cleared[index].as_ref() else { continue };
        match planner.plan_one(index, intent, paths) {
            Ok(edit) => planner.edits.push(edit),
            Err(error) => planner.refusals.push(PlanRefusal { index, error }),
        }
    }

    if !planner.refusals.is_empty() {
        planner.refusals.sort_by_key(|refusal| refusal.index);
        return Ok(PlanOutcome { plan: None, refusals: planner.refusals });
    }

    planner.finish(batch).map(|plan| PlanOutcome { plan: Some(plan), refusals: Vec::new() })
}

/// A canonical digest over the plan's identity and its outcome.
///
/// Covers the batch id, the root, and the ordered contents map — the three
/// things that determine what will be on disk afterwards. The summary is
/// deliberately outside: it is prose about the change, and re-wording it must
/// not invalidate a plan a user already approved.
///
/// Fields are length-prefixed rather than delimiter-separated. A batch id
/// containing a newline would otherwise be able to forge the framing of a
/// different plan and collide with its digest, which is precisely the property
/// the cockpit is relying on when it says "this is the plan you approved".
///
/// The plan's own `plan_sha256` field is not an input, so the function is
/// idempotent: hashing a plan that already carries its digest reproduces it.
pub fn plan_sha256(plan: &MutationPlan) -> String {
    let mut canonical = String::new();
    push_field(&mut canonical, PLAN_DIGEST_DOMAIN);
    push_field(&mut canonical, &plan.batch_id);
    push_field(&mut canonical, &plan.root.to_string_lossy());
    push_field(&mut canonical, &plan.contents.len().to_string());
    for (path, content) in &plan.contents {
        push_field(&mut canonical, path);
        match content {
            PlanContent::Write { text, sha256 } => {
                push_field(&mut canonical, "write");
                push_field(&mut canonical, sha256);
                push_field(&mut canonical, &text.len().to_string());
            }
            PlanContent::Delete => push_field(&mut canonical, "delete"),
            PlanContent::Dir => push_field(&mut canonical, "dir"),
            PlanContent::Move { to, overwrite } => {
                push_field(&mut canonical, "move");
                push_field(&mut canonical, to);
                push_field(&mut canonical, if *overwrite { "overwrite" } else { "keep" });
            }
        }
    }
    sha256_hex(canonical.as_bytes())
}

/// Reads one workspace file as text, with its newline and BOM conventions
/// recorded so a rewrite can put them back.
///
/// Decoding is strict. A file this refuses is a file the kernel must not
/// rewrite: lossy decoding is irreversible, and a NUL almost always means
/// binary content that a text round trip would destroy.
///
/// # Errors
///
/// * [`WorkspaceErrorCode::PathInvalid`] — `rel` is not a usable
///   workspace-relative path.
/// * [`WorkspaceErrorCode::StaleTarget`] — the file is not there.
/// * [`WorkspaceErrorCode::NotText`] — it could not be read, or not decoded.
/// * [`WorkspaceErrorCode::LimitExceeded`] — it is larger than `limits` allows.
pub fn read_workspace_file(
    root: &Path,
    rel: &str,
    limits: &TextLimits,
) -> WorkspaceResult<DecodedText> {
    let path = normalize_workspace_path(rel)?;
    let bytes = read_bytes(&workspace_join(root, &path), &path, limits.max_document_bytes)?;
    decode_bytes(&bytes, &path, limits)
}

/// Validates a caller-supplied path into the one shape the rest of the kernel
/// accepts: relative, forward-slash separated, no traversal.
///
/// This is the only place the conversion happens, and it happens before the
/// policy sees anything. The policy matches globs against forward slashes, so a
/// backslash-separated path that skipped this would miss every rule and be
/// allowed by a document that plainly forbids it.
///
/// # Errors
///
/// [`WorkspaceErrorCode::PathInvalid`] for an empty path, an absolute path, a
/// drive-qualified or UNC path, any `..` component, a control character
/// (including the NUL that truncates a C string and the tab and newline that
/// would make [`plan_sha256`]'s framing ambiguous), a component with a trailing
/// dot or space (Windows strips them, so `a.` and `a` are the same file wearing
/// two names), a Windows reserved device name, or a path over
/// [`MAX_RELATIVE_PATH_BYTES`].
pub fn normalize_workspace_path(raw: &str) -> WorkspaceResult<String> {
    let refuse = |detail: String| {
        Err(WorkspaceError::new(WorkspaceErrorCode::PathInvalid, detail).with_path(raw))
    };

    if raw.is_empty() {
        return refuse("the path is empty".to_owned());
    }
    if raw.len() > MAX_RELATIVE_PATH_BYTES {
        return refuse(format!(
            "the path is {} bytes, the limit is {MAX_RELATIVE_PATH_BYTES}",
            raw.len()
        ));
    }
    if let Some(bad) = raw.chars().find(|ch| ch.is_control()) {
        return refuse(format!("the path contains the control character U+{:04X}", bad as u32));
    }
    let unified = raw.replace('\\', "/");
    if unified.starts_with('/') {
        return refuse("the path is absolute; workspace paths are relative to the root".to_owned());
    }
    // `C:` and `C:/x` both address a volume, not a workspace-relative file.
    if unified.as_bytes().get(1) == Some(&b':') {
        return refuse(
            "the path names a drive; workspace paths are relative to the root".to_owned(),
        );
    }

    let mut parts: Vec<&str> = Vec::new();
    for part in unified.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                return refuse(
                    "the path contains a `..` component; it must stay inside the workspace"
                        .to_owned(),
                )
            }
            other => {
                if other.ends_with('.') || other.ends_with(' ') {
                    return refuse(format!(
                        "the component {other:?} ends with a dot or space, which Windows silently strips"
                    ));
                }
                if is_reserved_device_name(other) {
                    return refuse(format!("the component {other:?} is a reserved device name"));
                }
                parts.push(other);
            }
        }
    }
    if parts.is_empty() {
        return refuse("the path resolves to the workspace root itself".to_owned());
    }
    Ok(parts.join("/"))
}

/// Windows device names, which open a device rather than a file no matter which
/// directory they appear in and no matter what extension follows.
///
/// This is operating-system mechanism, not product policy: nothing here names a
/// path Codevalanche protects. The check runs on every platform so that a plan made
/// on Linux and a plan made on Windows refuse the same batch — a refusal that
/// depends on the host is a refusal nobody can reproduce.
fn is_reserved_device_name(component: &str) -> bool {
    const RESERVED: [&str; 22] = [
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    let stem = component.split('.').next().unwrap_or(component);
    RESERVED.iter().any(|name| stem.eq_ignore_ascii_case(name))
}

fn push_field(out: &mut String, value: &str) {
    out.push_str(&value.len().to_string());
    out.push(':');
    out.push_str(value);
    out.push('\n');
}

fn workspace_join(root: &Path, rel: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

/// What one path looks like after the batch, while the batch is still being
/// worked out.
#[derive(Debug)]
enum Disposition {
    Text(FileWork),
    Delete,
    Dir,
    Move { to: String, overwrite: bool },
}

/// A text file mid-batch: the conventions to write it back with, the content as
/// the edits so far have left it, and the regions those edits claimed.
#[derive(Debug)]
struct FileWork {
    decoded: DecodedText,
    text: String,
    claims: Vec<ByteSpan>,
}

#[derive(Debug)]
struct PathWork {
    existed: bool,
    before_sha256: Option<String>,
    disposition: Disposition,
}

/// How to open a path into the text working set.
#[derive(Debug, Clone, Copy)]
struct OpenMode<'a> {
    /// Conventions for a file the batch creates. `None` means the file must
    /// already exist on disk.
    create_with: Option<&'a DecodedText>,
    /// The file must *not* already exist. `createFile` sets it, so that a
    /// creation can never silently clobber.
    must_be_new: bool,
}

struct Planner<'a> {
    root: PathBuf,
    policy: &'a PathPolicy,
    options: &'a MutationOptions,
    limits: TextLimits,
    work: BTreeMap<String, PathWork>,
    destinations: BTreeSet<String>,
    edits: Vec<PlannedEdit>,
    refusals: Vec<PlanRefusal>,
}

impl Planner<'_> {
    /// Validates and decides every path of every intent, before a file is
    /// opened. Returns the normalized paths per edit, or `None` for an edit
    /// that was refused.
    fn decide_paths(&mut self, batch: &MutationBatch) -> Vec<Option<Vec<String>>> {
        let mut cleared = Vec::with_capacity(batch.edits.len());
        for (index, intent) in batch.edits.iter().enumerate() {
            let mut paths = Vec::new();
            let mut ok = true;
            // No early exit: both endpoints of a refused move are reported, so
            // the caller does not discover the second one a turn later.
            for raw in intent.all_paths() {
                match normalize_workspace_path(raw) {
                    Ok(path) => match self.policy.require(&path, Access::Write) {
                        Ok(_) => paths.push(path),
                        Err(error) => {
                            self.refusals
                                .push(PlanRefusal { index, error: error.with_edit(index) });
                            ok = false;
                        }
                    },
                    Err(error) => {
                        self.refusals.push(PlanRefusal { index, error: error.with_edit(index) });
                        ok = false;
                    }
                }
            }
            cleared.push(if ok { Some(paths) } else { None });
        }
        cleared
    }

    /// Checks the optimistic-concurrency baseline: a path whose bytes no longer
    /// hash to what the caller last saw is [`WorkspaceErrorCode::StaleTarget`],
    /// refused before anything is written.
    fn verify_baseline(&mut self, batch: &MutationBatch) {
        for (raw, expected) in &batch.baseline {
            let index = attributed_index(batch, raw);
            let path = match normalize_workspace_path(raw) {
                Ok(path) => path,
                Err(error) => {
                    self.refusals.push(PlanRefusal { index, error });
                    continue;
                }
            };
            // Read, not write: verifying a digest is a read of the content, and
            // a caller that may not see a file may not probe it either.
            if let Err(error) = self.policy.require(&path, Access::Read) {
                self.refusals.push(PlanRefusal { index, error });
                continue;
            }
            let full = workspace_join(&self.root, &path);
            let actual = match read_bytes(&full, &path, self.options.max_file_bytes) {
                Ok(bytes) => sha256_hex(&bytes),
                Err(error) => {
                    self.refusals.push(PlanRefusal { index, error });
                    continue;
                }
            };
            if !actual.eq_ignore_ascii_case(expected.trim()) {
                self.refusals.push(PlanRefusal {
                    index,
                    error: WorkspaceError::new(
                        WorkspaceErrorCode::StaleTarget,
                        format!(
                            "the baseline says {expected}, the file now hashes to {actual}; \
                             re-read it before editing"
                        ),
                    )
                    .with_path(path),
                });
            }
        }
    }

    fn plan_one(
        &mut self,
        index: usize,
        intent: &EditIntent,
        paths: &[String],
    ) -> WorkspaceResult<PlannedEdit> {
        let path = paths[0].clone();
        let resolved = match intent {
            EditIntent::ReplaceAnchor { anchor, replacement, expect_occurrences, .. } => {
                self.plan_replace_anchor(index, &path, anchor, replacement, *expect_occurrences)
            }
            EditIntent::WriteFile { content, .. } => self.plan_write(index, &path, content, false),
            EditIntent::CreateFile { content, .. } => self.plan_write(index, &path, content, true),
            EditIntent::ApplyDiff { diff, .. } => self.plan_diff(index, &path, diff),
            EditIntent::DeleteFile { .. } => self.plan_delete(index, &path),
            EditIntent::CreateDir { .. } => self.plan_dir(index, &path),
            EditIntent::MovePath { overwrite, .. } => {
                self.plan_move(index, &path, &paths[1].clone(), *overwrite)
            }
        };
        // The label comes from the intent vocabulary rather than from each
        // planner arm, so a new variant cannot ship with a receipt label that
        // disagrees with the one the cockpit sent.
        resolved
            .map(|mut edit| {
                edit.label = intent.label().to_owned();
                edit
            })
            .map_err(|error| attribute(error, &path, index))
    }

    fn plan_replace_anchor(
        &mut self,
        index: usize,
        path: &str,
        anchor: &str,
        replacement: &str,
        expect: Option<usize>,
    ) -> WorkspaceResult<PlannedEdit> {
        self.open_text(path, index, OpenMode { create_with: None, must_be_new: false })?;
        let options = self.options;
        let limits = self.limits;
        let before = self.before_of(path);
        let work = self.text_mut(path);

        let (span, rewritten, resolution) = match expect {
            None | Some(1) => {
                let found =
                    relocate::resolve_unique(&work.text, anchor, path, expect, options, &limits)?;
                // Rungs 2 and 3 return a whole-line span carrying the target's
                // own indentation. Splicing the caller's block verbatim into it
                // lands the block at the anchor's old nesting level, which is a
                // real way to produce broken source — so the resolution the
                // relocator recorded is also the instruction to reindent.
                let rewritten = match found.resolution {
                    AnchorResolution::Exact | AnchorResolution::NotApplicable => {
                        replacement.to_owned()
                    }
                    AnchorResolution::Indentation | AnchorResolution::Relocated { .. } => {
                        let first = work.text[found.span.start..].split('\n').next().unwrap_or("");
                        reindent_block(replacement, leading_whitespace(first))
                    }
                };
                (found.span, rewritten, found.resolution)
            }
            Some(0) => {
                return Err(WorkspaceError::anchor_not_found(
                    path,
                    "expectOccurrences is 0; an edit that replaces nothing is not an edit",
                ))
            }
            Some(count) => {
                let (hull, rewritten) =
                    replace_every(&work.text, anchor, replacement, count, path, options, &limits)?;
                (hull, rewritten, AnchorResolution::Exact)
            }
        };

        let previous = span.slice(&work.text).unwrap_or_default().to_owned();
        splice(work, span, &rewritten, path, index)?;
        let lines = region_line_delta(&previous, &rewritten, &limits)?;
        Ok(planned(index, path, Some(span), resolution, before, lines))
    }

    fn plan_write(
        &mut self,
        index: usize,
        path: &str,
        content: &str,
        must_be_new: bool,
    ) -> WorkspaceResult<PlannedEdit> {
        // The incoming content is decoded rather than trusted: it normalizes
        // whatever terminators the caller sent to LF, and it supplies the
        // conventions for a file that does not exist yet.
        let incoming = decode_bytes(content.as_bytes(), path, &self.limits)?;
        self.open_text(path, index, OpenMode { create_with: Some(&incoming), must_be_new })?;
        let limits = self.limits;
        let before = self.before_of(path);
        let work = self.text_mut(path);

        let Some((span, rewritten)) = changed_region(&work.text, &incoming.text) else {
            return Ok(planned(index, path, None, AnchorResolution::NotApplicable, before, (0, 0)));
        };
        let previous = span.slice(&work.text).unwrap_or_default().to_owned();
        splice(work, span, &rewritten, path, index)?;
        let lines = region_line_delta(&previous, &rewritten, &limits)?;
        Ok(planned(index, path, Some(span), AnchorResolution::NotApplicable, before, lines))
    }

    fn plan_diff(&mut self, index: usize, path: &str, diff: &str) -> WorkspaceResult<PlannedEdit> {
        self.open_text(path, index, OpenMode { create_with: None, must_be_new: false })?;
        let limits = self.limits;
        let apply_options = apply_options_for(self.options.anchor_tolerance);
        let before = self.before_of(path);
        let work = self.text_mut(path);

        let parsed = parse_unified_diff(diff, &limits)
            .map_err(|error| WorkspaceError::from_text(&error, Some(path)))?;
        let outcome = apply_unified_diff(&work.text, &parsed, &apply_options, &limits)
            .map_err(|error| map_text_error(&error, path))?;
        if !outcome.is_clean() {
            // The text kernel's own code travels with the refusal: "the file
            // moved" and "the patch was malformed" need opposite responses, and
            // collapsing them into one workspace code would hide which is which.
            return Err(rejected_hunks(path, &outcome.applications));
        }

        let Some((span, rewritten)) = changed_region(&work.text, &outcome.text) else {
            return Ok(planned(index, path, None, AnchorResolution::NotApplicable, before, (0, 0)));
        };
        let previous = span.slice(&work.text).unwrap_or_default().to_owned();
        splice(work, span, &rewritten, path, index)?;
        let lines = region_line_delta(&previous, &rewritten, &limits)?;
        Ok(planned(index, path, Some(span), AnchorResolution::NotApplicable, before, lines))
    }

    fn plan_delete(&mut self, index: usize, path: &str) -> WorkspaceResult<PlannedEdit> {
        self.claim_exclusive(path, index)?;
        let full = workspace_join(&self.root, path);
        if !full.is_file() {
            return Err(missing(path, "the file is not there to delete"));
        }
        // Hashed as raw bytes, never decoded: deleting a binary file is a
        // legitimate edit and must not be blocked by a text decoder.
        let bytes = read_bytes(&full, path, self.options.max_file_bytes)?;
        let digest = sha256_hex(&bytes);
        let removed = raw_line_count(&bytes);
        self.work.insert(
            path.to_owned(),
            PathWork {
                existed: true,
                before_sha256: Some(digest.clone()),
                disposition: Disposition::Delete,
            },
        );
        Ok(planned(index, path, None, AnchorResolution::NotApplicable, Some(digest), (0, removed)))
    }

    fn plan_dir(&mut self, index: usize, path: &str) -> WorkspaceResult<PlannedEdit> {
        self.claim_exclusive(path, index)?;
        let full = workspace_join(&self.root, path);
        if full.is_file() {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::StaleTarget,
                "a file already occupies this path, so a directory cannot be created there",
            )
            .with_path(path));
        }
        let existed = full.is_dir();
        self.work.insert(
            path.to_owned(),
            PathWork { existed, before_sha256: None, disposition: Disposition::Dir },
        );
        Ok(planned(index, path, None, AnchorResolution::NotApplicable, None, (0, 0)))
    }

    fn plan_move(
        &mut self,
        index: usize,
        from: &str,
        to: &str,
        overwrite: bool,
    ) -> WorkspaceResult<PlannedEdit> {
        self.claim_exclusive(from, index)?;
        if self.work.contains_key(to) || !self.destinations.insert(to.to_owned()) {
            return Err(conflict(
                to,
                index,
                "another intent in this batch already changes the destination",
            ));
        }
        let source = workspace_join(&self.root, from);
        if !source.exists() {
            return Err(missing(from, "the source is not there to move"));
        }
        let destination = workspace_join(&self.root, to);
        if destination.exists() && !overwrite {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::StaleTarget,
                format!("{to} already exists and the move did not ask to overwrite"),
            )
            .with_path(to));
        }
        let digest = if source.is_file() {
            Some(sha256_hex(&read_bytes(&source, from, self.options.max_file_bytes)?))
        } else {
            None
        };
        self.work.insert(
            from.to_owned(),
            PathWork {
                existed: true,
                before_sha256: digest.clone(),
                disposition: Disposition::Move { to: to.to_owned(), overwrite },
            },
        );
        // `after_sha256` is filled in by `finish`, where a move reports the
        // source digest again: the bytes survive at the destination named in
        // `contents`, and `None` would make a move indistinguishable from a
        // deletion in the receipt.
        Ok(planned(index, from, None, AnchorResolution::NotApplicable, digest, (0, 0)))
    }

    /// Opens `path` into the text working set, reading and decoding it the
    /// first time the batch touches it.
    fn open_text(&mut self, path: &str, index: usize, mode: OpenMode<'_>) -> WorkspaceResult<()> {
        if self.destinations.contains(path) {
            return Err(conflict(path, index, "another intent in this batch moves a file here"));
        }
        if let Some(existing) = self.work.get(path) {
            return match &existing.disposition {
                Disposition::Text(_) if mode.must_be_new => Err(WorkspaceError::new(
                    WorkspaceErrorCode::StaleTarget,
                    "this batch already creates or edits this path",
                )
                .with_path(path)),
                Disposition::Text(_) => Ok(()),
                _ => Err(conflict(
                    path,
                    index,
                    "another intent in this batch deletes, moves, or replaces this path",
                )),
            };
        }

        let full = workspace_join(&self.root, path);
        let metadata = fs::metadata(&full);
        if matches!(&metadata, Ok(found) if found.is_dir()) {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::StaleTarget,
                "a directory occupies this path, so it cannot be edited as a file",
            )
            .with_path(path));
        }
        let exists = matches!(&metadata, Ok(found) if found.is_file());

        let work = match (exists, mode.create_with) {
            (true, _) if mode.must_be_new => {
                return Err(WorkspaceError::new(
                    WorkspaceErrorCode::StaleTarget,
                    "the file already exists; createFile must not clobber it",
                )
                .with_path(path))
            }
            (true, _) => {
                let bytes = read_bytes(&full, path, self.options.max_file_bytes)?;
                let decoded = decode_bytes(&bytes, path, &self.limits)?;
                PathWork {
                    existed: true,
                    before_sha256: Some(sha256_hex(&bytes)),
                    disposition: Disposition::Text(FileWork {
                        text: decoded.text.clone(),
                        decoded,
                        claims: Vec::new(),
                    }),
                }
            }
            (false, None) => return Err(missing(path, "the file does not exist")),
            (false, Some(seed)) => PathWork {
                existed: false,
                before_sha256: None,
                // Only the conventions are borrowed from the incoming content;
                // the working text starts empty so the creation goes through
                // the same splice-and-claim path as every other edit.
                disposition: Disposition::Text(FileWork {
                    decoded: DecodedText {
                        text: String::new(),
                        newline: seed.newline,
                        bom: seed.bom,
                        trailing_newline: seed.trailing_newline,
                        lossy: false,
                    },
                    text: String::new(),
                    claims: Vec::new(),
                }),
            },
        };
        self.work.insert(path.to_owned(), work);
        Ok(())
    }

    /// The text state for a path [`Planner::open_text`] just accepted.
    ///
    /// Panics only on a kernel bug: every caller runs `open_text` first, and
    /// `open_text` either inserts a `Text` disposition or returns `Err`.
    fn text_mut(&mut self, path: &str) -> &mut FileWork {
        match self.work.get_mut(path).map(|work| &mut work.disposition) {
            Some(Disposition::Text(file)) => file,
            _ => unreachable!("open_text guarantees a text disposition for {path}"),
        }
    }

    fn before_of(&self, path: &str) -> Option<String> {
        self.work.get(path).and_then(|work| work.before_sha256.clone())
    }

    /// Reserves a path for an intent that replaces it wholesale — a delete, a
    /// move, a directory. Anything else in the batch touching it is a
    /// contradiction, not an ordering question.
    fn claim_exclusive(&mut self, path: &str, index: usize) -> WorkspaceResult<()> {
        if self.work.contains_key(path) || self.destinations.contains(path) {
            return Err(conflict(path, index, "another intent in this batch already changes it"));
        }
        Ok(())
    }

    fn finish(mut self, batch: &MutationBatch) -> WorkspaceResult<MutationPlan> {
        let mut contents = BTreeMap::new();
        let mut changes_anything = false;
        for (path, work) in &self.work {
            let content = match &work.disposition {
                Disposition::Text(file) => {
                    let bytes = encode_like(&file.text, &file.decoded);
                    let sha256 = sha256_hex(&bytes);
                    if work.before_sha256.as_deref() != Some(sha256.as_str()) {
                        changes_anything = true;
                    }
                    PlanContent::Write { text: file.text.clone(), sha256 }
                }
                Disposition::Delete => {
                    changes_anything = true;
                    PlanContent::Delete
                }
                Disposition::Dir => {
                    changes_anything |= !work.existed;
                    PlanContent::Dir
                }
                Disposition::Move { to, overwrite } => {
                    changes_anything = true;
                    PlanContent::Move { to: to.clone(), overwrite: *overwrite }
                }
            };
            contents.insert(path.clone(), content);
        }

        if !changes_anything {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::EmptyBatch,
                "every edit in the batch is a no-op against the current bytes",
            ));
        }

        // `after_sha256` is the digest after the *whole* batch, so it cannot be
        // known until every edit touching the path has run.
        for edit in &mut self.edits {
            edit.after_sha256 = match contents.get(&edit.path) {
                Some(PlanContent::Write { sha256, .. }) => Some(sha256.clone()),
                Some(PlanContent::Move { .. }) => edit.before_sha256.clone(),
                _ => None,
            };
        }

        let mut plan = MutationPlan {
            batch_id: batch.batch_id.clone(),
            root: batch.root.clone(),
            summary: batch.summary.clone(),
            edits: self.edits,
            contents,
            plan_sha256: String::new(),
        };
        plan.plan_sha256 = plan_sha256(&plan);
        Ok(plan)
    }
}

/// Builds a planned edit with the fields only the planner can know, leaving
/// `label` and `after_sha256` to be filled in by the two places that do know
/// them: the intent vocabulary, and the end of the batch.
fn planned(
    index: usize,
    path: &str,
    span: Option<ByteSpan>,
    resolution: AnchorResolution,
    before_sha256: Option<String>,
    lines: (usize, usize),
) -> PlannedEdit {
    PlannedEdit {
        index,
        path: path.to_owned(),
        label: String::new(),
        span,
        resolution,
        before_sha256,
        after_sha256: None,
        lines_added: lines.0,
        lines_removed: lines.1,
    }
}

/// Splices `replacement` over `span`, refusing a collision with a region an
/// earlier edit in this batch already wrote.
///
/// The claim bookkeeping is the load-bearing part: after the splice every
/// surviving claim that sat *after* the edit is shifted by the length delta, so
/// it still addresses the same material in the new text. Without that, the
/// second edit to a file would be checked against stale coordinates and a real
/// collision would read as clean.
fn splice(
    work: &mut FileWork,
    span: ByteSpan,
    replacement: &str,
    path: &str,
    index: usize,
) -> WorkspaceResult<()> {
    if span.start > span.end
        || span.end > work.text.len()
        || !work.text.is_char_boundary(span.start)
        || !work.text.is_char_boundary(span.end)
    {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::TextKernel,
            format!(
                "the resolved region {}..{} is not addressable in a {}-byte document",
                span.start,
                span.end,
                work.text.len()
            ),
        )
        .with_path(path)
        .with_edit(index));
    }
    if let Some(claim) = work.claims.iter().find(|claim| claim.overlaps(&span)) {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::OverlappingEdits,
            format!(
                "edit {index} rewrites bytes {}..{}, which overlap {}..{} that an earlier edit in \
                 this batch already rewrote",
                span.start, span.end, claim.start, claim.end
            ),
        )
        .with_path(path)
        .with_edit(index));
    }

    let mut next = String::with_capacity(work.text.len() - span.len() + replacement.len());
    next.push_str(&work.text[..span.start]);
    next.push_str(replacement);
    next.push_str(&work.text[span.end..]);
    work.text = next;

    let delta = replacement.len() as isize - span.len() as isize;
    for claim in &mut work.claims {
        if claim.start >= span.end {
            *claim = claim.shifted(delta);
        }
    }
    work.claims.push(ByteSpan::new(span.start, span.start + replacement.len()));
    work.claims.sort_by_key(|claim| (claim.start, claim.end));
    Ok(())
}

/// The minimal region between the common prefix and the common suffix, and the
/// text that belongs there.
///
/// This is how a whole-content edit becomes a span: `writeFile` and `applyDiff`
/// produce a new document, and claiming the entire file for them would refuse
/// every second edit to that file. Both ends are backed off to a character
/// boundary, so a multi-byte character that differs in its last byte is
/// replaced whole rather than sliced.
///
/// Returns `None` when nothing changed, which is what makes a no-op write a
/// no-op instead of a claim over the whole file.
fn changed_region(before: &str, after: &str) -> Option<(ByteSpan, String)> {
    if before == after {
        return None;
    }
    let (old, new) = (before.as_bytes(), after.as_bytes());
    let mut prefix = 0;
    while prefix < old.len() && prefix < new.len() && old[prefix] == new[prefix] {
        prefix += 1;
    }
    while prefix > 0 && !(before.is_char_boundary(prefix) && after.is_char_boundary(prefix)) {
        prefix -= 1;
    }

    let ceiling = (old.len() - prefix).min(new.len() - prefix);
    let mut suffix = 0;
    while suffix < ceiling && old[old.len() - 1 - suffix] == new[new.len() - 1 - suffix] {
        suffix += 1;
    }
    while suffix > 0
        && !(before.is_char_boundary(before.len() - suffix)
            && after.is_char_boundary(after.len() - suffix))
    {
        suffix -= 1;
    }

    let span = ByteSpan::new(prefix, before.len() - suffix);
    Some((span, after[prefix..after.len() - suffix].to_owned()))
}

/// Rewrites every byte-exact occurrence of an anchor the caller says appears
/// `expected` times, where `expected` is at least two.
///
/// This is the composition [`relocate::resolve_unique`] deliberately refuses to
/// make: knowing there are three copies does not say which one an edit meant,
/// so "replace one of three" stays a refusal and "replace all three" has to be
/// asked for. The anchor itself is still validated by
/// [`relocate::locate_anchor`] rather than re-checked here — a second copy of
/// the too-short and not-literal rules would drift from the first.
///
/// A count that does not match is a refusal, never an adjustment: a caller that
/// miscounted has misunderstood the file. The returned span is the hull
/// enclosing every occurrence, so the claim it registers conservatively covers
/// the untouched material between them too.
fn replace_every(
    text: &str,
    anchor: &str,
    replacement: &str,
    expected: usize,
    path: &str,
    options: &MutationOptions,
    limits: &TextLimits,
) -> WorkspaceResult<(ByteSpan, String)> {
    let report = relocate::locate_anchor(text, anchor, options, limits)
        .map_err(|error| error.with_path(path))?;
    if report.exact_count != expected {
        let detail = format!(
            "the caller expected {expected} exact occurrences of the anchor; the file has {}",
            report.exact_count
        );
        let code = if report.exact_count == 0 {
            WorkspaceErrorCode::AnchorNotFound
        } else {
            WorkspaceErrorCode::AnchorAmbiguous
        };
        return Err(WorkspaceError::new(code, detail)
            .with_path(path)
            .with_occurrences(relocate::describe_occurrences(text, anchor, limits)));
    }

    let scan = find_all(text, anchor, limits).map_err(|error| map_text_error(&error, path))?;
    let Some(first) = scan.matches.first() else {
        return Err(WorkspaceError::anchor_not_found(path, "the anchor does not occur"));
    };
    let start = first.span.start;
    let mut cursor = start;
    let mut rewritten = String::new();
    for hit in &scan.matches {
        rewritten.push_str(&text[cursor..hit.span.start]);
        rewritten.push_str(replacement);
        cursor = hit.span.end;
    }
    Ok((ByteSpan::new(start, cursor), rewritten))
}

/// Line delta for one edit, measured over the region it rewrote rather than the
/// whole file.
///
/// Diffing the whole document per edit would make a five-edit batch on a large
/// file five whole-file diffs, and the answer would be the same: lines outside
/// the spliced region are equal by construction.
fn region_line_delta(
    before: &str,
    after: &str,
    limits: &TextLimits,
) -> WorkspaceResult<(usize, usize)> {
    let old = split_lines(before);
    let new = split_lines(after);
    let (_, stats) = diff_lines(&old, &new, limits)?;
    Ok((stats.inserted_lines, stats.deleted_lines))
}

/// Maps the batch's anchor tolerance onto the patch applier's tolerance.
///
/// One dial, not two. A caller that asked for byte-exact anchors and then got a
/// diff applied with two lines of fuzz and a 200-line search window would have
/// been told one thing and given another.
const fn apply_options_for(tolerance: AnchorTolerance) -> ApplyOptions {
    match tolerance {
        AnchorTolerance::Exact => ApplyOptions::STRICT,
        AnchorTolerance::Indentation => ApplyOptions {
            max_fuzz_lines: 0,
            max_offset_lines: 200,
            ignore_trailing_whitespace: true,
            reverse: false,
        },
        AnchorTolerance::Similarity => ApplyOptions::DEFAULT,
    }
}

fn rejected_hunks(
    path: &str,
    applications: &[codevalanche_text_core::diff::HunkApplication],
) -> WorkspaceError {
    use codevalanche_text_core::diff::HunkApplication;
    let mut reason = TextErrorCode::ContextMismatch;
    let mut detail = String::new();
    let mut rejected = 0usize;
    for application in applications {
        if let HunkApplication::Rejected { hunk_index, reason: code, detail: text } = application {
            rejected += 1;
            if rejected == 1 {
                reason = *code;
                detail = format!("hunk {hunk_index} did not apply: {text}");
            }
        }
    }
    let mut error = WorkspaceError::new(
        WorkspaceErrorCode::TextKernel,
        format!("{rejected} of {} hunks did not apply. {detail}", applications.len()),
    )
    .with_path(path);
    error.upstream = Some(reason.as_str().to_owned());
    error
}

fn attribute(mut error: WorkspaceError, path: &str, index: usize) -> WorkspaceError {
    if error.path.as_deref().unwrap_or_default().is_empty() {
        error.path = Some(path.to_owned());
    }
    error.edit_index = Some(index);
    error
}

fn conflict(path: &str, index: usize, detail: &str) -> WorkspaceError {
    WorkspaceError::new(WorkspaceErrorCode::OverlappingEdits, detail.to_owned())
        .with_path(path)
        .with_edit(index)
}

fn missing(path: &str, detail: &str) -> WorkspaceError {
    WorkspaceError::new(WorkspaceErrorCode::StaleTarget, detail.to_owned()).with_path(path)
}

/// The index this refusal belongs to: the first intent touching the path, or
/// one past the end when no intent does.
///
/// A baseline entry for a path nobody edits is still part of the concurrency
/// contract, so it must be able to refuse the batch — but it cannot honestly
/// claim to be edit 0.
fn attributed_index(batch: &MutationBatch, raw: &str) -> usize {
    let wanted = normalize_workspace_path(raw).ok();
    for (index, intent) in batch.edits.iter().enumerate() {
        for candidate in intent.all_paths() {
            if normalize_workspace_path(candidate).ok() == wanted {
                return index;
            }
        }
    }
    batch.edits.len()
}

fn raw_line_count(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let terminators = bytes.iter().filter(|byte| **byte == b'\n').count();
    if bytes.ends_with(b"\n") {
        terminators
    } else {
        terminators + 1
    }
}

fn read_bytes(full: &Path, rel: &str, max_bytes: usize) -> WorkspaceResult<Vec<u8>> {
    // Sized from the metadata first: reading a multi-gigabyte file into memory
    // and *then* refusing it is a denial of service with extra steps.
    match fs::metadata(full) {
        Ok(metadata) if metadata.len() > max_bytes as u64 => {
            return Err(WorkspaceError::limit_exceeded(format!(
                "the file is {} bytes, the batch limit is {max_bytes}",
                metadata.len()
            ))
            .with_path(rel))
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(missing(rel, "the file does not exist"))
        }
        Err(error) => {
            return Err(WorkspaceError::new(
                WorkspaceErrorCode::NotText,
                format!("the file could not be inspected: {error}"),
            )
            .with_path(rel))
        }
    }
    let bytes = fs::read(full).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => missing(rel, "the file does not exist"),
        _ => WorkspaceError::new(
            WorkspaceErrorCode::NotText,
            format!("the file could not be read: {error}"),
        )
        .with_path(rel),
    })?;
    if bytes.len() > max_bytes {
        return Err(WorkspaceError::limit_exceeded(format!(
            "the file is {} bytes, the batch limit is {max_bytes}",
            bytes.len()
        ))
        .with_path(rel));
    }
    Ok(bytes)
}

fn decode_bytes(bytes: &[u8], rel: &str, limits: &TextLimits) -> WorkspaceResult<DecodedText> {
    let decoded = decode(bytes, &DecodeOptions::STRICT, limits)
        .map_err(|error| map_text_error(&error, rel))?;
    if decoded.lossy {
        return Err(WorkspaceError::new(
            WorkspaceErrorCode::NotText,
            "the file decoded lossily and cannot be written back without destroying bytes",
        )
        .with_path(rel));
    }
    Ok(decoded)
}

/// Translates a text-kernel refusal into the workspace code that names the same
/// user-visible situation.
///
/// A size refusal is a limit, not a text problem, and a caller that raises its
/// budget can proceed. An undecodable file is `NotText`, which is a different
/// sentence and a different next step. Everything else keeps the text kernel's
/// own code in `upstream`, because inventing a workspace code for a refusal
/// this layer does not understand would be a guess presented as a diagnosis.
fn map_text_error(error: &TextError, rel: &str) -> WorkspaceError {
    let mut mapped = match error.code {
        TextErrorCode::LimitExceeded => WorkspaceError::limit_exceeded(error.detail.clone()),
        TextErrorCode::InvalidUtf8 => {
            WorkspaceError::new(WorkspaceErrorCode::NotText, error.detail.clone())
        }
        _ => WorkspaceError::new(WorkspaceErrorCode::TextKernel, error.detail.clone()),
    };
    mapped.upstream = Some(error.code.as_str().to_owned());
    mapped.path = Some(rel.to_owned());
    mapped
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use codevalanche_text_core::encoding::{ByteOrderMark, Newline};

    use crate::policy::{PolicyDocument, PolicyEffect, PolicyRule, POLICY_FORMAT};

    use super::*;

    static SEQUENCE: AtomicU64 = AtomicU64::new(0);

    /// A throwaway workspace under the OS temp directory. Never the Codevalanche
    /// repository: a planner test that reads the repo would pass or fail based
    /// on somebody else's uncommitted edit.
    struct TempTree {
        root: PathBuf,
    }

    impl TempTree {
        fn new(tag: &str) -> Self {
            let mut root = std::env::temp_dir();
            root.push(format!(
                "codevalanche-ws-patch-{tag}-{}-{}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&root).expect("create temp workspace");
            Self { root }
        }

        fn put(&self, rel: &str, bytes: &[u8]) {
            let full = workspace_join(&self.root, rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(&full, bytes).expect("write fixture");
        }

        fn raw(&self, rel: &str) -> Vec<u8> {
            fs::read(workspace_join(&self.root, rel)).expect("read fixture")
        }

        fn missing(&self, rel: &str) -> bool {
            !workspace_join(&self.root, rel).exists()
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn batch(tree: &TempTree, edits: Vec<EditIntent>) -> MutationBatch {
        MutationBatch {
            batch_id: "batch-1".to_owned(),
            root: tree.root.clone(),
            summary: "fixture batch".to_owned(),
            edits,
            baseline: BTreeMap::new(),
            options: MutationOptions::DEFAULT,
        }
    }

    fn anchor(path: &str, from: &str, to: &str) -> EditIntent {
        EditIntent::ReplaceAnchor {
            path: path.to_owned(),
            anchor: from.to_owned(),
            replacement: to.to_owned(),
            expect_occurrences: None,
        }
    }

    /// Fixture policy. The patterns here are test data, not product policy: the
    /// kernel never carries a protected-path list of its own.
    fn policy_with(rules: Vec<(&str, &str, PolicyEffect)>) -> PathPolicy {
        let document = PolicyDocument {
            format: POLICY_FORMAT.to_owned(),
            revision: 3,
            rules: rules
                .into_iter()
                .map(|(id, pattern, effect)| PolicyRule {
                    id: id.to_owned(),
                    pattern: pattern.to_owned(),
                    effect,
                    reason: format!("fixture rule {id}"),
                    absolute: false,
                })
                .collect(),
            default_effect: PolicyEffect::Allow,
            default_reason: "fixture default".to_owned(),
        };
        PathPolicy::compile(&document).expect("compile fixture policy")
    }

    fn plan(tree: &TempTree, batch: &MutationBatch, policy: &PathPolicy) -> PlanOutcome {
        plan_batch(PlanInput { batch, policy, limits: TextLimits::DEFAULT })
            .unwrap_or_else(|error| panic!("planning {:?} failed: {error}", tree.root))
    }

    fn written(outcome: &PlanOutcome, path: &str) -> String {
        match outcome.plan.as_ref().expect("a plan").contents.get(path) {
            Some(PlanContent::Write { text, .. }) => text.clone(),
            other => panic!("expected a write for {path}, found {other:?}"),
        }
    }

    #[test]
    fn a_three_intent_batch_plans_cleanly_with_before_and_after_digests() {
        let tree = TempTree::new("three");
        tree.put("src/app.ts", b"const port = 3000;\nexport {};\n");
        tree.put("docs/old.md", b"# old\n");
        let before_app = sha256_hex(&tree.raw("src/app.ts"));

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    anchor("src/app.ts", "3000", "8080"),
                    EditIntent::CreateFile {
                        path: "src/new.ts".to_owned(),
                        content: "export const ready = true;\n".to_owned(),
                    },
                    EditIntent::DeleteFile { path: "docs/old.md".to_owned() },
                ],
            ),
            &PathPolicy::allow_all(),
        );

        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        let plan = outcome.plan.as_ref().expect("a plan");
        assert_eq!(plan.edits.len(), 3);
        assert_eq!(written(&outcome, "src/app.ts"), "const port = 8080;\nexport {};\n");

        let edited = &plan.edits[0];
        assert_eq!(edited.before_sha256.as_deref(), Some(before_app.as_str()));
        let after_app = sha256_hex(b"const port = 8080;\nexport {};\n");
        assert_eq!(edited.after_sha256.as_deref(), Some(after_app.as_str()));
        assert_eq!(edited.resolution, AnchorResolution::Exact);
        assert_eq!((edited.lines_added, edited.lines_removed), (1, 1));

        let created = &plan.edits[1];
        assert!(created.before_sha256.is_none(), "a creation has no before digest");
        assert_eq!(
            created.after_sha256.as_deref(),
            Some(sha256_hex(b"export const ready = true;\n").as_str())
        );

        let deleted = &plan.edits[2];
        assert_eq!(deleted.before_sha256.as_deref(), Some(sha256_hex(b"# old\n").as_str()));
        assert!(deleted.after_sha256.is_none(), "a deletion has no after digest");
        assert_eq!(plan.contents.get("docs/old.md"), Some(&PlanContent::Delete));
        let touched: Vec<&str> = plan.touched_paths().into_iter().map(String::as_str).collect();
        assert_eq!(touched, vec!["docs/old.md", "src/app.ts", "src/new.ts"]);
        assert_eq!(plan.edits[0].label, "replaceAnchor");
        assert_eq!(plan.edits[1].label, "createFile");
        assert_eq!(plan.edits[2].label, "deleteFile");
    }

    #[test]
    fn a_policy_refusal_reports_every_refused_path_and_produces_no_plan() {
        let tree = TempTree::new("refusals");
        tree.put("vault/a.key", b"one\n");
        tree.put("vault/b.key", b"two\n");
        tree.put("src/app.ts", b"okay\n");
        let policy = policy_with(vec![("vault", "vault/**", PolicyEffect::ReadOnly)]);

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    anchor("vault/a.key", "one", "1"),
                    anchor("src/app.ts", "okay", "fine"),
                    anchor("vault/b.key", "two", "2"),
                ],
            ),
            &policy,
        );

        assert!(outcome.plan.is_none(), "one refusal must void the whole plan");
        assert!(!outcome.is_planned());
        let refused: Vec<(usize, &str)> = outcome
            .refusals
            .iter()
            .map(|refusal| (refusal.index, refusal.error.path.as_deref().unwrap_or_default()))
            .collect();
        assert_eq!(refused, vec![(0, "vault/a.key"), (2, "vault/b.key")]);
        for refusal in &outcome.refusals {
            assert_eq!(refusal.error.code, WorkspaceErrorCode::PathRefused);
            assert_eq!(refusal.error.detail, "fixture rule vault");
            assert_eq!(refusal.error.edit_index, Some(refusal.index));
        }
    }

    #[test]
    fn a_move_is_refused_when_the_destination_is_protected() {
        let tree = TempTree::new("move-dest");
        tree.put("src/app.ts", b"body\n");
        let policy = policy_with(vec![("locked", "locked/**", PolicyEffect::ReadOnly)]);

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::MovePath {
                    from: "src/app.ts".to_owned(),
                    to: "locked/app.ts".to_owned(),
                    overwrite: false,
                }],
            ),
            &policy,
        );

        assert!(outcome.plan.is_none());
        assert_eq!(outcome.refusals.len(), 1);
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::PathRefused);
        assert_eq!(error.path.as_deref(), Some("locked/app.ts"));
        assert!(tree.missing("locked/app.ts"), "planning must not create anything");
    }

    #[test]
    fn a_move_out_of_a_protected_source_is_refused_too() {
        let tree = TempTree::new("move-src");
        tree.put("locked/secret.txt", b"body\n");
        let policy = policy_with(vec![("locked", "locked/**", PolicyEffect::Deny)]);

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::MovePath {
                    from: "locked/secret.txt".to_owned(),
                    to: "public/secret.txt".to_owned(),
                    overwrite: false,
                }],
            ),
            &policy,
        );
        assert_eq!(outcome.refusals.len(), 1);
        assert_eq!(outcome.refusals[0].error.path.as_deref(), Some("locked/secret.txt"));
    }

    #[test]
    fn a_stale_baseline_is_refused_before_anything_is_planned() {
        let tree = TempTree::new("stale");
        tree.put("src/app.ts", b"current\n");
        let mut request = batch(&tree, vec![anchor("src/app.ts", "current", "next")]);
        request.baseline.insert("src/app.ts".to_owned(), sha256_hex(b"what the caller saw\n"));

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        assert!(outcome.plan.is_none());
        assert_eq!(outcome.refusals.len(), 1);
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::StaleTarget);
        assert_eq!(error.path.as_deref(), Some("src/app.ts"));
        assert_eq!(outcome.refusals[0].index, 0, "attributed to the edit that touches the path");
    }

    #[test]
    fn a_matching_baseline_lets_the_batch_through() {
        let tree = TempTree::new("fresh-baseline");
        tree.put("src/app.ts", b"current\n");
        let mut request = batch(&tree, vec![anchor("src/app.ts", "current", "next")]);
        request.baseline.insert("src/app.ts".to_owned(), sha256_hex(b"current\n").to_uppercase());

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(written(&outcome, "src/app.ts"), "next\n");
    }

    #[test]
    fn a_baseline_path_no_edit_touches_still_refuses_and_is_not_blamed_on_an_edit() {
        let tree = TempTree::new("baseline-untouched");
        tree.put("src/app.ts", b"current\n");
        tree.put("src/other.ts", b"other\n");
        let mut request = batch(&tree, vec![anchor("src/app.ts", "current", "next")]);
        request.baseline.insert("src/other.ts".to_owned(), sha256_hex(b"stale\n"));

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        assert_eq!(outcome.refusals.len(), 1);
        assert_eq!(outcome.refusals[0].index, 1, "one past the last edit");
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::StaleTarget);
    }

    #[test]
    fn a_baseline_may_not_probe_a_path_the_policy_hides() {
        let tree = TempTree::new("baseline-oracle");
        tree.put("vault/key.pem", b"secret\n");
        tree.put("src/app.ts", b"current\n");
        let policy = policy_with(vec![("vault", "vault/**", PolicyEffect::Deny)]);
        let mut request = batch(&tree, vec![anchor("src/app.ts", "current", "next")]);
        request.baseline.insert("vault/key.pem".to_owned(), sha256_hex(b"guess\n"));

        let outcome = plan(&tree, &request, &policy);
        assert_eq!(outcome.refusals.len(), 1);
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::PathRefused);
        assert_eq!(outcome.refusals[0].error.path.as_deref(), Some("vault/key.pem"));
    }

    #[test]
    fn an_ambiguous_anchor_is_refused_rather_than_guessed() {
        let tree = TempTree::new("ambiguous");
        tree.put("src/app.ts", b"log(x);\nrun();\nlog(x);\n");

        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("src/app.ts", "log(x);", "trace(x);")]),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.plan.is_none());
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(
            error.path.as_deref(),
            Some("src/app.ts"),
            "the path is attached by the planner"
        );
        assert_eq!(error.edit_index, Some(0));
        assert_eq!(error.occurrences, vec![1, 3]);
    }

    #[test]
    fn an_expected_count_that_does_not_match_is_refused_both_ways() {
        let tree = TempTree::new("expected");
        tree.put("src/app.ts", b"a();\nb();\na();\n");

        let too_many = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ReplaceAnchor {
                    path: "src/app.ts".to_owned(),
                    anchor: "a();".to_owned(),
                    replacement: "z();".to_owned(),
                    expect_occurrences: Some(3),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        // Two exist, three were claimed: ambiguous, and the refusal names the
        // lines so the caller can see what it miscounted.
        assert_eq!(too_many.refusals[0].error.code, WorkspaceErrorCode::AnchorAmbiguous);
        assert_eq!(too_many.refusals[0].error.occurrences, vec![1, 3]);

        let exact = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ReplaceAnchor {
                    path: "src/app.ts".to_owned(),
                    anchor: "a();".to_owned(),
                    replacement: "z();".to_owned(),
                    expect_occurrences: Some(2),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(exact.refusals.is_empty(), "{:?}", exact.refusals);
        assert_eq!(written(&exact, "src/app.ts"), "z();\nb();\nz();\n");

        let too_few = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ReplaceAnchor {
                    path: "src/app.ts".to_owned(),
                    anchor: "a();".to_owned(),
                    replacement: "z();".to_owned(),
                    expect_occurrences: Some(1),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(too_few.refusals[0].error.code, WorkspaceErrorCode::AnchorAmbiguous);
    }

    #[test]
    fn expecting_zero_occurrences_is_refused_as_a_non_edit() {
        let tree = TempTree::new("expect-zero");
        tree.put("src/app.ts", b"a();\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ReplaceAnchor {
                    path: "src/app.ts".to_owned(),
                    anchor: "a();".to_owned(),
                    replacement: "z();".to_owned(),
                    expect_occurrences: Some(0),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::AnchorNotFound);
    }

    #[test]
    fn an_anchor_below_the_minimum_length_is_refused() {
        let tree = TempTree::new("short");
        tree.put("src/app.ts", b"ab\nab\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ReplaceAnchor {
                    path: "src/app.ts".to_owned(),
                    anchor: "ab".to_owned(),
                    replacement: "cd".to_owned(),
                    expect_occurrences: Some(2),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::AnchorTooShort);
    }

    #[test]
    fn an_anchor_that_is_not_present_is_refused() {
        let tree = TempTree::new("absent");
        tree.put("src/app.ts", b"present\n");
        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("src/app.ts", "absent", "x")]),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::AnchorNotFound);
        assert_eq!(outcome.refusals[0].error.path.as_deref(), Some("src/app.ts"));
    }

    #[test]
    fn a_loosely_matched_anchor_is_recorded_and_its_replacement_is_reindented() {
        let tree = TempTree::new("reindent");
        tree.put("src/app.rs", b"fn main() {\n    println!(\"hello\");\n}\n");
        // Tab-indented, so it is not a byte substring of the space-indented
        // line it is meant to match: the indentation rung answers, and its span
        // covers the whole line including the target's four spaces.
        let mut request = batch(
            &tree,
            vec![anchor("src/app.rs", "\tprintln!(\"hello\");", "\tprintln!(\"world\");")],
        );
        request.options.anchor_tolerance = AnchorTolerance::Indentation;

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        let edit = &outcome.plan.as_ref().expect("a plan").edits[0];
        assert_eq!(edit.resolution, AnchorResolution::Indentation);
        // Splicing the tab-indented replacement verbatim would have produced a
        // tab inside a space-indented file.
        assert_eq!(written(&outcome, "src/app.rs"), "fn main() {\n    println!(\"world\");\n}\n");
    }

    #[test]
    fn a_similarity_relocation_is_recorded_as_relocated() {
        let tree = TempTree::new("relocated");
        tree.put("src/app.rs", b"fn main() {\n    println!(\"hello world\");\n}\n");
        let mut request = batch(
            &tree,
            vec![anchor(
                "src/app.rs",
                "    println!(\"hello world!\");",
                "    println!(\"goodbye\");",
            )],
        );
        request.options.anchor_tolerance = AnchorTolerance::Similarity;

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        let edit = &outcome.plan.as_ref().expect("a plan").edits[0];
        // The receipt must say the kernel had to search, not that it matched.
        assert!(
            matches!(edit.resolution, AnchorResolution::Relocated { .. }),
            "resolution was {:?}",
            edit.resolution
        );
        assert_eq!(written(&outcome, "src/app.rs"), "fn main() {\n    println!(\"goodbye\");\n}\n");
    }

    #[test]
    fn a_drifted_anchor_is_still_refused_under_the_default_exact_tolerance() {
        let tree = TempTree::new("no-tolerance");
        tree.put("src/app.rs", b"fn main() {\n    println!(\"hello\");\n}\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![anchor("src/app.rs", "\tprintln!(\"hello\");", "\tprintln!(\"world\");")],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::AnchorNotFound);
    }

    #[test]
    fn two_edits_to_one_file_in_one_batch_both_land() {
        let tree = TempTree::new("two-edits");
        tree.put("src/app.ts", b"const host = 'a';\nconst port = 1;\n");

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    anchor("src/app.ts", "'a'", "'localhost'"),
                    anchor("src/app.ts", "port = 1", "port = 8080"),
                ],
            ),
            &PathPolicy::allow_all(),
        );

        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(
            written(&outcome, "src/app.ts"),
            "const host = 'localhost';\nconst port = 8080;\n"
        );
        let plan = outcome.plan.as_ref().expect("a plan");
        assert_eq!(plan.contents.len(), 1, "both edits fold into one final content");
        // Both edits report the same after digest: it is the digest after the
        // whole batch, not after each step.
        assert_eq!(plan.edits[0].after_sha256, plan.edits[1].after_sha256);
        // The second edit's span addresses the file as the first edit left it.
        let second = plan.edits[1].span.expect("a span");
        assert!(second.start > 20, "second span rebased onto the grown text: {second:?}");
    }

    #[test]
    fn a_second_edit_that_overlaps_the_first_is_refused_naming_both_spans() {
        let tree = TempTree::new("overlap");
        tree.put("src/app.ts", b"alpha beta gamma\n");

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    anchor("src/app.ts", "alpha beta", "ALPHA BETA"),
                    anchor("src/app.ts", "BETA", "second"),
                ],
            ),
            &PathPolicy::allow_all(),
        );

        assert!(outcome.plan.is_none());
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::OverlappingEdits);
        assert_eq!(error.edit_index, Some(1));
        assert!(error.detail.contains("6..10"), "names the new span: {}", error.detail);
        assert!(error.detail.contains("0..10"), "names the claimed span: {}", error.detail);
    }

    #[test]
    fn a_write_and_an_edit_to_the_same_file_collide_only_where_they_touch() {
        let tree = TempTree::new("write-then-edit");
        tree.put("src/app.ts", b"header\nbody\nfooter\n");

        let clean = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    EditIntent::WriteFile {
                        path: "src/app.ts".to_owned(),
                        content: "header\nBODY\nfooter\n".to_owned(),
                    },
                    anchor("src/app.ts", "footer", "FOOTER"),
                ],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(clean.refusals.is_empty(), "{:?}", clean.refusals);
        assert_eq!(
            written(&clean, "src/app.ts"),
            "header\nBODY\nfooter\n".replace("footer", "FOOTER")
        );

        let collides = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    EditIntent::WriteFile {
                        path: "src/app.ts".to_owned(),
                        content: "header\nBODY\nfooter\n".to_owned(),
                    },
                    anchor("src/app.ts", "BODY", "other"),
                ],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(collides.refusals[0].error.code, WorkspaceErrorCode::OverlappingEdits);
    }

    #[test]
    fn deleting_a_file_the_batch_also_edits_is_a_contradiction() {
        let tree = TempTree::new("edit-then-delete");
        tree.put("src/app.ts", b"body\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    anchor("src/app.ts", "body", "other"),
                    EditIntent::DeleteFile { path: "src/app.ts".to_owned() },
                ],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::OverlappingEdits);
        assert_eq!(outcome.refusals[0].index, 1);
    }

    #[test]
    fn two_moves_onto_one_destination_are_refused() {
        let tree = TempTree::new("two-moves");
        tree.put("a.txt", b"a\n");
        tree.put("b.txt", b"b\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    EditIntent::MovePath {
                        from: "a.txt".to_owned(),
                        to: "c.txt".to_owned(),
                        overwrite: false,
                    },
                    EditIntent::MovePath {
                        from: "b.txt".to_owned(),
                        to: "c.txt".to_owned(),
                        overwrite: false,
                    },
                ],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::OverlappingEdits);
        assert_eq!(outcome.refusals[0].error.path.as_deref(), Some("c.txt"));
    }

    #[test]
    fn a_crlf_file_is_planned_without_a_whitespace_only_diff() {
        let tree = TempTree::new("crlf");
        tree.put("src/app.ts", b"one\r\ntwo\r\nthree\r\n");

        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("src/app.ts", "two", "TWO")]),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        // The working text is LF; the digest in the plan is of the CRLF bytes
        // that will actually be written, so only the changed line differs.
        assert_eq!(written(&outcome, "src/app.ts"), "one\nTWO\nthree\n");
        let expected = sha256_hex(b"one\r\nTWO\r\nthree\r\n");
        match outcome.plan.as_ref().unwrap().contents.get("src/app.ts") {
            Some(PlanContent::Write { sha256, .. }) => assert_eq!(sha256, &expected),
            other => panic!("expected a write: {other:?}"),
        }
        assert_eq!(tree.raw("src/app.ts"), b"one\r\ntwo\r\nthree\r\n", "nothing was written");
    }

    #[test]
    fn a_write_file_of_lf_content_into_a_crlf_file_keeps_crlf() {
        let tree = TempTree::new("crlf-write");
        tree.put("src/app.ts", b"one\r\ntwo\r\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::WriteFile {
                    path: "src/app.ts".to_owned(),
                    content: "one\ntwo\nthree\n".to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        match outcome.plan.as_ref().unwrap().contents.get("src/app.ts") {
            Some(PlanContent::Write { sha256, .. }) => {
                assert_eq!(sha256, &sha256_hex(b"one\r\ntwo\r\nthree\r\n"));
            }
            other => panic!("expected a write: {other:?}"),
        }
        assert_eq!(outcome.plan.as_ref().unwrap().edits[0].lines_added, 1);
    }

    #[test]
    fn a_byte_order_mark_survives_the_plan() {
        let tree = TempTree::new("bom");
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"title\nbody\n");
        tree.put("docs/readme.md", &bytes);

        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("docs/readme.md", "body", "prose")]),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(
            written(&outcome, "docs/readme.md"),
            "title\nprose\n",
            "the BOM is not in the text"
        );

        let mut expected = vec![0xEF, 0xBB, 0xBF];
        expected.extend_from_slice(b"title\nprose\n");
        match outcome.plan.as_ref().unwrap().contents.get("docs/readme.md") {
            Some(PlanContent::Write { sha256, .. }) => assert_eq!(sha256, &sha256_hex(&expected)),
            other => panic!("expected a write: {other:?}"),
        }
    }

    #[test]
    fn a_binary_file_is_refused_as_not_text() {
        let tree = TempTree::new("binary");
        tree.put("assets/blob.bin", &[0x00, 0x01, 0x02, 0x00, 0xFF]);
        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("assets/blob.bin", "\u{1}\u{2}", "x")]),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.plan.is_none());
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::NotText);
        assert_eq!(error.path.as_deref(), Some("assets/blob.bin"));
        assert_eq!(error.upstream.as_deref(), Some("invalid_utf8"));
    }

    #[test]
    fn a_binary_file_can_still_be_deleted() {
        let tree = TempTree::new("binary-delete");
        tree.put("assets/blob.bin", &[0x00, 0xFF, 0x00]);
        let outcome = plan(
            &tree,
            &batch(&tree, vec![EditIntent::DeleteFile { path: "assets/blob.bin".to_owned() }]),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(
            outcome.plan.as_ref().unwrap().contents.get("assets/blob.bin"),
            Some(&PlanContent::Delete)
        );
    }

    #[test]
    fn a_file_over_the_batch_limit_is_a_limit_refusal_not_a_text_one() {
        let tree = TempTree::new("too-big");
        tree.put("src/big.ts", &vec![b'x'; 4096]);
        let mut request = batch(&tree, vec![anchor("src/big.ts", "xxxx", "yyyy")]);
        request.options.max_file_bytes = 1024;

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::LimitExceeded);
        assert!(error.detail.contains("4096"), "{}", error.detail);
    }

    #[test]
    fn the_plan_is_deterministic_down_to_its_digest() {
        let tree = TempTree::new("determinism");
        tree.put("src/app.ts", b"alpha\nbeta\ngamma\n");
        tree.put("docs/old.md", b"# old\n");
        let request = batch(
            &tree,
            vec![
                anchor("src/app.ts", "beta", "BETA"),
                EditIntent::CreateDir { path: "src/generated".to_owned() },
                EditIntent::MovePath {
                    from: "docs/old.md".to_owned(),
                    to: "docs/new.md".to_owned(),
                    overwrite: false,
                },
            ],
        );

        let first = plan(&tree, &request, &PathPolicy::allow_all());
        let second = plan(&tree, &request, &PathPolicy::allow_all());
        assert_eq!(first, second, "the same batch against the same bytes must plan identically");

        let plan_one = first.plan.as_ref().expect("a plan");
        assert_eq!(plan_one.plan_sha256, plan_sha256(plan_one), "the digest is idempotent");
        assert_eq!(
            serde_json::to_string(&first).expect("serialize"),
            serde_json::to_string(&second).expect("serialize")
        );
    }

    #[test]
    fn the_plan_digest_changes_with_the_content_and_not_with_the_summary() {
        let tree = TempTree::new("digest");
        tree.put("src/app.ts", b"one\n");
        let mut request = batch(&tree, vec![anchor("src/app.ts", "one", "two")]);
        let base = plan(&tree, &request, &PathPolicy::allow_all()).plan.unwrap().plan_sha256;

        request.summary = "a different sentence about the same change".to_owned();
        let reworded = plan(&tree, &request, &PathPolicy::allow_all()).plan.unwrap().plan_sha256;
        assert_eq!(base, reworded, "prose is not part of what the digest attests");

        request.edits = vec![anchor("src/app.ts", "one", "three")];
        let changed = plan(&tree, &request, &PathPolicy::allow_all()).plan.unwrap().plan_sha256;
        assert_ne!(base, changed, "different bytes must produce a different digest");
    }

    #[test]
    fn the_plan_digest_cannot_be_forged_by_a_batch_id_carrying_framing() {
        let tree = TempTree::new("digest-injection");
        tree.put("src/app.ts", b"one\n");

        let mut honest = batch(&tree, vec![anchor("src/app.ts", "one", "two")]);
        honest.batch_id = "a".to_owned();
        let honest_digest =
            plan(&tree, &honest, &PathPolicy::allow_all()).plan.unwrap().plan_sha256;

        let mut forged = batch(&tree, vec![anchor("src/app.ts", "one", "two")]);
        forged.batch_id = format!("a\n{}\n", tree.root.to_string_lossy());
        let forged_digest =
            plan(&tree, &forged, &PathPolicy::allow_all()).plan.unwrap().plan_sha256;

        assert_ne!(honest_digest, forged_digest);
    }

    #[test]
    fn a_dry_run_produces_a_plan_and_touches_nothing() {
        let tree = TempTree::new("dry-run");
        tree.put("src/app.ts", b"before\n");
        tree.put("docs/old.md", b"# old\n");
        let mut request = batch(
            &tree,
            vec![
                anchor("src/app.ts", "before", "after"),
                EditIntent::DeleteFile { path: "docs/old.md".to_owned() },
                EditIntent::CreateFile {
                    path: "src/made.ts".to_owned(),
                    content: "made\n".to_owned(),
                },
                EditIntent::CreateDir { path: "src/generated".to_owned() },
            ],
        );
        request.options.dry_run = true;

        let outcome = plan(&tree, &request, &PathPolicy::allow_all());
        assert!(outcome.is_planned());
        assert_eq!(tree.raw("src/app.ts"), b"before\n");
        assert_eq!(tree.raw("docs/old.md"), b"# old\n");
        assert!(tree.missing("src/made.ts"));
        assert!(tree.missing("src/generated"));
    }

    #[test]
    fn planning_never_writes_even_without_dry_run() {
        let tree = TempTree::new("no-write");
        tree.put("src/app.ts", b"before\n");
        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("src/app.ts", "before", "after")]),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.is_planned());
        assert_eq!(tree.raw("src/app.ts"), b"before\n", "planning is a read-only stage");
    }

    #[test]
    fn a_unified_diff_applies_and_a_context_mismatch_keeps_the_text_kernel_code() {
        let tree = TempTree::new("diff");
        tree.put("src/app.ts", b"one\ntwo\nthree\n");
        let good =
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n";

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ApplyDiff {
                    path: "src/app.ts".to_owned(),
                    diff: good.to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(written(&outcome, "src/app.ts"), "one\nTWO\nthree\n");

        let stale =
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n one\n-nine\n+NINE\n three\n";
        let refused = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ApplyDiff {
                    path: "src/app.ts".to_owned(),
                    diff: stale.to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        let error = &refused.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::TextKernel);
        assert_eq!(error.upstream.as_deref(), Some("context_mismatch"));
        assert_eq!(error.path.as_deref(), Some("src/app.ts"));
    }

    #[test]
    fn a_malformed_diff_is_refused_with_the_parsers_code() {
        let tree = TempTree::new("bad-diff");
        tree.put("src/app.ts", b"one\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::ApplyDiff {
                    path: "src/app.ts".to_owned(),
                    diff: "not a diff at all\n".to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        let error = &outcome.refusals[0].error;
        assert_eq!(error.code, WorkspaceErrorCode::TextKernel);
        assert_eq!(error.upstream.as_deref(), Some("malformed_diff"));
    }

    #[test]
    fn two_diffs_touching_different_regions_of_one_file_both_land() {
        let tree = TempTree::new("two-diffs");
        tree.put("src/app.ts", b"one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
        let head = "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n";
        let tail = "--- a/x\n+++ b/x\n@@ -6,2 +6,2 @@\n six\n-seven\n+SEVEN\n";

        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    EditIntent::ApplyDiff { path: "src/app.ts".to_owned(), diff: head.to_owned() },
                    EditIntent::ApplyDiff { path: "src/app.ts".to_owned(), diff: tail.to_owned() },
                ],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(written(&outcome, "src/app.ts"), "one\nTWO\nthree\nfour\nfive\nsix\nSEVEN\n");
    }

    #[test]
    fn creating_a_file_that_exists_and_editing_one_that_does_not_are_both_stale() {
        let tree = TempTree::new("existence");
        tree.put("src/app.ts", b"here\n");

        let clobber = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::CreateFile {
                    path: "src/app.ts".to_owned(),
                    content: "new\n".to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(clobber.refusals[0].error.code, WorkspaceErrorCode::StaleTarget);

        let absent = plan(
            &tree,
            &batch(&tree, vec![anchor("src/gone.ts", "any", "thing")]),
            &PathPolicy::allow_all(),
        );
        assert_eq!(absent.refusals[0].error.code, WorkspaceErrorCode::StaleTarget);
    }

    #[test]
    fn write_file_creates_a_missing_file_and_records_no_before_digest() {
        let tree = TempTree::new("write-new");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::WriteFile {
                    path: "src/fresh.ts".to_owned(),
                    content: "line\n".to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        let edit = &outcome.plan.as_ref().unwrap().edits[0];
        assert!(edit.before_sha256.is_none());
        assert_eq!(edit.after_sha256.as_deref(), Some(sha256_hex(b"line\n").as_str()));
        assert_eq!(edit.lines_added, 1);
    }

    #[test]
    fn a_batch_whose_every_edit_is_a_no_op_is_an_empty_batch() {
        let tree = TempTree::new("no-op");
        tree.put("src/app.ts", b"same\n");
        let error = plan_batch(PlanInput {
            batch: &batch(
                &tree,
                vec![EditIntent::WriteFile {
                    path: "src/app.ts".to_owned(),
                    content: "same\n".to_owned(),
                }],
            ),
            policy: &PathPolicy::allow_all(),
            limits: TextLimits::DEFAULT,
        })
        .expect_err("a batch that changes nothing must refuse");
        assert_eq!(error.code, WorkspaceErrorCode::EmptyBatch);
    }

    #[test]
    fn an_empty_batch_and_an_oversized_one_both_refuse_up_front() {
        let tree = TempTree::new("batch-bounds");
        tree.put("src/app.ts", b"x\n");

        let empty = plan_batch(PlanInput {
            batch: &batch(&tree, Vec::new()),
            policy: &PathPolicy::allow_all(),
            limits: TextLimits::DEFAULT,
        })
        .expect_err("no edits");
        assert_eq!(empty.code, WorkspaceErrorCode::EmptyBatch);

        let mut request = batch(&tree, vec![anchor("src/app.ts", "x", "y"); 4]);
        request.options.max_edits = 3;
        let over = plan_batch(PlanInput {
            batch: &request,
            policy: &PathPolicy::allow_all(),
            limits: TextLimits::DEFAULT,
        })
        .expect_err("too many edits");
        assert_eq!(over.code, WorkspaceErrorCode::LimitExceeded);
    }

    #[test]
    fn a_relative_workspace_root_is_refused() {
        let mut request = MutationBatch {
            batch_id: "b".to_owned(),
            root: PathBuf::from("relative/root"),
            summary: String::new(),
            edits: vec![anchor("a.txt", "x", "y")],
            baseline: BTreeMap::new(),
            options: MutationOptions::DEFAULT,
        };
        request.options.dry_run = true;
        let error = plan_batch(PlanInput {
            batch: &request,
            policy: &PathPolicy::allow_all(),
            limits: TextLimits::DEFAULT,
        })
        .expect_err("a relative root resolves against whoever launched the host");
        assert_eq!(error.code, WorkspaceErrorCode::PathInvalid);
    }

    #[test]
    fn unusable_paths_are_refused_before_the_policy_or_the_filesystem() {
        for raw in [
            "",
            "/etc/hosts",
            "\\\\server\\share\\file.txt",
            "../outside.txt",
            "src/../../outside.txt",
            "C:/somewhere/file.txt",
            "src/nul.ts",
            "src/trailing./file.ts",
            "src/bad\u{0}name.ts",
            "src/two\tcolumns.ts",
            ".",
        ] {
            match normalize_workspace_path(raw) {
                Ok(accepted) => panic!("{raw:?} was accepted as {accepted:?}"),
                Err(error) => assert_eq!(
                    error.code,
                    WorkspaceErrorCode::PathInvalid,
                    "{raw:?} refused with the wrong code"
                ),
            }
        }
    }

    #[test]
    fn usable_paths_normalize_to_forward_slashes_without_redundant_parts() {
        assert_eq!(normalize_workspace_path("src/app.ts").unwrap(), "src/app.ts");
        assert_eq!(normalize_workspace_path("src\\nested\\app.ts").unwrap(), "src/nested/app.ts");
        assert_eq!(normalize_workspace_path("./src//app.ts").unwrap(), "src/app.ts");
        assert_eq!(normalize_workspace_path("a.txt").unwrap(), "a.txt");
        let long = format!("{}.ts", "a".repeat(MAX_RELATIVE_PATH_BYTES));
        assert_eq!(
            normalize_workspace_path(&long).expect_err("over the cap").code,
            WorkspaceErrorCode::PathInvalid
        );
    }

    #[test]
    fn an_invalid_path_is_refused_inside_a_batch_and_named_in_the_error() {
        let tree = TempTree::new("bad-path");
        tree.put("src/app.ts", b"value\n");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![
                    anchor("src/app.ts", "value", "other"),
                    anchor("../escape.txt", "value", "other"),
                ],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.plan.is_none());
        assert_eq!(outcome.refusals.len(), 1);
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::PathInvalid);
        assert_eq!(outcome.refusals[0].error.path.as_deref(), Some("../escape.txt"));
        assert_eq!(outcome.refusals[0].index, 1);
    }

    #[test]
    fn read_workspace_file_reports_each_failure_with_its_own_code() {
        let tree = TempTree::new("read");
        tree.put("src/app.ts", b"one\r\ntwo\r\n");
        tree.put("assets/blob.bin", &[0x00, 0x01]);

        let decoded =
            read_workspace_file(&tree.root, "src/app.ts", &TextLimits::DEFAULT).expect("read");
        assert_eq!(decoded.text, "one\ntwo\n");
        assert_eq!(decoded.newline, Newline::Crlf);
        assert_eq!(decoded.bom, ByteOrderMark::None);
        assert!(decoded.trailing_newline);

        assert_eq!(
            read_workspace_file(&tree.root, "src/gone.ts", &TextLimits::DEFAULT)
                .expect_err("missing")
                .code,
            WorkspaceErrorCode::StaleTarget
        );
        assert_eq!(
            read_workspace_file(&tree.root, "assets/blob.bin", &TextLimits::DEFAULT)
                .expect_err("binary")
                .code,
            WorkspaceErrorCode::NotText
        );
        assert_eq!(
            read_workspace_file(&tree.root, "../escape.txt", &TextLimits::DEFAULT)
                .expect_err("escaping")
                .code,
            WorkspaceErrorCode::PathInvalid
        );
        let tiny = TextLimits { max_document_bytes: 4, ..TextLimits::DEFAULT };
        assert_eq!(
            read_workspace_file(&tree.root, "src/app.ts", &tiny).expect_err("too big").code,
            WorkspaceErrorCode::LimitExceeded
        );
    }

    #[test]
    fn a_directory_in_the_way_of_a_file_edit_is_reported_as_stale_not_as_binary() {
        let tree = TempTree::new("dir-in-way");
        fs::create_dir_all(workspace_join(&tree.root, "src/app.ts")).expect("create dir");
        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("src/app.ts", "x", "y")]),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::StaleTarget);
    }

    #[test]
    fn creating_a_directory_that_already_exists_alone_is_an_empty_batch() {
        let tree = TempTree::new("dir-noop");
        fs::create_dir_all(workspace_join(&tree.root, "src/generated")).expect("create dir");
        let error = plan_batch(PlanInput {
            batch: &batch(&tree, vec![EditIntent::CreateDir { path: "src/generated".to_owned() }]),
            policy: &PathPolicy::allow_all(),
            limits: TextLimits::DEFAULT,
        })
        .expect_err("nothing to do");
        assert_eq!(error.code, WorkspaceErrorCode::EmptyBatch);
    }

    #[test]
    fn a_move_over_an_existing_destination_needs_overwrite() {
        let tree = TempTree::new("move-clobber");
        tree.put("a.txt", b"a\n");
        tree.put("b.txt", b"b\n");

        let refused = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::MovePath {
                    from: "a.txt".to_owned(),
                    to: "b.txt".to_owned(),
                    overwrite: false,
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(refused.refusals[0].error.code, WorkspaceErrorCode::StaleTarget);

        let allowed = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::MovePath {
                    from: "a.txt".to_owned(),
                    to: "b.txt".to_owned(),
                    overwrite: true,
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(allowed.refusals.is_empty(), "{:?}", allowed.refusals);
        assert_eq!(
            allowed.plan.as_ref().unwrap().contents.get("a.txt"),
            Some(&PlanContent::Move { to: "b.txt".to_owned(), overwrite: true })
        );
        let edit = &allowed.plan.as_ref().unwrap().edits[0];
        assert_eq!(edit.before_sha256, edit.after_sha256, "a move does not change the bytes");
    }

    #[test]
    fn a_move_of_a_missing_source_is_stale() {
        let tree = TempTree::new("move-missing");
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::MovePath {
                    from: "gone.txt".to_owned(),
                    to: "here.txt".to_owned(),
                    overwrite: false,
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert_eq!(outcome.refusals[0].error.code, WorkspaceErrorCode::StaleTarget);
    }

    #[test]
    fn a_multi_byte_character_is_replaced_whole_rather_than_sliced() {
        let tree = TempTree::new("utf8");
        tree.put("src/app.ts", "const label = 'café';\n".as_bytes());
        let outcome = plan(
            &tree,
            &batch(
                &tree,
                vec![EditIntent::WriteFile {
                    path: "src/app.ts".to_owned(),
                    content: "const label = 'cafè';\n".to_owned(),
                }],
            ),
            &PathPolicy::allow_all(),
        );
        assert!(outcome.refusals.is_empty(), "{:?}", outcome.refusals);
        assert_eq!(written(&outcome, "src/app.ts"), "const label = 'cafè';\n");
        let span = outcome.plan.as_ref().unwrap().edits[0].span.expect("a span");
        let original = "const label = 'café';\n";
        assert!(original.is_char_boundary(span.start) && original.is_char_boundary(span.end));
    }

    #[test]
    fn changed_region_finds_the_minimal_span_and_reports_a_no_op_as_none() {
        assert_eq!(changed_region("same", "same"), None);
        assert_eq!(
            changed_region("abcdef", "abXYef"),
            Some((ByteSpan::new(2, 4), "XY".to_owned()))
        );
        assert_eq!(changed_region("", "new"), Some((ByteSpan::new(0, 0), "new".to_owned())));
        assert_eq!(changed_region("old", ""), Some((ByteSpan::new(0, 3), String::new())));
        // A pure insertion must not consume the shared tail twice.
        assert_eq!(changed_region("aa", "aaa"), Some((ByteSpan::new(2, 2), "a".to_owned())));
    }

    #[test]
    fn the_outcome_serializes_in_the_shape_the_cockpit_reads() {
        let tree = TempTree::new("serde");
        tree.put("src/app.ts", b"one\n");
        let outcome = plan(
            &tree,
            &batch(&tree, vec![anchor("src/app.ts", "one", "two")]),
            &PathPolicy::allow_all(),
        );
        let json = serde_json::to_string(&outcome).expect("serialize");
        assert!(json.contains("\"planSha256\""), "{json}");
        assert!(json.contains("\"beforeSha256\""), "{json}");
        assert!(json.contains("\"linesAdded\""), "{json}");
        assert!(json.contains("\"refusals\":[]"), "{json}");

        let refusal =
            PlanRefusal { index: 4, error: WorkspaceError::path_refused("a/b", "because") };
        let json = serde_json::to_string(&refusal).expect("serialize");
        assert_eq!(
            json,
            r#"{"index":4,"error":{"code":"path_refused","detail":"because","path":"a/b"}}"#
        );
    }

    #[test]
    fn raw_line_count_agrees_with_the_text_splitter_on_the_edges() {
        assert_eq!(raw_line_count(b""), 0);
        assert_eq!(raw_line_count(b"\n"), 1);
        assert_eq!(raw_line_count(b"a"), 1);
        assert_eq!(raw_line_count(b"a\nb"), 2);
        assert_eq!(raw_line_count(b"a\nb\n"), 2);
    }
}
