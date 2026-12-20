//! 1.1.73.6 (retest 23 Nov): an agent's own copy has no installed packages
//! (`node_modules` is never in Git), so a task could not run its tests there.
//!
//! The copy gets the repository's packages through ONE link placed next to
//! it, in the folder that holds the project's copies, never inside the copy:
//! removing a copy (`git worktree remove`) never reaches the link or what it
//! points to, and Node finds packages by walking up from the copy. The copy
//! inventory skips links (`is_symlink`), so the link is never listed or removed
//! as a copy. A folder that already has packages, or a link to another
//! repository's packages, is left as it is.

use std::path::Path;

/// Links `<copy's folder>/node_modules` to `<repository>/node_modules`.
/// `true` when the copy can now find the repository's packages.
pub(super) fn share_packages(copy: &Path, repository: &Path) -> bool {
    let source = repository.join("node_modules");
    if !source.is_dir() || copy.join("node_modules").exists() {
        return false;
    }
    let Some(parent) = copy.parent() else { return false };
    let link = parent.join("node_modules");
    if link.symlink_metadata().is_ok() {
        // Already there: only ours when it points at this repository's packages.
        return same_folder(&link, &source);
    }
    make_link(&link, &source) && same_folder(&link, &source)
}

fn same_folder(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

#[cfg(windows)]
fn make_link(link: &Path, target: &Path) -> bool {
    use codevalanche_process_supervisor::windows_process::{spawn_hidden, windows_command_prompt};
    use std::process::Stdio;

    // A junction needs no administrator rights or developer mode.
    let Ok(mut command) = windows_command_prompt() else { return false };
    command
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    spawn_hidden(&mut command)
        .and_then(|mut child| child.wait())
        .is_ok_and(|s| s.success())
}

#[cfg(not(windows))]
fn make_link(link: &Path, target: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(test)]
mod tests {
    use super::share_packages;

    #[test]
    fn a_copy_finds_the_repositorys_packages_through_a_link_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("Creator").join("Creator");
        std::fs::create_dir_all(repo.join("node_modules").join("left-pad")).unwrap();
        std::fs::write(repo.join("node_modules").join("left-pad").join("index.js"), "x").unwrap();
        let copies = dir.path().join("worktrees").join("p1");
        let copy = copies.join("a1");
        std::fs::create_dir_all(&copy).unwrap();

        assert!(share_packages(&copy, &repo));
        assert!(copies.join("node_modules").join("left-pad").join("index.js").is_file(), "found walking up from the copy");
        assert!(!copy.join("node_modules").exists(), "nothing is placed inside the copy");
        // A second copy of the same repository reuses the link.
        let second = copies.join("a2");
        std::fs::create_dir_all(&second).unwrap();
        assert!(share_packages(&second, &repo));

        // Removing a copy never reaches the repository's packages.
        std::fs::remove_dir_all(&copy).unwrap();
        assert!(repo.join("node_modules").join("left-pad").join("index.js").is_file());
        // Removing the link itself leaves them too.
        std::fs::remove_dir_all(copies.join("node_modules")).ok();
        std::fs::remove_dir(copies.join("node_modules")).ok();
        assert!(repo.join("node_modules").join("left-pad").join("index.js").is_file(), "the packages stay");
    }

    #[test]
    fn a_copy_with_packages_or_another_repositorys_link_is_left_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let (one, two) = (dir.path().join("one"), dir.path().join("two"));
        for repo in [&one, &two] {
            std::fs::create_dir_all(repo.join("node_modules")).unwrap();
        }
        let copies = dir.path().join("worktrees");
        let (a, b) = (copies.join("a"), copies.join("b"));
        std::fs::create_dir_all(a.join("node_modules")).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        assert!(!share_packages(&a, &one), "a copy that has its own packages keeps them");
        assert!(share_packages(&b, &one));
        assert!(!share_packages(&b, &two), "the link of another repository is not replaced");
        let without = dir.path().join("none");
        std::fs::create_dir_all(&without).unwrap();
        assert!(!share_packages(&copies.join("c"), &without), "a repository without packages gets no link");
    }
}
