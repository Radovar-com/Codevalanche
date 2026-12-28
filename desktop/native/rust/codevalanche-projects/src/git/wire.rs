//! The Git views expose exactly the fields serialized here. Borrow names and
//! paths from Git output until the response is built.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoggedCommit<'a> {
    pub sha: Option<&'a str>,
    pub created_at: Option<&'a str>,
    pub author: Option<&'a str>,
    pub subject: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLineTotals {
    pub path: String,
    pub origin_path: Option<String>,
    pub added: Option<u64>,
    pub deleted: Option<u64>,
    pub binary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFiles {
    pub files: Vec<FileLineTotals>,
    pub files_changed: usize,
    pub lines_added: u64,
    pub lines_deleted: u64,
    pub binary_files: usize,
    pub renamed_files: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedReference<'a> {
    pub ref_name: &'a str,
    pub short_name: &'a str,
    pub scope: &'a str,
    pub object_name: &'a str,
    pub object_type: &'a str,
    pub upstream: Option<&'a str>,
    pub is_head: bool,
    pub committer_date_iso: Option<&'a str>,
    pub subject: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchText {
    pub patch: String,
    pub binary: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedPath {
    pub path: String,
    pub index_status: String,
    pub worktree_status: String,
    pub renamed_from: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning<'a> {
    pub code: &'a str,
    pub cleanup_command: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedTotals {
    pub staged: ChangedFiles,
    pub unstaged: ChangedFiles,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeStatus<'a> {
    pub repository_root: String,
    pub tracked_app_state_warning: Option<Warning<'a>>,
    pub head_sha: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub staged: Vec<ChangedPath>,
    pub unstaged: Vec<ChangedPath>,
    pub untracked: Vec<ChangedPath>,
    pub status_token: String,
    pub diff_totals: Option<StagedTotals>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedCount {
    pub ok: bool,
    pub changed_file_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHold<'a> {
    pub locked: bool,
    pub reason: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePrune<'a> {
    pub prunable: bool,
    pub reason: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree<'a> {
    pub path: &'a str,
    pub head_oid: Option<&'a str>,
    pub branch: Option<&'a str>,
    pub detached: bool,
    pub bare: bool,
    pub locked: Option<WorktreeHold<'a>>,
    pub prunable: Option<WorktreePrune<'a>>,
}

#[derive(Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum BranchOrigin {
    Local,
    Remote,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityBranch {
    pub name: String,
    pub kind: BranchOrigin,
    pub current: bool,
    pub upstream: Option<String>,
    pub worktree_path: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryOverview {
    pub initialized: bool,
    pub repository_root: Option<String>,
    pub head_sha: Option<String>,
    pub current_branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    pub staged: usize,
    pub unstaged: usize,
    pub untracked: usize,
    pub conflicted: usize,
    pub dirty: bool,
    pub default_branch: Option<String>,
    pub remotes: Vec<String>,
    pub branches: Vec<ActivityBranch>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRemote {
    pub name_with_owner: String,
    pub url: String,
}

/// What Activity shows before it reads the branches. A missing number means
/// that Git could not tell, never zero.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySummary {
    pub generated_at: String,
    pub is_git_repo: bool,
    pub repository_root: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub changed_file_count: usize,
    pub repository: Option<ActivityRemote>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes<'a> {
    pub ok: bool,
    pub changes: TreeStatus<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HunkSummary<'a> {
    pub index: usize,
    pub header: &'a str,
    pub added: u64,
    pub deleted: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffControl<'a> {
    pub label: &'a str,
    pub pressed: bool,
    pub next_override_param: &'a str,
    pub override_notice: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffWhitespace<'a> {
    pub ignore_whitespace: bool,
    pub source: &'a str,
    pub persisted_default: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePatchView<'a> {
    pub patch: &'a str,
    pub whitespace: DiffWhitespace<'a>,
    pub whitespace_control: DiffControl<'a>,
    pub binary: bool,
    pub hunks_shown: bool,
    pub hunks: Vec<HunkSummary<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffReply<'a> {
    pub ok: bool,
    pub diff: FilePatchView<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedCommit<'a> {
    pub sha: String,
    pub message: &'a str,
    pub committed_paths: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitReply<'a> {
    pub ok: bool,
    pub commit: SavedCommit<'a>,
    pub changes: TreeStatus<'a>,
}

/// How far a Git action got. A commit stays reported when the push after it fails.
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferPhase {
    Validating,
    Initializing,
    CreatingBranch,
    CheckingOut,
    Fetching,
    Pulling,
    Committing,
    Committed,
    Pushing,
    Refreshing,
    Complete,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferStep {
    pub phase: TransferPhase,
    pub message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityPush<'a> {
    pub remote: &'a str,
    pub branch: &'a str,
    pub lease: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityResult<'a> {
    pub ok: bool,
    pub code: &'a str,
    pub message: String,
    pub state: Value,
    pub progress: Value,
    pub detail: Value,
    pub failure: Value,
    pub push: Value,
    pub created_branch: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityReply<'a> {
    pub ok: bool,
    pub result: ActivityResult<'a>,
}
