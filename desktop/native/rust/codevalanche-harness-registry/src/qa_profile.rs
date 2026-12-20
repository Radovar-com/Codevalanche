use std::{fs, path::{Component, Path, PathBuf}};

pub fn agent_home(profile: &Path) -> Option<PathBuf> {
    if !profile.is_absolute()
        || profile.components().any(|part| part == Component::ParentDir)
        || profile.file_name()?.to_str()? != "live"
    {
        return None;
    }

    let root = profile.parent()?;
    let name = root.file_name()?.to_str()?;
    matches!(
        name,
        "creator-desktop-test" | "creator-desktop-test-1" | "creator-desktop-test-2"
            | "creator-desktop-test-3" | "creator-desktop-test-4"
    ).then(|| root.join("agent-home"))
}

pub fn codex_home(profile: &Path, configured: Option<&Path>) -> Option<PathBuf> {
    let expected = agent_home(profile)?.join(".codex");
    if configured != Some(expected.as_path()) {
        return None;
    }

    let ancestors: Vec<_> = expected.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        let metadata = fs::symlink_metadata(ancestor).ok()?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return None;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return None;
            }
        }
    }
    Some(expected)
}
