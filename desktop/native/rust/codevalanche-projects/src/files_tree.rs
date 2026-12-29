#[path = "files_saved_text.rs"]
pub(super) mod saved_text;
use crate::{fs, git, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};
static CREDENTIAL_NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^(?:secret|secrets|credentials)(?:\.[^/]+)+$|^id_(?:rsa|ed25519|ecdsa|dsa)(?:_[^./]+)?$|\.tfstate(?:\.backup)?$|\.(?:pem|key|p12|pfx|p8|jks|keystore)$").unwrap()
});
static RESERVED_NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)").unwrap()
});
static ESCAPED_PATH: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)%(?:00|2e|2f|5c)").unwrap());
pub const MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const NOT_UTF8:&str="This file is not valid UTF-8 text. Codevalanche will not show or rewrite it, because doing so would replace the bytes it cannot decode. Convert it to UTF-8 with an editor that knows its encoding, then reopen it here.";
pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn normalize(raw: &str) -> String {
    let mut value = raw.replace('\\', "/");
    while value.contains("//") {
        value = value.replace("//", "/");
    }
    while value.starts_with("./") {
        value = value[2..].into();
    }
    value
}
pub fn protected(raw: &str) -> bool {
    let normalized = normalize(raw.trim()).to_lowercase();
    let parts: Vec<_> = normalized.split('/').filter(|p| !p.is_empty()).collect();
    let dirs = [
        ".git",
        ".creator",
        ".codex-run",
        "secrets",
        "credentials",
        ".ssh",
        ".aws",
        ".azure",
        ".gnupg",
    ];
    let names = [
        ".envrc",
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".git-credentials",
        ".gitconfig",
        ".credentials.json",
    ];
    let seqs = [
        [".claude", ".credentials.json"],
        [".codex", "auth.json"],
        ["mobile-bridge", "devices.json"],
        [".creator-bridge", "devices.json"],
        [".config", "gcloud"],
        [".config", "gh"],
        [".docker", "config.json"],
        [".kube", "config"],
        [".terraform.d", "credentials.tfrc.json"],
    ];
    if seqs.iter().any(|s| parts.windows(2).any(|p| p == s)) {
        return true;
    }
    parts.iter().enumerate().any(|(index, part)| {
        let protected_env = (*part == ".env" || part.starts_with(".env."))
            && (index + 1 != parts.len()
                || ![".env.example", ".env.sample", ".env.template"].contains(part));
        dirs.contains(part)
            || names.contains(part)
            || protected_env
            || CREDENTIAL_NAME.is_match(part)
    })
}
/// `safeArtifactPath`.
pub fn safe_artifact_path(path: &str) -> Option<String> {
    let mut value = path.replace('\\', "/");
    while let Some(rest) = value.strip_prefix("./") {
        value = rest.to_owned();
    }
    if value.is_empty()
        || value.encode_utf16().count() > 4096
        || value.starts_with('/')
        || value.contains([':', '%', '<', '>', '"', '|', '?', '*'])
        || value.chars().any(|c| (c as u32) < 32 || c as u32 == 127)
        || value.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        || protected(&value)
    {
        return None;
    }
    Some(value)
}

pub fn readable(raw: &str) -> ProjectsResult<String> {
    let path = normalize(raw);
    let unsafe_chars = path
        .chars()
        .any(|c| c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c) || "<>:\"|?*".contains(c));
    if path.trim().is_empty()
        || path.encode_utf16().count() > 240
        || path.starts_with('/')
        || fs::climbs(&path)
        || unsafe_chars
        || ESCAPED_PATH.is_match(&path)
        || path
            .split('/')
            .any(|s| s.ends_with('.') || s.ends_with(' ') || RESERVED_NAME.is_match(s) || short_name_alias(s))
    {
        return Err(ProjectsError::new(
            400,
            "unsafe_workspace_path",
            format!("Workspace path is outside the agent writable surface: {raw}"),
        ));
    }
    if protected(&path) {
        return Err(ProjectsError::new(403,"protected_workspace_path","Secret/credential and internal workspace state files (.env*, secrets/, credential dotfiles, private keys, cloud/SSH config, .git/, .creator/, .codex-run/) are protected from agent access."));
    }
    Ok(path)
}
/// A Windows 8.3 alias (`GIT~1`, `ENV~1`, `CREDEN~1.JSO`) opens the same
/// entry as its long name, so `GIT~1/config` would reach `.git/config` past
/// every spelling-based protection. Such a segment is never a plain path.
fn short_name_alias(segment: &str) -> bool {
    let (stem, extension) = segment.split_once('.').unwrap_or((segment, ""));
    let Some((base, number)) = stem.split_once('~') else {
        return false;
    };
    !base.is_empty()
        && base.len() <= 6
        && base.len() + 1 + number.len() <= 8
        && number.starts_with(|c: char| ('1'..='9').contains(&c))
        && number.bytes().all(|b| b.is_ascii_digit())
        && extension.len() <= 3
        && !extension.contains('.')
}
pub fn generated(name: &str, parent: &str) -> bool {
    let name = name.trim().to_lowercase();
    [
        ".angular",
        ".cache",
        ".creator",
        ".creator-worktrees",
        ".codex-run",
        ".git",
        ".next",
        ".nuxt",
        ".parcel-cache",
        ".pytest_cache",
        ".svelte-kit",
        ".turbo",
        ".venv",
        ".vite",
        "__pycache__",
        "node_modules",
        "venv",
    ]
    .contains(&name.as_str())
        || (parent.is_empty()
            && ["build", "coverage", "dist", "out", "target"].contains(&name.as_str()))
}
#[cfg(test)]
#[path = "editor_status_tests.rs"]
mod status_tests;

fn probe_status(mut file: std::fs::File) -> ProjectsResult<Value> {
    // Hash each raw byte once. At most three bytes of an unfinished UTF-8
    // scalar need to cross a chunk boundary for the validity check.
    const CHUNK: usize = 64 * 1024;
    let mut buffer = vec![0u8; CHUNK + 3];
    #[cfg(test)]
    status_tests::BUFFER.set(buffer.capacity());
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut carry = 0;
    let mut binary = false;
    let mut invalid = false;
    loop {
        crate::read_scope::check()?;
        let length = CHUNK.min((MAX_BYTES + 1 - size) as usize);
        let n = match file.read(&mut buffer[carry..carry + length]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        size += n as u64;
        if size > MAX_BYTES {
            let size = file.metadata()?.len().max(size);
            return Ok(json!({"state":"present","kind":"too_large","sizeBytes":size,"sha256":null}));
        }
        let end = carry + n;
        let chunk = &buffer[carry..end];
        hash.update(chunk);
        binary |= chunk.contains(&0);
        carry = 0;
        if !binary && !invalid {
            if let Err(e) = std::str::from_utf8(&buffer[..end]) {
                if e.error_len().is_some() {
                    invalid = true;
                } else {
                    carry = end - e.valid_up_to();
                    buffer.copy_within(e.valid_up_to()..end, 0);
                }
            }
        }
    }
    let kind = if binary {
        "binary"
    } else if invalid || carry != 0 {
        "not_utf8"
    } else {
        "text"
    };
    Ok(json!({"state":"present","kind":kind,"sizeBytes":size,"sha256":format!("{:x}", hash.finalize())}))
}

pub fn read_at(path: &Path, probe: bool) -> ProjectsResult<Value> {
    crate::read_scope::check()?;
    // Windows File::open cannot open a directory without backup semantics.
    // The editor treats every non-file as absent, as Node's handle stat does.
    if std::fs::metadata(path).is_ok_and(|meta| !meta.is_file()) {
        return Ok(json!({"state":"absent"}));
    }
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({"state":"absent"})),
        Err(e) => return Err(e.into()),
    };
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Ok(json!({"state":"absent"}));
    }
    let mut bytes = Vec::new();
    if meta.len() <= MAX_BYTES {
        if probe {
            return probe_status(file);
        }
        // A preview never returns binary bytes. Keep the prefix and all
        // subsequent chunks on the same open handle.
        const PREFIX: u64 = 8192;
        while bytes.len() as u64 <= MAX_BYTES {
            crate::read_scope::check()?;
            let start = bytes.len();
            let first = start == 0 && meta.len() > PREFIX;
            let remaining = if first { PREFIX } else { (MAX_BYTES + 1 - start as u64).min(256 * 1024) };
            if first {
                bytes.reserve_exact(PREFIX as usize);
            } else if start <= PREFIX as usize {
                bytes.reserve_exact((meta.len() as usize).saturating_sub(start) + 1);
            }
            let count = file.by_ref().take(remaining).read_to_end(&mut bytes)?;
            if bytes[start..].contains(&0) {
                let size = file.metadata()?.len().max(bytes.len() as u64);
                let kind = if size > MAX_BYTES { "too_large" } else { "binary" };
                return Ok(json!({"state":"present","kind":kind,"sizeBytes":size,"content":null}));
            }
            if count < remaining as usize {
                break;
            }
        }
    }
    if meta.len() > MAX_BYTES || bytes.len() as u64 > MAX_BYTES {
        let final_size = if bytes.len() as u64 > MAX_BYTES {
            file.metadata()?.len()
        } else {
            meta.len()
        };
        let mut out = json!({"state":"present","kind":"too_large","sizeBytes":final_size.max(bytes.len() as u64)});
        out[if probe { "sha256" } else { "content" }] = Value::Null;
        return Ok(out);
    }
    let mut out = json!({"state":"present","kind":"text","sizeBytes":bytes.len()});
    match String::from_utf8(bytes) {
        Ok(content) => out["content"] = Value::String(content),
        Err(_) => {
            out["kind"] = json!("not_utf8");
            out["content"] = Value::Null;
        }
    }
    Ok(out)
}
#[derive(Default)]
pub struct Ignored {
    pub dirs: BTreeSet<String>,
    pub files: BTreeSet<String>,
}
fn key(s: &str) -> String {
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.into()
    }
}
pub fn ignored(root: &Path) -> Ignored {
    let mut found = false;
    let mut p = Some(root);
    for _ in 0..64 {
        let Some(dir) = p else { break };
        if dir.join(".git").exists() {
            found = true;
            break;
        }
        p = dir.parent();
    }
    let mut result = Ignored::default();
    if !found {
        return result;
    }
    if let Ok(output) = git::run_with_timeout(
        root,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "--no-empty-directory",
            "-z",
            "--",
            ".",
        ],
        std::time::Duration::from_secs(8),
    ) {
        for raw in output.split('\0').filter(|s| !s.is_empty()).take(20_000) {
            let normalized = normalize(raw);
            if normalized.is_empty() || normalized == "/" {
                return Ignored::default();
            }
            if normalized.starts_with('/') || normalized.split('/').any(|s| s == "..") {
                continue;
            }
            if normalized.ends_with('/') {
                result.dirs.insert(key(normalized.trim_end_matches('/')));
            } else {
                result.files.insert(key(&normalized));
            }
        }
    }
    result
}
pub fn tree(
    ctx: &ProjectsContext,
    manifest: &Value,
    folder: Option<&str>,
) -> ProjectsResult<Value> {
    tree_with_root(ctx, manifest, folder).map(|(_, tree)| tree)
}

pub(crate) fn tree_with_root(
    ctx: &ProjectsContext,
    manifest: &Value,
    folder: Option<&str>,
) -> ProjectsResult<(PathBuf, Value)> {
    crate::read_scope::check()?;
    let root = ctx.root(manifest)?;
    let ignored = ignored(&root);
    crate::read_scope::check()?;
    let mut budget = if folder.is_some() { 1000 } else { 4000 };
    let relative = folder.unwrap_or("");
    if folder.is_some() {
        let path = readable(relative)?;
        let segments: Vec<_> = path.split('/').collect();
        if segments
            .iter()
            .enumerate()
            .any(|(i, s)| generated(s, &segments[..i].join("/")))
            || !(1..=segments.len()).any(|i| ignored.dirs.contains(&key(&segments[..i].join("/"))))
        {
            return Err(ProjectsError::new(
                400,
                "tree_folder_unavailable",
                "codevalanche_workspace_tree_folder_unavailable",
            ));
        }
        fs::checked_path(&root, &path, false)?;
    }
    let tree = walk(&root, relative, 0, &mut budget, &ignored, folder.is_some())?;
    Ok((root, tree))
}
fn walk(
    root: &Path,
    relative: &str,
    depth: usize,
    budget: &mut usize,
    ignored: &Ignored,
    inside: bool,
) -> ProjectsResult<Value> {
    let dir = if relative.is_empty() {
        root.to_path_buf()
    } else {
        fs::checked_path(root, relative, false)?
    };
    // Keep at most two windows. Directory order is arbitrary, so we must
    // still enumerate to the end. The ordinal preserves stable ICU ties.
    struct Item {
        entry: std::fs::DirEntry,
        is_dir: bool,
        name: String,
        path: String,
        ordinal: usize,
    }
    let order = |a: &Item, b: &Item| {
        b.is_dir.cmp(&a.is_dir)
            .then_with(|| crate::recovery::locale_compare(&a.name, &b.name))
            .then_with(|| a.ordinal.cmp(&b.ordinal))
    };
    let limit = (*budget).min(400);
    let mut visible: Vec<Item> = Vec::new();
    let mut truncated = false;
    // An entry whose kind is unknown is neither shown nor passed over.
    let mut unknown = false;
    for (ordinal, e) in std::fs::read_dir(dir)?.enumerate() {
        crate::read_scope::check()?;
        let e = e?;
        let Ok(kind) = e.file_type() else {
            unknown = true;
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if truncated {
            // The previous partition's last item is an upper bound until
            // the next partition. Later ties also fall outside the window.
            let last = &visible[limit - 1];
            if !last.is_dir.cmp(&kind.is_dir())
                .then_with(|| crate::recovery::locale_compare(&name, &last.name))
                .is_lt()
            {
                continue;
            }
        }
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        let item = Item { entry: e, is_dir: kind.is_dir(), name, path, ordinal };
        if protected(&item.path) || (item.is_dir && generated(&item.name, relative)) {
            continue;
        }
        if limit == 0 {
            truncated = true;
            break;
        }
        visible.push(item);
        #[cfg(test)]
        tree_budget::observe(visible.len());
        if (!truncated && visible.len() > limit) || visible.len() == 2 * limit {
            visible.select_nth_unstable_by(limit - 1, order);
            visible.truncate(limit);
            truncated = true;
        }
    }
    if unknown {
        crate::read_scope::assert_listable(root)?;
    }
    visible.sort_unstable_by(order);
    visible.truncate(limit);
    let mut entries = Vec::with_capacity(visible.len());
    let mut pending = Vec::new();
    for Item { entry: e, is_dir, name, path, .. } in visible {
        crate::read_scope::check()?;
        *budget -= 1;
        let is_ignored = inside
            || if is_dir {
                ignored.dirs.contains(&key(&path))
            } else {
                ignored.files.contains(&key(&path))
            };
        use super::reply::{Rows, TreeEntry, TreeKind};
        if is_dir && !is_ignored {
            pending.push((entries.len(), path.clone()));
        }
        let entry = TreeEntry {
            path, name, kind: if is_dir { TreeKind::Directory } else { TreeKind::File },
            ignored: is_ignored.then_some(true),
            children: is_dir.then(|| Rows(Value::Array(Vec::new()))),
            size: if is_dir { None } else { e.metadata().ok().map(|m| m.len()) },
            truncated: None,
        };
        entries.push(entry);
    }
    for (i, path) in pending {
        if depth + 1 >= 12 || *budget == 0 {
            entries[i].truncated = Some(true);
        } else {
            let child = walk(root, &path, depth + 1, budget, ignored, false);
            let Some(mut child) = crate::read_scope::unless_unreadable_in(root, child)? else {
                entries[i].truncated = Some(true);
                continue;
            };
            entries[i].children = Some(super::reply::Rows(child["entries"].take()));
            if child["truncated"] == true {
                entries[i].truncated = Some(true);
            }
        }
    }
    let mut tree = json!({"entries":null,"truncated":truncated || unknown});
    tree["entries"] = super::reply::Field::emit(entries);
    Ok(tree)
}

#[cfg(test)]
mod tree_budget {
    use super::*;
    use std::{cell::Cell, time::Instant};

    thread_local! { static PEAK: Cell<usize> = const { Cell::new(0) }; }
    pub(super) fn observe(len: usize) {
        PEAK.with(|p| p.set(p.get().max(len)));
    }

    #[test]
    fn wide_directory_keeps_the_first_visible_entries_in_locale_order() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        for dir in ["node_modules", ".git", "Z", "ä"] {
            std::fs::create_dir(root.join(dir)).unwrap();
        }
        std::fs::write(root.join(".env"), b"").unwrap();
        let mut names: Vec<_> = (0..4096).map(|i| format!("item-{i}.txt")).collect();
        for name in names.iter().rev() {
            std::fs::write(root.join(name), b"X").unwrap();
        }
        names.sort_by(|a, b| crate::recovery::locale_compare(a, b));
        let mut times = Vec::new();
        for _ in 0..7 {
            let start = Instant::now();
            let tree = walk(root, "", 0, &mut 4000, &Ignored::default(), false).unwrap();
            times.push(start.elapsed().as_micros());
            assert_eq!(tree["truncated"], true);
            let entries = tree["entries"].as_array().unwrap();
            assert_eq!(entries.len(), 400);
            assert_eq!(entries[0]["name"], "ä");
            assert_eq!(entries[1]["name"], "Z");
            for (file, name) in entries[2..].iter().zip(&names) {
                assert_eq!(file["name"], *name);
                assert_eq!(file["size"], 1);
            }
        }
        times.sort_unstable();
        let peak = PEAK.with(Cell::get);
        eprintln!("tree median={}us max={}us peak={peak}", times[3], times[6]);
        assert!(peak <= 800, "retained {peak} entries for a 400-entry window");
    }
}
