//! Apply one fixed path exclusion to whole-tree Studio reads and staging. Every
//! caller-supplied pathname still goes through Git's literal pathspec mode.
use super::{run, Path, ProjectsError, ProjectsResult};

const PRIVATE: &str = ".creator/pagini";
pub(super) const INDEX_CHECK: &[&str] = &[
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "-z",
    "--",
    INCLUDE,
];
#[cfg(windows)]
const INCLUDE: &str = ":(top,icase,literal).creator/pagini";
#[cfg(not(windows))]
const INCLUDE: &str = ":(top,literal).creator/pagini";
#[cfg(windows)]
const EXCLUDE: [&str; 2] = [":(top,exclude,icase,glob)[.]creator/pagini", ":(top,exclude,icase,glob)[.]creator/pagini/**"];
#[cfg(not(windows))]
const EXCLUDE: [&str; 2] = [":(top,exclude,glob)[.]creator/pagini", ":(top,exclude,glob)[.]creator/pagini/**"];

/// The bracketed dot matches exactly one literal dot. Git consequently treats
/// these as filters instead of explicitly requested paths in an ignored .creator.
pub fn workspace_page_exclusion(args: &[&str]) -> Option<[&'static str; 2]> {
    matches!(
        args,
        [
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z"
        ] | ["diff", "--numstat", "-z"]
            | ["diff", "--cached", "--numstat", "-z"]
            | ["diff", "--find-renames", "--binary"]
            | ["diff", "--cached", "--find-renames", "--binary"]
            | ["diff", "--cached", "--find-renames"]
            | ["diff", "--cached", "--stat"]
            | ["add", "-A"]
    )
    .then_some(EXCLUDE)
}

pub(super) fn assert_index_safe(root: &Path) -> ProjectsResult<()> {
    let names = run(root, INDEX_CHECK)?;
    if names.is_empty() {
        return Ok(());
    }
    Err(ProjectsError::new(
        409,
        "private_page_staged",
        "Private project page data is staged. Review the Git index before committing.",
    ))
}

pub(super) fn is_private(path: &str) -> bool {
    #[cfg(windows)]
    let normalized = path.to_ascii_lowercase();
    #[cfg(windows)]
    let path = normalized.as_str();
    path == PRIVATE || path.starts_with(".creator/pagini/")
}
