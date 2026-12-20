//! Which directories the HOST accepts as a workspace root.
//!
//! ## What was broken
//!
//! `AUDIT-API-SURFACE-20260902` §4, HIGH: `pty.plan` took `workspaceRoot`
//! straight off the request and
//! [`canonicalize_workspace_root`](super::pty_plan::canonicalize_workspace_root)
//! only asked whether it was absolute. Everything downstream — the cwd
//! containment check, the transcript header, the environment gate — was then
//! computed relative to a root the CALLER chose. `{"workspaceRoot":"C:\\"}`
//! produced an allowed plan rooted at the drive, so "contained inside the
//! workspace" meant "contained inside the disk".
//!
//! Containment is only worth anything if the container is not the caller's to
//! pick. This module is the answer to "which containers exist", and it is
//! deliberately the ONLY answer: `pty_plan` is handed a predicate, never a
//! path from a request.
//!
//! ## What counts as admitted, and why each source is trustworthy
//!
//! 1. **The workspace storage root.** `<userData>/.creator-workspaces`, or the
//!    operator override, resolved by
//!    [`crate::sidecar::resolve_workspace_storage_root`] — the SAME function
//!    that tells the sidecar where to keep them. Every internally-stored
//!    workspace lives under it, and the shell created it.
//! 2. **The durable external pointers.** A workspace whose project folder lives
//!    elsewhere records it at
//!    `<storage root>/<tenant>/<workspace id>/.creator/workspace-root.json`
//!    (`workspaceExternalMetadataSidecar.ts`, `schemaVersion: 2`). That file was
//!    written by the product when the user adopted the folder, so it is
//!    evidence of a past admission and survives a relaunch — without it every
//!    terminal in an external project would break until the folder was picked
//!    again, which is a worse defect than the one being fixed.
//! 3. **This session's picker selections.** A path the HOST's own folder dialog
//!    returned. `workspace_selection` never takes a path from the renderer, so
//!    a selection is by construction a directory the user chose in an OS
//!    dialog.
//!
//! Nothing else is admitted. Not the home directory, not the profile, not a
//! drive root, not `%TEMP%`, and not a path that merely exists.
//!
//! ## Links are resolved before the decision
//!
//! Admission compares the REAL location, because this repository is full of
//! junctions and a directory that looks nested while pointing at another volume
//! would otherwise pass. The same discipline `pty_plan` already applies to a
//! cwd, now applied to the root it is measured against.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Tenant directories scanned under the storage root. Real installs have one
/// (`local`); the bound exists so a hostile or corrupt profile cannot turn an
/// admission check into an unbounded walk.
const MAX_TENANTS: usize = 64;
/// Workspace directories scanned per tenant.
const MAX_WORKSPACES_PER_TENANT: usize = 4_096;
/// `workspace-root.json` is a four-field document.
const MAX_POINTER_BYTES: u64 = 64 * 1024;

/// The set of directories a workspace root may be.
pub struct WorkspaceRootRegistry {
    storage_root: PathBuf,
    /// Canonical paths this session's OS folder dialog returned.
    picked: Mutex<Vec<PathBuf>>,
}

impl WorkspaceRootRegistry {
    pub fn new(storage_root: PathBuf) -> Self {
        Self {
            storage_root,
            picked: Mutex::new(Vec::new()),
        }
    }

    /// A registry that admits nothing but the storage root it was given.
    /// Used by headless configurations, where there is no picker.
    pub fn for_storage_root(storage_root: impl Into<PathBuf>) -> Self {
        Self::new(storage_root.into())
    }

    pub fn storage_root(&self) -> &Path {
        &self.storage_root
    }

    /// Record a directory the HOST's own dialog returned.
    ///
    /// Called from [`super::workspace_selection`] on every successful pick. It
    /// takes an already-canonicalised path because that authority canonicalises
    /// and existence-checks the selection before returning it.
    pub fn admit_picked(&self, selected: &Path) {
        let resolved = real_path(selected);
        let mut picked = self
            .picked
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !picked.iter().any(|known| known == &resolved) {
            picked.push(resolved);
        }
    }

    /// Whether `candidate` is a directory this host admitted as a workspace
    /// root, comparing real (link-resolved) locations.
    pub fn is_admitted(&self, candidate: &Path) -> bool {
        let candidate = real_path(candidate);
        // The storage root itself is not a workspace; only what is inside it is.
        let storage_root = real_path(&self.storage_root);
        if is_inside(&storage_root, &candidate) {
            return true;
        }
        {
            let picked = self
                .picked
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if picked
                .iter()
                .any(|known| known == &candidate || is_inside(known, &candidate))
            {
                return true;
            }
        }
        self.durable_external_roots()
            .into_iter()
            .any(|known| known == candidate || is_inside(&known, &candidate))
    }

    /// The external project folders the product has durably recorded.
    ///
    /// Read on demand rather than cached: an admission decision must reflect a
    /// folder the user adopted a second ago, and the walk is bounded to two
    /// levels and a handful of small files. It never follows a link out of the
    /// storage root to find the POINTER; the pointed-to root is of course
    /// outside, which is the entire purpose of the file.
    fn durable_external_roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        let Ok(tenants) = std::fs::read_dir(&self.storage_root) else {
            return roots;
        };
        for tenant in tenants.flatten().take(MAX_TENANTS) {
            if !tenant.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let Ok(workspaces) = std::fs::read_dir(tenant.path()) else {
                continue;
            };
            for workspace in workspaces.flatten().take(MAX_WORKSPACES_PER_TENANT) {
                if !workspace.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                if let Some(root) = read_external_pointer(&workspace.path(), &self.storage_root) {
                    roots.push(root);
                }
            }
        }
        roots
    }
}

/// `<workspace dir>/.creator/workspace-root.json` → its `rootDir`, real path,
/// but only for a pointer the product itself wrote for an adopted folder.
///
/// Security review 1.1.17, finding 3: the pointer sits inside the storage
/// root, where an internally stored workspace IS the project folder, so a
/// repository or a tool could drop `{"rootDir":"C:\\"}` there and widen the
/// allowlist to the whole disk. A pointer now counts only when its recorded
/// folder identity (device, inode, creation time) matches the folder on disk
/// and a registry manifest names the same root
/// ([`codevalanche_projects::registry::trusted_external_root`]); and never for
/// a drive root, the home folder, or anything containing the storage root.
fn read_external_pointer(workspace_dir: &Path, storage_root: &Path) -> Option<PathBuf> {
    let pointer = workspace_dir.join(".creator").join("workspace-root.json");
    let metadata = std::fs::metadata(&pointer).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_POINTER_BYTES {
        return None;
    }
    let root = real_path(&codevalanche_projects::registry::trusted_external_root(workspace_dir)?);
    (!is_too_broad_for_a_workspace(&root, storage_root)).then_some(root)
}

/// A drive or filesystem root, the user's home folder, or any folder that
/// contains the storage root (and so the profile) is never a project folder.
fn is_too_broad_for_a_workspace(root: &Path, storage_root: &Path) -> bool {
    if root.parent().is_none() {
        return true;
    }
    let home = std::env::var_os(codevalanche_platform::HOME_KEY)
        .map(PathBuf::from)
        .map(|home| real_path(&home));
    if home.is_some_and(|home| same_path(&home, root)) {
        return true;
    }
    let storage_root = real_path(storage_root);
    same_path(&storage_root, root) || is_inside(root, &storage_root)
}

pub(crate) fn same_path(left: &Path, right: &Path) -> bool {
    normalize_for_compare(left) == normalize_for_compare(right)
}

/// Resolve links and junctions, falling back to the lexical path when the
/// directory does not exist (a path that is not there cannot be laundered
/// through a link either).
fn real_path(target: &Path) -> PathBuf {
    dunce::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
}

/// True when `candidate` is genuinely below `root`. NOT true when they are
/// equal: a storage root is a container of workspaces, not a workspace.
///
/// Windows paths are case-insensitive and accept either slash; elsewhere the
/// filesystem is (usually) case-sensitive, so a sibling folder that differs
/// only in case must NOT count as inside (security review 1.1.17, finding 8).
pub(crate) fn is_inside(root: &Path, candidate: &Path) -> bool {
    if !cfg!(windows) {
        // Component-wise and case-sensitive.
        return !root.as_os_str().is_empty()
            && candidate.starts_with(root)
            && candidate.components().count() > root.components().count();
    }
    let root = normalize_for_compare(root);
    let candidate = normalize_for_compare(candidate);
    if root.is_empty() {
        return false;
    }
    candidate
        .strip_prefix(&root)
        .is_some_and(|rest| rest.starts_with('\\'))
}

fn normalize_for_compare(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.replace('/', "\\").trim_end_matches('\\').to_lowercase()
    } else {
        let trimmed = text.trim_end_matches('/');
        if trimmed.is_empty() { "/".to_owned() } else { trimmed.to_owned() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// Writes the pointer the way the product does: schema 2, the folder's
    /// real identity, and a registry manifest naming the same root.
    fn write_pointer(workspace_dir: &Path, root: &Path) {
        let identity = codevalanche_projects::registry::capture_folder_identity(root)
            .expect("folder identity");
        write_pointer_with(workspace_dir, root, identity);
    }

    fn write_pointer_with(workspace_dir: &Path, root: &Path, identity: serde_json::Value) {
        let metadata = workspace_dir.join(".creator");
        std::fs::create_dir_all(&metadata).expect("metadata dir");
        std::fs::write(
            metadata.join("workspace-root.json"),
            serde_json::json!({
                "schemaVersion": 2,
                "rootDir": root.to_string_lossy(),
                "rootIdentity": identity,
            })
            .to_string(),
        )
        .expect("pointer");
        std::fs::write(
            metadata.join("workspace.json"),
            serde_json::json!({ "rootDir": root.to_string_lossy() }).to_string(),
        )
        .expect("manifest");
    }

    /// Security review 1.1.17, finding 3: a pointer dropped by repository
    /// content or a tool (it cannot know the folder's real identity), or one
    /// naming a drive root or home, admits nothing.
    #[test]
    fn a_forged_or_too_broad_pointer_admits_nothing() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        let project = tempdir().expect("project");

        // Forged: plausible-looking identity that is not the folder's.
        let forged = storage.join("local").join("ws_forged");
        std::fs::create_dir_all(&forged).expect("workspace");
        let mut identity = codevalanche_projects::registry::capture_folder_identity(project.path())
            .expect("identity");
        identity["inode"] = serde_json::json!("12345");
        identity["birthtimeMs"] = serde_json::json!(1);
        write_pointer_with(&forged, project.path(), identity);

        // No identity at all (the review's exact example shape).
        let bare = storage.join("local").join("ws_bare");
        std::fs::create_dir_all(bare.join(".creator")).expect("workspace");
        std::fs::write(
            bare.join(".creator").join("workspace-root.json"),
            serde_json::json!({ "rootDir": project.path().to_string_lossy() }).to_string(),
        )
        .expect("pointer");

        // A genuine pointer to the filesystem root is still refused.
        let broad = storage.join("local").join("ws_root");
        std::fs::create_dir_all(&broad).expect("workspace");
        let fs_root = project.path().ancestors().last().expect("root").to_path_buf();
        write_pointer(&broad, &fs_root);

        let registry = WorkspaceRootRegistry::new(storage);
        assert!(registry.durable_external_roots().is_empty());
        assert!(!registry.is_admitted(project.path()));
        assert!(!registry.is_admitted(&fs_root.join("anything")));
    }

    /// THE DEFECT, CLOSED. Every one of these produced an ALLOWED plan before,
    /// with cwd containment measured against the caller's own choice.
    #[test]
    fn a_caller_named_root_outside_the_product_is_not_admitted() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        std::fs::create_dir_all(&storage).expect("storage");
        let registry = WorkspaceRootRegistry::new(storage.clone());

        for hostile in [
            PathBuf::from("C:\\"),
            PathBuf::from("C:\\Windows"),
            PathBuf::from("C:\\Users"),
            profile.path().to_path_buf(),
            profile.path().join("elsewhere"),
            // The storage root itself is a CONTAINER of workspaces, never one.
            storage.clone(),
        ] {
            assert!(
                !registry.is_admitted(&hostile),
                "{} was admitted as a workspace root",
                hostile.display()
            );
        }
    }

    #[test]
    fn a_workspace_stored_inside_the_product_is_admitted() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        let workspace = storage.join("local").join("ws_1");
        std::fs::create_dir_all(&workspace).expect("workspace");
        let registry = WorkspaceRootRegistry::new(storage);

        assert!(registry.is_admitted(&workspace));
        // And a directory inside it, which is what a nested project root is.
        let nested = workspace.join("packages").join("app");
        std::fs::create_dir_all(&nested).expect("nested");
        assert!(registry.is_admitted(&nested));
    }

    /// Continuity across launches. Without this every terminal in an adopted
    /// external folder would break until the folder was picked again — a worse
    /// defect than the one being fixed.
    #[test]
    fn an_externally_adopted_project_is_admitted_from_its_durable_pointer() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        let workspace = storage.join("local").join("ws_external");
        std::fs::create_dir_all(&workspace).expect("workspace");
        let project = tempdir().expect("project");
        write_pointer(&workspace, project.path());

        let registry = WorkspaceRootRegistry::new(storage);
        assert!(registry.is_admitted(project.path()));
        let nested = project.path().join("src");
        std::fs::create_dir_all(&nested).expect("nested");
        assert!(registry.is_admitted(&nested));
        // A sibling of the adopted project is NOT admitted by association.
        let sibling = project.path().parent().map(|parent| parent.join("other"));
        if let Some(sibling) = sibling {
            assert!(!registry.is_admitted(&sibling));
        }
    }

    #[test]
    fn a_malformed_or_relative_pointer_admits_nothing() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        let workspace = storage.join("local").join("ws_broken");
        let metadata = workspace.join(".creator");
        std::fs::create_dir_all(&metadata).expect("metadata");
        let registry = WorkspaceRootRegistry::new(storage);

        for body in [
            "{not json",
            r#"{"schemaVersion":2}"#,
            r#"{"schemaVersion":2,"rootDir":""}"#,
            r#"{"schemaVersion":2,"rootDir":"relative\\path"}"#,
            r#"{"schemaVersion":2,"rootDir":123}"#,
        ] {
            std::fs::write(metadata.join("workspace-root.json"), body).expect("pointer");
            assert!(
                registry.durable_external_roots().is_empty(),
                "admitted something from {body}"
            );
        }
    }

    #[test]
    fn a_folder_the_host_dialog_returned_is_admitted_for_this_session() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        std::fs::create_dir_all(&storage).expect("storage");
        let picked = tempdir().expect("picked");
        let registry = WorkspaceRootRegistry::new(storage);

        assert!(!registry.is_admitted(picked.path()));
        registry.admit_picked(picked.path());
        assert!(registry.is_admitted(picked.path()));
        // Recording the same selection twice does not grow the list.
        registry.admit_picked(picked.path());
        assert_eq!(
            registry
                .picked
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .len(),
            1
        );
    }

    /// A junction is the whole reason admission resolves links first: a
    /// directory nested under an admitted root that actually points elsewhere
    /// must not carry the admission with it.
    #[cfg(windows)]
    #[test]
    fn a_junction_out_of_an_admitted_tree_is_not_admitted() {
        let profile = tempdir().expect("tempdir");
        let storage = profile.path().join(".creator-workspaces");
        let workspace = storage.join("local").join("ws_1");
        std::fs::create_dir_all(&workspace).expect("workspace");
        let outside = tempdir().expect("outside");
        let link = workspace.join("escape");
        let made = std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &outside.path().to_string_lossy(),
            ])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false);
        if !made {
            // Junction creation is unavailable on this host; the lexical rules
            // are covered by the other tests.
            return;
        }
        let registry = WorkspaceRootRegistry::new(storage);
        assert!(
            !registry.is_admitted(&link),
            "a junction pointing out of the product tree carried its admission"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_a_sibling_differing_only_in_case_is_not_inside() {
        // Security review 1.1.17, finding 8.
        assert!(is_inside(Path::new("/work/app"), Path::new("/work/app/src")));
        assert!(!is_inside(Path::new("/work/app"), Path::new("/work/App/src")));
        assert!(!is_inside(Path::new("/work/app"), Path::new("/work/appx")));
        assert!(is_inside(Path::new("/"), Path::new("/work")));
    }

    #[cfg(windows)]
    #[test]
    fn containment_is_case_and_separator_insensitive_but_not_prefix_sloppy() {
        assert!(is_inside(
            Path::new("C:\\Work\\App"),
            Path::new("c:/work/app/src")
        ));
        assert!(!is_inside(Path::new("C:\\Work\\App"), Path::new("C:\\Work\\App")));
        // The classic sibling-prefix mistake: `C:\WorkApp` is not inside `C:\Work`.
        assert!(!is_inside(Path::new("C:\\Work"), Path::new("C:\\WorkApp")));
        assert!(!is_inside(Path::new(""), Path::new("C:\\anything")));
    }
}
