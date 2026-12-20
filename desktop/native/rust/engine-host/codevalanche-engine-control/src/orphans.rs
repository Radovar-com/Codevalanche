//! Orphaned model-directory custody — WO-LOCAL-RUNTIME-BUS, Rust deepening.
//!
//! Under the Rust-writer law, DESTRUCTIVE store mutations belong to this
//! binary. The former TypeScript walker is retired; this module is the sole
//! implementation behind both product listing and reclaim:
//!
//!   - The exclusion rule is STRUCTURAL, not a denylist of names: dot-prefixed
//!     directories are the store's own bookkeeping (`.staging`, `.locks`, and
//!     whatever is added next), and the two non-dot store-owned directories
//!     are excluded by their CONTRACT constants from the registry module —
//!     this module asks the contract rather than maintaining a second
//!     spelling. (The TS history is the warning: a `new Set([".staging"])`
//!     denylist offered `.locks` for deletion one wave, then `blobs` and
//!     `installations` the next.)
//!   - The CLAIMED set — the compiled catalog ids — is TypeScript's knowledge,
//!     so it arrives as input (`known_ids`); this binary must not embed the
//!     catalog and silently drift from the one the product actually compiled.
//!   - Links are NEVER followed. On Windows a junction is reported as a
//!     symlink by the directory entry, and both the listing and the size walk
//!     stop at one. That is not tidiness: a walk that follows a junction
//!     MEASURES whatever it points at, and a recursive remove DELETES it —
//!     which is how reclaiming a model folder turns into destroying the
//!     directory it happened to link to.
//!   - Reclaim RE-DERIVES the orphan set at deletion time and matches the
//!     caller's name against it rather than sanitising it: a traversal string
//!     is not a member of the set, so it is refused by the same check, for
//!     the same reason, with no separate path-safety rule to keep in sync.
//!
//! The product invokes this binary's one-shot mode, exactly the custody pattern
//! the downloader satellite established.

use std::fs;
use std::path::Path;

use serde_json::{json, Value};

use crate::registry::{RegistryRefusal, BLOBS_DIR, INSTALLATIONS_DIR};

/// One unclaimed model directory: its name and its recursive byte total.
pub struct OrphanedDirectory {
    pub directory_name: String,
    pub size_bytes: u64,
}

impl OrphanedDirectory {
    /// The wire shape the TS caller renders: `{directoryName, sizeBytes}`.
    pub fn to_json(&self) -> Value {
        json!({
            "directoryName": self.directory_name,
            "sizeBytes": self.size_bytes,
        })
    }
}

/// Mirrors `isCodevalancheManagedLocalEngineBookkeepingDirectory`: dot-prefix is
/// the structural rule, and the two registry-owned directories are named by
/// their contract constants, never respelled here.
fn is_bookkeeping_directory(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    name == INSTALLATIONS_DIR || name == BLOBS_DIR
}

/// Recursive byte total that never follows a link, mirroring
/// `measureCodevalancheManagedLocalEngineDirectoryBytes`: symlink/junction entries
/// are skipped ENTIRELY (`entry.file_type()` has lstat semantics — it never
/// follows), directories recurse, and files are re-stat'ed without following
/// before their size counts. A subtree that cannot be read contributes what
/// it could prove and nothing invented; no safety property depends on the
/// number, only the user's ordering does.
fn measure_directory_bytes(directory: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(directory) else {
        return 0;
    };
    let mut total: u64 = 0;
    for entry in entries.filter_map(|entry| entry.ok()) {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let entry_path = entry.path();
        if file_type.is_dir() {
            total = total.saturating_add(measure_directory_bytes(&entry_path));
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        if let Ok(metadata) = fs::symlink_metadata(&entry_path) {
            if metadata.is_file() {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    total
}

/// Every unclaimed model directory under the store root, largest first — the
/// order a user reclaiming disk space reads in. Mirrors
/// `listCodevalancheManagedLocalEngineOrphanedModelDirectories`:
///
///   - a store root that does not exist yet is an EMPTY list, not an error
///     (a fresh install has nothing to reclaim and must not surface a failure
///     for it);
///   - only real directories qualify — files and symlinked/junctioned entries
///     are skipped entirely;
///   - names in `known_ids` (the compiled catalog's claim set, supplied by
///     the caller) and bookkeeping directories are excluded.
///
/// The sort is stable on equal sizes, preserving directory order — the same
/// tie behavior as the TS stable sort.
pub fn orphans_list(store_root: &Path, known_ids: &[String]) -> Vec<OrphanedDirectory> {
    let Ok(entries) = fs::read_dir(store_root) else {
        return Vec::new();
    };
    let mut orphans: Vec<OrphanedDirectory> = Vec::new();
    for entry in entries.filter_map(|entry| entry.ok()) {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if known_ids.iter().any(|id| id == &name) {
            continue;
        }
        if is_bookkeeping_directory(&name) {
            continue;
        }
        let size_bytes = measure_directory_bytes(&entry.path());
        orphans.push(OrphanedDirectory { directory_name: name, size_bytes });
    }
    orphans.sort_by_key(|orphan| std::cmp::Reverse(orphan.size_bytes));
    orphans
}

/// Reclaims ONE unclaimed model directory and answers with the bytes freed,
/// mirroring `deleteCodevalancheManagedLocalEngineOrphanedModelDirectory`.
///
/// The orphan set is RE-DERIVED here rather than trusted from the caller: the
/// name it passes came from a listing it may have rendered minutes ago, and
/// in between a Codevalanche update can have re-adopted that id into the catalog —
/// re-deriving is what makes "unclaimed" true at the moment of DELETION
/// instead of at the moment of display. The membership check IS the
/// traversal defense: `../engine.lock` is not a member of the derived set, so
/// it is refused by the same clause as a stale name.
///
/// Before removal the target is re-stat'ed as a REAL directory (lstat
/// semantics, so a junction swapped in since the listing reads as a symlink
/// and refuses) — the TOCTOU backstop the TS delete performs inside its
/// queued critical section. A target that vanished between the listing and
/// the removal is force semantics, exactly the TS `rm({force: true})`.
pub fn orphans_reclaim(
    store_root: &Path,
    known_ids: &[String],
    directory_name: &str,
) -> Result<u64, RegistryRefusal> {
    let directory_name = directory_name.trim();
    let Some(orphan) = orphans_list(store_root, known_ids)
        .into_iter()
        .find(|candidate| candidate.directory_name == directory_name)
    else {
        return Err(not_unclaimed_refusal());
    };
    let target = store_root.join(&orphan.directory_name);
    let is_real_directory = fs::symlink_metadata(&target)
        .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        .unwrap_or(false);
    if !is_real_directory {
        return Err(not_unclaimed_refusal());
    }
    // Acquire an exclusive artifact lock on the directory so an active engine
    // holding a shared lock (or an in-progress import/removal) is never deleted
    // out from under it.
    let lock_probe = target.join("model.json");
    let lease = codevalanche_engine_control::artifact_lease::lock_model_artifact(store_root, &lock_probe, false)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::WouldBlock {
                RegistryRefusal {
                    http_status: 409,
                    code: "orphan_model_busy",
                    message: "That model folder is currently in use; unload it before reclaiming."
                        .to_string(),
                }
            } else {
                RegistryRefusal {
                    http_status: 500,
                    code: "orphans_remove_failed",
                    message: format!("locking {}: {error}", target.display()),
                }
            }
        })?;
    let outcome = match fs::remove_dir_all(&target) {
        Ok(()) => Ok(orphan.size_bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(orphan.size_bytes),
        Err(error) => Err(RegistryRefusal {
            http_status: 500,
            code: "orphans_remove_failed",
            message: format!("removing {}: {error}", target.display()),
        }),
    };
    drop(lease);
    if outcome.is_ok() {
        codevalanche_engine_control::artifact_lease::remove_model_lock(store_root, &lock_probe);
    }
    outcome
}

/// The exact user-facing sentence the TS store throws, behind a typed code.
fn not_unclaimed_refusal() -> RegistryRefusal {
    RegistryRefusal {
        http_status: 404,
        code: "orphans_not_unclaimed",
        message: "That folder is not an unclaimed Codevalanche model download.".to_string(),
    }
}

// -------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_store(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "cec-orphans-{label}-{}-{}",
            std::process::id(),
            crate::now_ms().unwrap()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn known(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn listing_excludes_bookkeeping_and_known_ids_and_sorts_largest_first() {
        let store = temp_store("list");
        // Bookkeeping: the structural dot rule plus the contract constants.
        fs::create_dir_all(store.join(".staging")).unwrap();
        fs::create_dir_all(store.join(".locks")).unwrap();
        fs::create_dir_all(store.join(INSTALLATIONS_DIR)).unwrap();
        fs::create_dir_all(store.join(BLOBS_DIR)).unwrap();
        // Claimed: a catalog id supplied by the caller.
        let claimed = store.join("codevalanche-local-claimed");
        fs::create_dir_all(&claimed).unwrap();
        fs::write(claimed.join("model.gguf"), vec![0u8; 10]).unwrap();
        // A plain file at the root is never a directory orphan.
        fs::write(store.join("stray-file.bin"), b"x").unwrap();
        // Two orphans of different sizes, one with a nested tree.
        let small = store.join("orphan-small");
        fs::create_dir_all(small.join("nested")).unwrap();
        fs::write(small.join("nested").join("part.bin"), vec![0u8; 100]).unwrap();
        let large = store.join("orphan-large");
        fs::create_dir_all(&large).unwrap();
        fs::write(large.join("weights.gguf"), vec![0u8; 4096]).unwrap();

        let orphans = orphans_list(&store, &known(&["codevalanche-local-claimed"]));
        let names: Vec<&str> = orphans.iter().map(|o| o.directory_name.as_str()).collect();
        assert_eq!(names, vec!["orphan-large", "orphan-small"]);
        assert_eq!(orphans[0].size_bytes, 4096);
        assert_eq!(orphans[1].size_bytes, 100);

        // Without the claim, the claimed directory is an orphan like any other
        // — proof the exclusion is the caller's input, not an embedded list.
        let unclaimed = orphans_list(&store, &known(&[]));
        assert!(unclaimed.iter().any(|o| o.directory_name == "codevalanche-local-claimed"));

        // A store root that does not exist yet is an empty list, not an error.
        assert!(orphans_list(&store.join("absent"), &known(&[])).is_empty());

        fs::remove_dir_all(&store).unwrap();
    }

    /// Junction safety, both clauses: a symlinked directory at the store root
    /// is never LISTED (so never reclaimable), and a symlink inside an orphan
    /// is never MEASURED (and removal of the orphan leaves the link target's
    /// bytes alone — `remove_dir_all` deletes the link, not through it).
    ///
    /// `symlink_dir` needs Developer Mode or elevation on Windows; if this
    /// machine grants neither, the test cannot manufacture its fixture and
    /// says so instead of passing vacuously.
    #[cfg(windows)]
    #[test]
    fn junctions_are_never_listed_never_measured_and_never_followed_by_reclaim() {
        let store = temp_store("junction");
        let outside = temp_store("junction-outside");
        fs::write(outside.join("big.bin"), vec![0u8; 1_000_000]).unwrap();

        if let Err(error) = std::os::windows::fs::symlink_dir(&outside, store.join("linked-orphan")) {
            // ERROR_PRIVILEGE_NOT_HELD (1314): no Developer Mode, no elevation.
            assert_eq!(
                error.raw_os_error(),
                Some(1314),
                "symlink_dir failed for an unexpected reason: {error}"
            );
            println!("skipping: symlink_dir needs elevation on this machine ({error})");
            fs::remove_dir_all(&store).unwrap();
            fs::remove_dir_all(&outside).unwrap();
            return;
        }
        let with_link = store.join("orphan-with-link");
        fs::create_dir_all(&with_link).unwrap();
        fs::write(with_link.join("own.bin"), vec![0u8; 7]).unwrap();
        std::os::windows::fs::symlink_dir(&outside, with_link.join("linked-child")).unwrap();

        let orphans = orphans_list(&store, &known(&[]));
        // The symlinked entry at the root is skipped entirely.
        assert!(!orphans.iter().any(|o| o.directory_name == "linked-orphan"));
        // The orphan's size is its OWN bytes; the linked megabyte never counts.
        let measured = orphans.iter().find(|o| o.directory_name == "orphan-with-link").unwrap();
        assert_eq!(measured.size_bytes, 7);

        // Reclaiming the symlink's name refuses: not a member of the set.
        let refused = orphans_reclaim(&store, &known(&[]), "linked-orphan").unwrap_err();
        assert_eq!(refused.code, "orphans_not_unclaimed");
        assert!(outside.join("big.bin").is_file(), "link target untouched by refusal");

        // Reclaiming the orphan that CONTAINS a link removes the link, not
        // what it points at.
        let reclaimed = orphans_reclaim(&store, &known(&[]), "orphan-with-link").unwrap();
        assert_eq!(reclaimed, 7);
        assert!(!with_link.exists());
        assert!(outside.join("big.bin").is_file(), "link target survives the reclaim");

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn reclaim_removes_the_orphan_and_reports_its_recursive_bytes() {
        let store = temp_store("reclaim");
        let orphan = store.join("stale-model");
        fs::create_dir_all(orphan.join("nested")).unwrap();
        fs::write(orphan.join("weights.gguf"), vec![0u8; 2048]).unwrap();
        fs::write(orphan.join("nested").join("receipt.json"), vec![0u8; 16]).unwrap();

        let reclaimed = orphans_reclaim(&store, &known(&[]), "stale-model").expect("reclaim succeeds");
        assert_eq!(reclaimed, 2064);
        assert!(!orphan.exists());

        fs::remove_dir_all(&store).unwrap();
    }

    #[test]
    fn reclaim_refuses_unknown_claimed_bookkeeping_and_traversal_names() {
        let store = temp_store("refuse");
        fs::create_dir_all(store.join(INSTALLATIONS_DIR)).unwrap();
        fs::create_dir_all(store.join(".locks")).unwrap();
        let claimed = store.join("codevalanche-local-claimed");
        fs::create_dir_all(&claimed).unwrap();
        fs::create_dir_all(store.join("real-orphan")).unwrap();
        // A sibling OUTSIDE the store, standing in for anything a traversal
        // string would try to reach.
        let sibling = store.parent().unwrap().join(format!(
            "cec-orphans-sibling-{}",
            std::process::id()
        ));
        fs::create_dir_all(&sibling).unwrap();
        let sibling_name = format!("../{}", sibling.file_name().unwrap().to_string_lossy());

        let known_ids = known(&["codevalanche-local-claimed"]);
        for name in [
            "absent-dir",
            "codevalanche-local-claimed",
            INSTALLATIONS_DIR,
            BLOBS_DIR,
            ".locks",
            "..",
            sibling_name.as_str(),
            "real-orphan/nested",
        ] {
            let refused = orphans_reclaim(&store, &known_ids, name).unwrap_err();
            assert_eq!(refused.code, "orphans_not_unclaimed", "name {name:?} must refuse");
        }
        // Nothing the refusals named was touched.
        assert!(claimed.exists());
        assert!(store.join(INSTALLATIONS_DIR).exists());
        assert!(store.join(".locks").exists());
        assert!(sibling.exists());
        // The real orphan is still reclaimable after all the refusals.
        orphans_reclaim(&store, &known_ids, "real-orphan").expect("real orphan reclaims");

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&sibling).unwrap();
    }

    #[test]
    fn reclaim_refuses_with_409_when_model_artifact_lock_is_held() {
        let store = temp_store("locked");
        let orphan = store.join("running-orphan");
        fs::create_dir_all(&orphan).unwrap();
        let weights = orphan.join("weights.gguf");
        fs::write(&weights, vec![0u8; 512]).unwrap();

        let held = codevalanche_engine_control::artifact_lease::lock_model_artifact(&store, &weights, true)
            .expect("shared lock simulating a running model");
        let refused = orphans_reclaim(&store, &known(&[]), "running-orphan")
            .expect_err("must refuse to delete a locked/running model directory");
        assert_eq!(refused.http_status, 409);
        assert_eq!(refused.code, "orphan_model_busy");
        assert!(weights.is_file(), "locked model weights must remain untouched");

        drop(held);
        let freed = orphans_reclaim(&store, &known(&[]), "running-orphan")
            .expect("unlocked orphan reclaims cleanly");
        assert_eq!(freed, 512);
        assert!(!orphan.exists());
        let _ = fs::remove_dir_all(&store);
    }
}
