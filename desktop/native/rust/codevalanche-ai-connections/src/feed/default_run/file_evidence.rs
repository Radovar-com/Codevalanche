use super::{MAX_SETTINGS_BYTES, fsx, hash, same_path, times};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

pub(super) fn npm_peer(driver: &str, command: &Path, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    if !cfg!(windows) || driver != "anthropic-cli" {
        return None;
    }
    let data = Path::new(env.get("APPDATA")?);
    if !data.is_absolute() {
        return None;
    }
    let root = data.join("npm/node_modules/@anthropic-ai/claude-code");
    let inner = fsx::resolve(&root.join("node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe"));
    let bin = fsx::resolve(&root.join("bin/claude.exe"));
    let command = fsx::resolve(command);
    if same_path(&command, &inner) {
        Some(bin)
    } else if same_path(&command, &bin) {
        Some(inner)
    } else {
        None
    }
}

pub(super) fn checked_identity(file: &Path, read_content: bool, peer: Option<&Path>) -> Result<String, ()> {
    let shown = fsx::resolve(file).to_string_lossy().into_owned();
    let before = match fsx::lstat(file) {
        Ok(stat) => stat,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(format!("{shown}\u{1f}absent")),
        Err(_) => return Err(()),
    };
    let moved = std::fs::symlink_metadata(file).map_err(|_| ())?;
    if !before.file || before.link || fsx::realpath(file).map_or(true, |real| !same_path(&real, &fsx::resolve(file))) || (read_content && before.size > MAX_SETTINGS_BYTES) {
        return Err(());
    }
    let pair = match before.nlink {
        1 => None,
        2 if !read_content && before.ino != 0 => {
            let other = peer.ok_or(())?;
            if !file.ancestors().chain(other.ancestors()).all(|part| fsx::lstat(part).is_ok_and(|s| !s.link))
                || !same_path(&fsx::realpath(other).map_err(|_| ())?, other)
                || fsx::lstat(other).map_err(|_| ())? != before
            {
                return Err(());
            }
            let second = fsx::open_nofollow(other).map_err(|_| ())?;
            if fsx::fstat(&second).map_err(|_| ())? != before {
                return Err(());
            }
            Some((other, second))
        }
        _ => return Err(()),
    };
    let mut handle = match fsx::open_nofollow(file) {
        Ok(handle) => handle,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(format!("{shown}\u{1f}absent")),
        Err(_) => return Err(()),
    };
    let opened = fsx::fstat(&handle).map_err(|_| ())?;
    let opened_times = times(&handle.metadata().map_err(|_| ())?);
    let content = if read_content {
        let mut bytes = Vec::new();
        (&mut handle).take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut bytes).map_err(|_| ())?;
        hash(&[String::from_utf8_lossy(&bytes).into_owned()])
    } else {
        String::new()
    };
    let after = fsx::lstat(file).map_err(|_| ())?;
    let after_times = times(&std::fs::symlink_metadata(file).map_err(|_| ())?);
    let first = times(&moved);
    for (current, observed) in [(opened, opened_times), (after, after_times)] {
        if current.dev != before.dev || current.ino != before.ino || current.nlink != before.nlink || current.size != before.size || observed != first {
            return Err(());
        }
    }
    let content = if let Some((other, second)) = pair {
        if fsx::fstat(&handle).map_err(|_| ())? != before || fsx::fstat(&second).map_err(|_| ())? != before
            || fsx::lstat(other).map_err(|_| ())? != before || after != before
            || !same_path(&fsx::realpath(other).map_err(|_| ())?, other)
            || !same_path(&fsx::realpath(file).map_err(|_| ())?, &fsx::resolve(file))
        {
            return Err(());
        }
        format!("npm-pair:{}", other.display())
    } else {
        content
    };
    Ok(format!("{shown}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{content}", before.dev, before.ino, before.size, first.0, first.1))
}
