//! The edit vocabulary the cockpit sends, and the plan the kernel returns.
//!
//! An *intent* is what the caller wants. A *planned edit* is what the kernel
//! worked out that means against the bytes currently on disk. Keeping them
//! separate is what allows the plan to be shown to a user, hashed, stored, and
//! then executed later against a baseline check — rather than the edit being
//! resolved and applied in one indivisible motion nobody can inspect.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use codevalanche_text_core::span::ByteSpan;

/// A single thing the caller wants changed.
///
/// Every variant carries the workspace-relative path as a plain string,
/// because that is what the cockpit speaks; validation into a safe relative
/// path happens in the kernel, once, at plan time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum EditIntent {
    /// Replace an exact literal fragment. The anchor must be unique unless
    /// `expect_occurrences` says otherwise — this is the agent-facing edit and
    /// its uniqueness requirement is the main safety property of the kernel.
    ReplaceAnchor {
        path: String,
        anchor: String,
        replacement: String,
        /// How many matches the caller believes exist. `None` means exactly
        /// one. A number that does not match what is found is a refusal, not a
        /// hint — a caller that miscounted has misunderstood the file.
        #[serde(skip_serializing_if = "Option::is_none")]
        expect_occurrences: Option<usize>,
    },
    /// Replace the whole file content.
    WriteFile { path: String, content: String },
    /// Create a file that must not already exist.
    CreateFile { path: String, content: String },
    /// Delete a file.
    DeleteFile { path: String },
    /// Move or rename within the workspace.
    MovePath { from: String, to: String, overwrite: bool },
    /// Create a directory.
    CreateDir { path: String },
    /// Apply a unified diff to one file.
    ApplyDiff { path: String, diff: String },
}

impl EditIntent {
    /// The primary path this intent targets, for policy evaluation.
    pub fn primary_path(&self) -> &str {
        match self {
            Self::ReplaceAnchor { path, .. }
            | Self::WriteFile { path, .. }
            | Self::CreateFile { path, .. }
            | Self::DeleteFile { path }
            | Self::CreateDir { path }
            | Self::ApplyDiff { path, .. } => path,
            Self::MovePath { from, .. } => from,
        }
    }

    /// Every path this intent touches. A move touches two, and both must clear
    /// the policy — otherwise a rename is a way to move a file out from under
    /// a protective rule.
    pub fn all_paths(&self) -> Vec<&str> {
        match self {
            Self::MovePath { from, to, .. } => vec![from, to],
            other => vec![other.primary_path()],
        }
    }

    /// True when the intent requires the target to already exist.
    pub const fn requires_existing(&self) -> bool {
        matches!(
            self,
            Self::ReplaceAnchor { .. }
                | Self::DeleteFile { .. }
                | Self::MovePath { .. }
                | Self::ApplyDiff { .. }
        )
    }

    /// A short stable label for receipts and refusal messages.
    pub const fn label(&self) -> &'static str {
        match self {
            Self::ReplaceAnchor { .. } => "replaceAnchor",
            Self::WriteFile { .. } => "writeFile",
            Self::CreateFile { .. } => "createFile",
            Self::DeleteFile { .. } => "deleteFile",
            Self::MovePath { .. } => "movePath",
            Self::CreateDir { .. } => "createDir",
            Self::ApplyDiff { .. } => "applyDiff",
        }
    }
}

/// How tolerant the kernel may be when an exact anchor fails.
///
/// The default is `Exact`. Relocation is real value — an agent that indented
/// its anchor differently should not lose its turn — but it is also the
/// mechanism by which an edit lands somewhere the caller did not mean, so it is
/// opt-in and its use is recorded in the receipt.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnchorTolerance {
    /// Byte-exact only. The default, because every relaxation below is a way
    /// for an edit to land somewhere the caller did not name.
    #[default]
    Exact,
    /// Leading and trailing whitespace on each line may differ.
    Indentation,
    /// Fuzzy relocation by similarity, above the configured threshold.
    Similarity,
}

/// Bounds and switches for one batch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationOptions {
    pub anchor_tolerance: AnchorTolerance,
    /// Minimum similarity for a relocated anchor to be accepted, 0.0..=1.0.
    pub min_relocation_score: f64,
    /// Shortest literal anchor accepted. Below it the edit is refused with
    /// `AnchorTooShort`, because a two-character anchor is essentially never
    /// unique and essentially never what the caller meant.
    pub min_anchor_bytes: usize,
    /// Largest number of edits in one batch.
    pub max_edits: usize,
    /// Largest file, in bytes, the kernel will read as text.
    pub max_file_bytes: usize,
    /// Plan only; never touch the filesystem.
    pub dry_run: bool,
}

impl MutationOptions {
    pub const DEFAULT: Self = Self {
        anchor_tolerance: AnchorTolerance::Exact,
        min_relocation_score: 0.72,
        min_anchor_bytes: 3,
        max_edits: 512,
        max_file_bytes: 16 * 1024 * 1024,
        dry_run: false,
    };
}

impl Default for MutationOptions {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// A set of intents to apply as one all-or-nothing change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationBatch {
    /// Caller-supplied identity, reused as the durable transaction id.
    pub batch_id: String,
    /// Absolute workspace root. Every path is resolved beneath it.
    pub root: PathBuf,
    /// What the change is for, carried into the journal and the receipt.
    pub summary: String,
    pub edits: Vec<EditIntent>,
    /// Optional optimistic-concurrency baseline: workspace-relative path to the
    /// SHA-256 the caller last saw. A path present here whose current digest
    /// differs is `StaleTarget`, and the batch is refused before anything is
    /// written.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub baseline: BTreeMap<String, String>,
    #[serde(default)]
    pub options: MutationOptions,
}

/// How an anchor was resolved, recorded so the receipt can show whether the
/// kernel matched exactly or had to relocate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
// `rename_all_fields` is not optional here: `rename_all` renames the VARIANTS,
// and without this the Relocated variant would put `score_permille` on a wire
// where every neighbouring field is camelCase. The failure is silent -- serde
// fills a default rather than complaining -- so it is pinned by a test.
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AnchorResolution {
    /// Found byte-exact at the only place it occurs.
    Exact,
    /// Found after normalizing indentation.
    Indentation,
    /// Relocated by similarity. `score_permille` keeps the receipt integral —
    /// a float in a hashed receipt is a portability hazard.
    Relocated { score_permille: u16, line: usize },
    /// The intent did not need an anchor.
    NotApplicable,
}

/// One intent, resolved against the bytes currently on disk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedEdit {
    /// Index into [`MutationBatch::edits`], so a refusal can be tied back.
    pub index: usize,
    /// Workspace-relative, validated.
    pub path: String,
    /// The intent kind this edit came from, as [`EditIntent::label`] spells it.
    ///
    /// Owned rather than `&'static str` even though every value it can hold is
    /// a literal: a plan is serialized, shown to a user, stored, and read back
    /// before it is executed, and a borrowed `&'static str` cannot be
    /// deserialized at all. The type has to admit the round trip the design
    /// depends on.
    pub label: String,
    /// The region of the file being replaced, when the edit is span-based.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<ByteSpan>,
    pub resolution: AnchorResolution,
    /// Digest of the file before this batch. `None` for a creation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_sha256: Option<String>,
    /// Digest of the file after this batch. `None` for a deletion.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sha256: Option<String>,
    /// Net line delta, for the summary the cockpit renders.
    pub lines_added: usize,
    pub lines_removed: usize,
}

/// The resolved batch: every edit worked out, nothing yet written.
///
/// A plan is deterministic given the same batch and the same workspace bytes,
/// which is what lets it be hashed and shown to a user before it is executed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationPlan {
    pub batch_id: String,
    pub root: PathBuf,
    pub summary: String,
    pub edits: Vec<PlannedEdit>,
    /// Final content per path, keyed workspace-relative. Ordered so the plan
    /// hash is stable.
    pub contents: BTreeMap<String, PlanContent>,
    /// A stable digest over the plan, so the cockpit can prove the plan it
    /// showed the user is the plan that ran.
    pub plan_sha256: String,
}

/// What a path should look like after the batch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PlanContent {
    /// The file should hold exactly this text, encoded with the conventions the
    /// original used.
    Write { text: String, sha256: String },
    /// The file should be gone.
    Delete,
    /// The directory should exist.
    Dir,
    /// The path moved. `to` is workspace-relative.
    Move { to: String, overwrite: bool },
}

impl MutationPlan {
    /// True when the plan changes nothing.
    pub fn is_empty(&self) -> bool {
        self.edits.is_empty()
    }

    /// Every path the plan touches, in stable order.
    pub fn touched_paths(&self) -> Vec<&String> {
        self.contents.keys().collect()
    }
}
