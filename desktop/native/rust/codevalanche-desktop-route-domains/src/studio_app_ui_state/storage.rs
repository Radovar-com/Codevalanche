//! Reading and atomically publishing the durable Studio UI state file.

use super::*;

pub(super) enum ReadResult {
    Missing,
    Present(J),
}
pub(super) enum Source {
    Missing,
    Present(Option<Vec<u8>>),
}

/// Opens for reading the way Node/libuv does. On Windows libuv passes
/// FILE_FLAG_BACKUP_SEMANTICS, so a directory opens and the read below answers
/// EISDIR; a plain `File::open` refuses it with ERROR_ACCESS_DENIED (EACCES).
fn open_for_read(path: &Path) -> std::io::Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, 0x0200_0000);
    options.open(path)
}

pub(super) fn read_source(path: &Path) -> Result<Source, String> {
    let file = match open_for_read(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Source::Missing)
        }
        Err(error) => return Err(io_error(&error, "open", path)),
    };
    let metadata = file
        .metadata()
        .map_err(|error| io_error(&error, "fstat", path))?;
    if metadata.len() > MAX_DOCUMENT_BYTES {
        return Ok(Source::Present(None));
    }
    if metadata.is_dir() {
        return Err("EISDIR: illegal operation on a directory, read".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize + 1);
    file.take(MAX_DOCUMENT_BYTES + 1).read_to_end(&mut bytes)
        .map_err(|error| io_error(&error, "read", path))?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Ok(Source::Present(None));
    }
    Ok(Source::Present(Some(bytes)))
}

pub(super) fn read_file(path: &Path) -> Result<ReadResult, String> {
    Ok(match read_source(path)? {
        Source::Missing => ReadResult::Missing,
        // GET may display defaults. A mutation must distinguish a missing
        // document from one whose previous bytes cannot be reconstructed.
        Source::Present(bytes) => {
            let document = bytes.as_deref()
                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                .and_then(|text| js_json::parse(text).ok())
                .ok_or("studio_ui_state_unreadable")?;
            ReadResult::Present(document)
        }
    })
}
/// The stored document for a write, with the saved legacy scalar's original
/// bytes (`lastModelPreference.modelId` before normalization trims it) for the
/// locked harness-default comparison. Both are absent for another subject.
pub(super) fn read_document_for_mutation(
    root: &Path,
    tenant: &[u16],
    user: &[u16],
) -> Result<(Option<J>, Option<JsString>), String> {
    let raw = match read_file(&root.join(PRIVATE_DIRECTORY).join(FILE_NAME))? {
        ReadResult::Missing => match read_file(&root.join(FILE_NAME))? {
            ReadResult::Missing => None,
            ReadResult::Present(value) => Some(value),
        },
        ReadResult::Present(value) => Some(value),
    };
    let Some(raw) = raw.map(js_json::JsValueGuard::new) else {
        return Ok((None, None));
    };
    let normalized = match normalize(&raw)? {
        Some(document) => Some(document),
        None => salvage(&raw),
    };
    if normalized.is_none() {
        return Err("studio_ui_state_unsupported".into());
    }
    let Some(document) = for_subject(normalized, tenant, user) else {
        return Ok((None, None));
    };
    let legacy_model_id = match raw
        .get("lastModelPreference")
        .and_then(|value| value.get("modelId"))
    {
        Some(J::String(model)) => Some(model.clone()),
        _ => None,
    };
    Ok((Some(document), legacy_model_id))
}
/// Ș6 (28 Nov 2026): one field this build cannot read (written by a newer build, or edited by
/// hand) made the whole stored document read as absent, so the next change of any one setting
/// wrote a fresh document over the theme, the pane layouts, the collapsed projects and the model
/// choice. A write now starts from every field that still reads on its own; only the unreadable
/// ones fall back to their defaults.
fn salvage(raw: &J) -> Option<J> {
    if !matches!(raw.get("schemaVersion"), Some(J::Number(version)) if *version == 1.0) {
        return None;
    }
    let identity = |name: &str| match raw.get(name) {
        Some(J::String(text)) => Some((units(name), J::String(text.clone()))),
        _ => None,
    };
    let updated = match raw.get("updatedAt") {
        Some(J::String(text)) if datetime(text) => J::String(text.clone()),
        _ => string("1970-01-01T00:00:00.000Z"),
    };
    let base = vec![
        (units("schemaVersion"), J::Number(1.0)),
        identity("tenantId")?,
        identity("userId")?,
        (units("updatedAt"), updated),
    ];
    let mut kept = base.clone();
    for name in PATCH_FIELDS {
        let Some(value) = raw.get(name) else { continue };
        // Opaque values may nest deeply: every copy is disposed of iteratively.
        let mut probe = base.clone();
        probe.push((units(name), js_json::deep_clone(value)));
        let probe = js_json::JsValueGuard::new(J::Object(probe));
        if let Ok(Some(read)) = normalize(&probe) {
            js_json::discard(read);
            kept.push((units(name), js_json::deep_clone(value)));
        }
    }
    let kept = js_json::JsValueGuard::new(J::Object(kept));
    normalize(&kept).ok().flatten()
}
/// A document recorded for a different signed-in subject reads as absent.
pub(super) fn for_subject(document: Option<J>, tenant: &[u16], user: &[u16]) -> Option<J> {
    let document = document?;
    if matches!(document.get("tenantId"),Some(J::String(t)) if t==tenant)
        && matches!(document.get("userId"),Some(J::String(u)) if u==user)
    {
        Some(document)
    } else {
        js_json::discard(document);
        None
    }
}
pub(super) fn io_error(error: &std::io::Error, operation: &str, path: &Path) -> String {
    // ErrorKind::FilesystemLoop is unstable. These are the platform's ELOOP
    // values (or Win32 ERROR_CANT_RESOLVE_FILENAME), not a portable errno.
    let filesystem_loop = match error.raw_os_error() {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        Some(40) => true,
        #[cfg(any(
            target_vendor = "apple",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        ))]
        Some(62) => true,
        #[cfg(any(target_os = "solaris", target_os = "illumos"))]
        Some(90) => true,
        #[cfg(windows)]
        Some(1921) => true,
        _ => false,
    };
    if filesystem_loop {
        return format!(
            "ELOOP: too many symbolic links encountered, {operation} '{}'",
            path.display()
        );
    }
    let (code, description) = match error.kind() {
        std::io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        std::io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        std::io::ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        std::io::ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
        _ => return format!("{error}, {operation} '{}'", path.display()),
    };
    format!("{code}: {description}, {operation} '{}'", path.display())
}
pub(super) fn begin_mutation(root: &Path) -> Result<(ContainedFs, File), String> {
    fs::create_dir_all(root).map_err(|error| io_error(&error, "mkdir", root))?;
    let metadata = fs::symlink_metadata(root).map_err(|error| {
        format!(
            "Studio UI state could not be verified as a physical directory: {} ({})",
            root.display(),
            io_error(&error, "lstat", root)
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!("Studio UI state could not be verified as a physical directory: {} (path is not a physical directory)",root.display()));
    }
    let resolved = fs::canonicalize(root).map_err(|error| io_error(&error, "realpath", root))?;
    // Node's existing preparation refuses a linked containment root. The
    // contained-fs authority then proves every relative component itself.
    if comparable_directory(&resolved.to_string_lossy(), cfg!(windows))
        != comparable_directory(&root.to_string_lossy(), cfg!(windows))
    {
        return Err(format!(
            "Studio UI state resolves through a symlink or junction: {} -> {}",
            root.display(),
            resolved.display()
        ));
    }
    let grant = FsGrant::new(root, GrantMode::ReadWrite)
        .map_err(|error| format!("Studio UI state: {error}"))?;
    let filesystem = ContainedFs::open(grant);
    // Keep the authority's full pre-mkdir proof, but retain the typed OS error
    // instead of erasing it into Refusal::Io's descriptive text.
    let private = filesystem
        .resolve(PRIVATE_DIRECTORY, Access::Write)
        .map_err(|error| write_refusal(root, &error))?;
    fs::create_dir_all(&private).map_err(|error| io_error(&error, "mkdir", &private))?;
    // The target changes identity on every save. Lock a stable sibling
    // across the read, merge and commit. Closing the process releases it.
    let path = private.join("studio-ui-state.lock");
    let lease = codevalanche_fs_journal::atomic::open_lock_under(filesystem.root(), &path)
        .map_err(|error| format!("fs/{}: {}", error.code.as_str(), error.detail))?;
    let start = std::time::Instant::now();
    loop {
        match lease.try_lock() {
            Ok(()) => return Ok((filesystem, lease)),
            Err(fs::TryLockError::WouldBlock) if start.elapsed() < std::time::Duration::from_secs(3) => {
                #[cfg(test)]
                codevalanche_fs_journal::io_scope::operation("studio_ui_state_would_block");
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => return Err("studio_ui_state_busy".into()),
        }
    }
}

pub(super) fn publish(filesystem: &ContainedFs, document: &J, encoding_invalid: bool) -> Result<(), String> {
    let root = filesystem.root();
    let target = root.join(RELATIVE_FILE);
    if encoding_invalid {
        // Node performs its physical-path preparation before the atomic writer
        // rejects an ill-formed UTF-16 path. Preserve those refusals and mkdir
        // side effects, while never staging or publishing bytes for this path.
        match fs::symlink_metadata(&target) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(write_refusal(
                    root,
                    &codevalanche_contained_fs::Refusal::PathReparsePoint {
                        component: FILE_NAME.into(),
                    },
                ));
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!(
                    "Studio UI state could not be verified: {} ({})",
                    target.display(),
                    io_error(&error, "lstat", &target)
                ));
            }
            _ => (),
        }
        // The original atomic request cannot be decoded, so its later target
        // read-only and hard-link checks have not run at this boundary.
        return Err("unreadable_response".into());
    }
    if let Ok(metadata) = fs::symlink_metadata(&target) {
        if metadata.permissions().readonly() {
            return Err("fs/permission_denied: EACCES: atomic target is read-only".into());
        }
    }
    let mut content = js_json::stringify(document, true);
    if content.len() as u64 >= MAX_DOCUMENT_BYTES {
        return Err("studio_ui_state_too_large".into());
    }
    content.push('\n');
    let staged = filesystem
        .stage_write(RELATIVE_FILE, content.as_bytes())
        .map_err(|error| write_refusal(root, &error))?;
    staged
        .commit()
        .map_err(|error| write_refusal(root, &error))?;
    // The durable stage already syncs its retained parent on commit.
    Ok(())
}
pub(super) fn comparable_directory(path: &str, windows: bool) -> String {
    let mut normalized = path.replace('\\', "/");
    if windows {
        if let Some(unc) = normalized.strip_prefix("//?/UNC/") {
            normalized = format!("//{unc}");
        } else if let Some(disk) = normalized.strip_prefix("//?/") {
            normalized = disk.to_owned();
        }
        normalized = normalized.to_lowercase();
    }
    normalized.trim_end_matches('/').to_owned()
}
pub(super) fn write_refusal(root: &Path, error: &codevalanche_contained_fs::Refusal) -> String {
    if let codevalanche_contained_fs::Refusal::PathReparsePoint { component } = error {
        let path = if component == PRIVATE_DIRECTORY {
            root.join(PRIVATE_DIRECTORY)
        } else {
            root.join(PRIVATE_DIRECTORY).join(component)
        };
        format!(
            "Studio UI state resolves through a symlink or junction: {}",
            path.display()
        )
    } else {
        crate::containment::format_atomic_containment_refusal(FILE_NAME, error)
    }
}
