//! Both install paths need the same private directory creation semantics.
//! Keep error codes in the adapters, which expose different setup failures.
use std::{io, path::{Path, PathBuf}};

pub(super) fn create_tree(path: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

/// Create only the leaf. Keep the existing six-letter suffix and retry budget.
pub(super) fn fresh(parent: &Path, prefix: &str) -> Option<PathBuf> {
    for _ in 0..16 {
        let suffix: String = (0..6)
            .map(|_| (b'a' + rand::random::<u8>() % 26) as char)
            .collect();
        let path = parent.join(format!("{prefix}{suffix}"));
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&path)
        };
        #[cfg(not(unix))]
        let created = std::fs::create_dir(&path);
        if created.is_ok() {
            return Some(path);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_creation_is_recursive_but_each_install_requires_a_fresh_leaf() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("a").join("b");
        assert!(fresh(&root, "demo-").is_none());
        assert!(!root.exists());
        create_tree(&root)?;
        create_tree(&root)?;
        let first = fresh(&root, "demo-").ok_or_else(|| io::Error::other("first install"))?;
        let next = fresh(&root, "demo-").ok_or_else(|| io::Error::other("second install"))?;
        assert_ne!(first, next);
        for dir in [first, next] {
            assert!(dir.is_dir());
            assert_eq!(dir.parent(), Some(root.as_path()));
            let name = dir.file_name().unwrap_or_default().to_string_lossy();
            let suffix = name.strip_prefix("demo-").unwrap_or_default();
            assert_eq!(suffix.len(), 6);
            assert!(suffix.bytes().all(|b| b.is_ascii_lowercase()));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(dir.metadata()?.permissions().mode() & 0o077, 0);
            }
        }
        Ok(())
    }
}
