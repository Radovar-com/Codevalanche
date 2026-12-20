//! Compare the agent checkout with its Git index without refreshing it.
//! These reads precede the program and hook checks for delivery.
use super::{current_branch, git_run, main_folder, read, rev, Run};
use std::collections::BTreeSet;
use std::ops::ControlFlow;
use std::path::Path;

/// n10 D1: the files an agent's own checkout changed against the project's
/// branch: its commits, its edits and its new files. Never runs a program
/// the agent configured (RV2 A1). Only compare commits with Git diff.
/// Read tracked content without status, diff-files, hooks or filters.
pub fn changed_in_checkout(worktree: &str) -> Vec<String> {
    let w = Path::new(worktree);
    let Some(main) = main_folder(w) else { return vec![] };
    let mut files = BTreeSet::new();
    fn names(raw: &[u8]) -> impl Iterator<Item = String> + '_ {
        raw.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned())
    }
    if let (Some(target), Some(head)) = (current_branch(&main).and_then(|b| rev(&main, &format!("refs/heads/{b}^{{commit}}"))), rev(w, "HEAD")) {
        if let Ok(mb) = read(w, &["merge-base", &target, &head]) {
            if let Ok(raw) = git_run(w, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", &mb, "HEAD"], None, Run::Read) {
                files.extend(names(&raw));
            }
        }
    }
    let _ = visit_edits(w, |path| {
        files.insert(path);
        ControlFlow::Continue(())
    });
    if let Ok(raw) = git_run(w, &["ls-files", "--others", "--exclude-standard", "-z"], None, Run::Read) {
        files.extend(names(&raw));
    }
    files.into_iter().collect()
}

/// Reuse the metadata already read for a regular file. Only a link in
/// place of a regular index entry needs the original target check.
fn is_worktree_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() || (m.is_symlink() && path.is_file()))
}

/// Both callers use the same test for an edit. A listing needs all paths,
/// while checkout_at can stop at the first edit outside the held set.
fn visit_edits(w: &Path, mut changed: impl FnMut(String) -> ControlFlow<()>) -> ControlFlow<()> {
    let Ok(raw) = git_run(w, &["ls-files", "-s", "-z"], None, Run::Read) else {
        return ControlFlow::Continue(());
    };
    let mut present = Vec::new();
    for entry in raw.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let entry = String::from_utf8_lossy(entry);
        let Some((meta, path)) = entry.split_once('\t') else { continue };
        let mut parts = meta.split_whitespace();
        let mode = parts.next().unwrap_or_default();
        if mode == "160000" {
            continue; // a submodule: its own repository
        }
        // Links in the index and paths that cannot use --stdin-paths
        // always count as edits. A missing file also covers a rename.
        let file = w.join(path);
        if mode == "120000" || path.contains('\n') || !is_worktree_file(&file) {
            changed(path.to_owned())?;
        } else {
            present.push((path.to_owned(), parts.next().unwrap_or_default().to_owned()));
        }
    }
    let Some(hashes) = hash_no_filters(w, present.iter().map(|(path, _)| Path::new(path))) else {
        return present.into_iter().try_for_each(|(path, _)| changed(path));
    };
    let mismatched = present.into_iter().zip(hashes)
        .filter_map(|((path, blob), hash)| (blob != hash).then_some((path, blob)));
    compare_eol(w, mismatched, changed)
}

/// One batch, no filters or hooks. A missing or extra hash invalidates
/// the whole batch, so no path can be matched against the wrong blob.
fn hash_no_filters<P: AsRef<Path>>(w: &Path, paths: impl ExactSizeIterator<Item = P>) -> Option<Vec<String>> {
    use std::io::Write;
    let count = paths.len();
    if count == 0 {
        return Some(Vec::new());
    }
    let mut input = Vec::new();
    for path in paths {
        writeln!(input, "{}", path.as_ref().display()).ok()?;
    }
    let hashes = git_run(w, &["hash-object", "--no-filters", "--stdin-paths"], Some(input), Run::Literal).ok()?;
    let hashes: Vec<_> = String::from_utf8_lossy(&hashes).lines().map(|l| l.trim().to_owned()).collect();
    (hashes.len() == count).then_some(hashes)
}

/// Fold only CR immediately before LF. Leave binary data and lone CR
/// untouched. Reuse the read buffer instead of copying the whole file.
fn fold_crlf(mut bytes: Vec<u8>) -> Option<Vec<u8>> {
    if bytes.contains(&0) { return None; }
    let first = bytes.windows(2).position(|pair| pair == b"\r\n")?;
    let mut write = first;
    for read in first + 1..bytes.len() {
        if bytes[read] != b'\r' || bytes.get(read + 1) != Some(&b'\n') {
            bytes[write] = bytes[read];
            write += 1;
        }
    }
    bytes.truncate(write);
    Some(bytes)
}

/// RV4 F3: a Windows checkout may hold CRLF for a clean LF blob. Only
/// mismatching text with CRLF needs another batch. Never run clean filters.
fn compare_eol(
    w: &Path,
    mismatched: impl Iterator<Item = (String, String)>,
    mut changed: impl FnMut(String) -> ControlFlow<()>,
) -> ControlFlow<()> {
    let mut normalised = Vec::new();
    for (path, blob) in mismatched {
        match std::fs::read(w.join(&path)).ok().and_then(fold_crlf) {
            Some(lf) => normalised.push((path, blob, lf)),
            None => changed(path)?,
        }
    }
    if normalised.is_empty() {
        return ControlFlow::Continue(());
    }
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let scratch = std::env::temp_dir().join(format!(
        "codevalanche-eol-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let written = std::fs::create_dir_all(&scratch).is_ok()
        && normalised.iter().enumerate().all(|(i, (_, _, lf))| codevalanche_fs_journal::atomic::write_scratch_file(&scratch.join(i.to_string()), lf).is_ok());
    let files = (0..normalised.len()).map(|i| scratch.join(i.to_string()));
    let hashes = if written { hash_no_filters(w, files) } else { None };
    let _ = std::fs::remove_dir_all(&scratch);
    for (i, (path, blob, _)) in normalised.into_iter().enumerate() {
        if hashes.as_ref().and_then(|h| h.get(i)) != Some(&blob) {
            changed(path)?;
        }
    }
    ControlFlow::Continue(())
}

/// n10 D1 (K6.4): whether the checkout still holds exactly `commit` with no
/// tracked change outside `excluded` (the held files). Runs no program the
/// agent configured (see [`changed_in_checkout`]).
pub fn checkout_at(worktree: &str, commit: &str, excluded: &[String]) -> bool {
    let w = Path::new(worktree);
    if rev(w, "HEAD").as_deref() != Some(commit) {
        return false;
    }
    if git_run(w, &["diff-index", "--cached", "--quiet", "HEAD"], None, Run::Read).is_err() {
        return false;
    }
    let held: BTreeSet<_> = excluded.iter().map(String::as_str).collect();
    visit_edits(w, |path| {
        if held.contains(path.as_str()) { ControlFlow::Continue(()) } else { ControlFlow::Break(()) }
    }).is_continue()
}

#[cfg(test)]
mod tests {
    #[test]
    fn folding_crlf_reuses_the_buffer_and_matches_bytewise_replacement() {
        // All short combinations, including consecutive CR, NUL anywhere and non-UTF-8.
        for len in 0..=6 {
            for mut n in 0..4usize.pow(len) {
                let bytes: Vec<_> = (0..len).map(|_| {
                    let byte = [b'\r', b'\n', 0, 0xff][n % 4];
                    n /= 4;
                    byte
                }).collect();
                let mut expected = Vec::new();
                for &byte in &bytes {
                    if byte == b'\n' && expected.last() == Some(&b'\r') {
                        expected.pop();
                    }
                    expected.push(byte);
                }
                let folded = !bytes.contains(&0) && bytes.len() != expected.len();
                let address = bytes.as_ptr();
                let actual = super::fold_crlf(bytes);
                assert_eq!(actual.is_some(), folded);
                if let Some(actual) = actual {
                    assert_eq!(actual.as_ptr(), address);
                    assert_eq!(actual, expected);
                }
            }
        }
    }
}
