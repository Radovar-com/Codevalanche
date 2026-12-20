//! Resume-safe migration of old adopted metadata. Source project bytes are never changed.
use super::*;
fn refused(detail: &str) -> ProjectsError {
    error(
        500,
        "metadata_migration_refused",
        &format!("Codevalanche workspace metadata migration preflight refused: {detail}"),
    )
}
fn plan(
    root: &Path,
    relative: &str,
    depth: usize,
    out: &mut Vec<(String, Vec<u8>)>,
    entries: &mut usize,
    total: &mut u64,
) -> ProjectsResult<()> {
    if depth > 64 {
        return Err(refused("metadata depth exceeds 64"));
    }
    for e in fs::read_dir(root.join(relative))? {
        let e = e?;
        *entries += 1;
        if *entries > 20_000 {
            return Err(refused("metadata entry count exceeds 20000"));
        }
        let name = e.file_name().to_string_lossy().into_owned();
        let p = if relative.is_empty() {
            name
        } else {
            format!("{relative}/{name}")
        };
        let meta = fs::symlink_metadata(e.path())?;
        let reparse = codevalanche_platform::paths::is_link_or_reparse(&meta);
        if reparse {
            return Err(refused("metadata contains a symlink or junction"));
        }
        if meta.is_dir() {
            plan(root, &p, depth + 1, out, entries, total)?;
        } else if meta.is_file() {
            if meta.len() > 64 * 1024 * 1024 {
                return Err(refused("metadata file exceeds 64 MB"));
            }
            *total += meta.len();
            if *total > 512 * 1024 * 1024 || out.len() >= 10_000 {
                return Err(refused(
                    "metadata copy exceeds its size or file-count budget",
                ));
            }
            out.push((p, fs::read(e.path())?));
        } else {
            return Err(refused("metadata contains an unsupported entry"));
        }
    }
    Ok(())
}
pub fn migrate(ctx: &ProjectsContext, id: &str, m: &Value) -> ProjectsResult<()> {
    let Some(p) = pointer(ctx, id)? else {
        return Ok(());
    };
    let root = PathBuf::from(text(&p, "rootDir"));
    let registry = ctx.workspace_dir(id)?;
    if !registry.join(".creator/workspace.json").exists() {
        let source = disk::checked_path(&root, ".creator", false)?;
        physical(&source)?;
        let mut files = vec![];
        let mut count = 0;
        let mut total = 0;
        plan(&source, "", 0, &mut files, &mut count, &mut total)?;
        let manifest = files
            .iter()
            .find(|(p, _)| p == "workspace.json")
            .ok_or_else(|| {
                refused("Legacy external Codevalanche metadata has no workspace manifest.")
            })?;
        let raw: Value = serde_json::from_slice(&manifest.1)?;
        normalize(ctx, id, &root, true, &raw)?;
        fs::create_dir_all(registry.join(".creator"))?;
        let probe = metadata_file(
            &registry,
            &format!(
                ".creator-migration-preflight-probe.{}",
                uuid::Uuid::new_v4()
            ),
            true,
        )?;
        disk::write_atomic(&probe, b"preflight")?;
        fs::remove_file(probe)?;
        check_space(&registry, total)?;
        files.sort_by(|(a, _), (b, _)| {
            (a == "workspace.json")
                .cmp(&(b == "workspace.json"))
                .then(a.cmp(b))
        });
        disk::write_json(
            &metadata_file(&registry, "workspace-root.json", true)?,
            &json!({"schemaVersion":2,"rootDir":path_text(&root),"rootIdentity":identity::capture(&root)?}),
        )?;
        let n = files.len();
        for (index, (path, bytes)) in files.into_iter().enumerate() {
            let target = metadata_file(&registry, &path, true)?;
            if let Err(e) = disk::write_atomic(&target, &bytes) {
                return Err(error(
                    500,
                    "metadata_migration_interrupted",
                    &format!(
                        "Codevalanche workspace metadata migration did not complete: copied {index} of {n} files, then failed on {}: {}. The project was not modified and nothing was lost. Retry opening this project to resume migration.",
                        source.join(path).display(),
                        e.message
                    ),
                ));
            }
        }
        disk::write_json(&metadata_file(&registry, "workspace.json", true)?, m)?;
    }
    if p.get("schemaVersion").is_none() {
        disk::write_json(
            &metadata_file(&registry, "workspace-root.json", true)?,
            &json!({"schemaVersion":2,"rootDir":path_text(&root),"rootIdentity":identity::capture(&root)?}),
        )?;
    }
    Ok(())
}
#[cfg(windows)]
fn check_space(path: &Path, total: u64) -> ProjectsResult<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let path = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut available = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(refused("free disk space could not be checked"));
    }
    if available < total + 16 * 1024 * 1024 {
        return Err(refused("not enough free disk space"));
    }
    Ok(())
}
#[cfg(unix)]
fn check_space(path: &Path, total: u64) -> ProjectsResult<()> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| refused("free disk space could not be checked"))?;
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stats) } != 0 {
        return Err(refused("free disk space could not be checked"));
    }
    let available = stats.f_bavail as u128 * stats.f_frsize as u128;
    if available < total as u128 + 16 * 1024 * 1024 {
        return Err(refused("not enough free disk space"));
    }
    Ok(())
}
