//! Where a CLI started by the guardian may work.
use std::path::{Component, Path};

/// The CLI's working folder: the turn's root, a folder in an agent checkout
/// under the root's `.creator-worktrees/<agent>` (the older layout), or a
/// folder in the agent's own copy under the profile's
/// `worktrees/<project>/<agent>`
/// (`codevalanche_projects::git::owned_worktree_path`). A project that is a
/// subfolder of its repository works in that subfolder of the copy, in both
/// layouts. The app checks which agent owns the copy, and the exact folder,
/// before it launches; this keeps the two layouts apart from every other
/// folder. Both paths arrive canonical, so no `..` or link is left in them.
pub(super) fn working_folder(root: &Path, cwd: &Path, own_copies: Option<&Path>) -> bool {
    cwd == root
        || cwd
            .strip_prefix(root.join(".creator-worktrees"))
            .is_ok_and(|inside| matches!(inside.components().next(), Some(Component::Normal(_))))
        || own_copies.is_some_and(|copies| in_own_copy(copies, cwd))
}

fn in_own_copy(copies: &Path, cwd: &Path) -> bool {
    let key = |part: Option<std::path::Component>| {
        part.and_then(|part| part.as_os_str().to_str())
            .is_some_and(|part| {
                part.len() == 12
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
    };
    cwd.strip_prefix(copies).is_ok_and(|inside| {
        let mut parts = inside.components();
        key(parts.next()) && key(parts.next())
    })
}

#[cfg(test)]
mod working_folder_tests {
    use super::working_folder;
    use std::path::Path;

    #[test]
    fn the_cli_works_in_the_root_or_in_a_checkout_under_its_worktree_folder() {
        let root = Path::new("/w/project");
        let refused = |cwd: &str| !working_folder(root, Path::new(cwd), None);
        assert!(!refused("/w/project"));
        assert!(!refused("/w/project/.creator-worktrees/agent-1"));
        assert!(refused("/w/project/src"));
        assert!(refused("/w/project/.creator-worktrees"));
        assert!(!refused("/w/project/.creator-worktrees/agent-1/packages/site"));
        assert!(refused("/w/project/.creator-worktrees/../src"));
        assert!(refused("/w/project/.creator-worktrees-other/agent-1"));
        assert!(refused("/w/project/src/.creator-worktrees/agent-1"));
        assert!(refused("/w/other"));
        assert!(refused("/p/worktrees/0123456789ab/ba9876543210"));
    }

    #[test]
    fn the_cli_works_in_an_agents_own_copy_kept_in_the_profile() {
        let copies = Some(Path::new("/p/worktrees"));
        let allowed =
            |cwd: &str| working_folder(Path::new("/w/project"), Path::new(cwd), copies);
        assert!(allowed("/p/worktrees/0123456789ab/ba9876543210"));
        assert!(allowed("/p/worktrees/0123456789ab/ba9876543210/packages/site"));
        assert!(!allowed("/p/worktrees"));
        assert!(!allowed("/p/worktrees/0123456789ab"));
        assert!(!allowed("/p/worktrees/0123456789ab/settings"));
        assert!(!allowed("/p/worktrees/0123456789AB/ba9876543210"));
        assert!(!allowed("/p/auth"));
        assert!(!allowed("/other/worktrees/0123456789ab/ba9876543210"));
    }
}
