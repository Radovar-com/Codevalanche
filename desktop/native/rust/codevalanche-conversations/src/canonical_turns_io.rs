use super::*;
use std::io::{BufRead, BufReader};
pub(super) fn checked(root: &Path, file: &Path, write: bool) -> Result<PathBuf> {
    let relative = file
        .strip_prefix(root)
        .map_err(|_| error("invalid_input", "ledger_path"))?
        .to_str()
        .ok_or_else(|| error("invalid_input", "ledger_path"))?;
    let relative = relative.replace('\\', "/");
    crate::messages::path(root, &relative, write).or_else(|refused| {
        let Some((folder, name)) = relative.rsplit_once('/') else {
            return Err(refused);
        };
        // An older version, stopped while it published this ledger, left it with two names. Another reader may
        // have dropped the second one meanwhile, so the path is asked again whatever this one found.
        if let Ok(folder) = crate::messages::path(root, folder, false) {
            let _ = codevalanche_contained_fs::hard_link::drop_staged_twin(&folder.join(name), super::migration::is_stage);
        }
        crate::messages::path(root, &relative, write)
    })
}
pub(super) fn length(root: &Path, file: &Path) -> Result<u64> {
    if !root.exists() {
        return Ok(0);
    }
    match std::fs::symlink_metadata(checked(root, file, false)?) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => Ok(meta.len()),
        Ok(_) => Err(error("ledger_corrupt", "ledger_file_type")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e.into()),
    }
}
pub(super) fn scan(
    root: &Path,
    file: &Path,
    identity: &Identity,
    domains: Domains,
    limits: Limits,
    accepted: bool,
    records: bool,
    mut visit: impl FnMut(&Json) -> Result<()>,
) -> Result<(Journal, String)> {
    let size = length(root, file)?;
    if limits.max_bytes.is_some_and(|max| size > max) {
        return Err(error("canonical_ledger_resource_limit", "max_bytes"));
    }
    let handle = std::fs::File::open(checked(root, file, false)?)?;
    let mut reader = BufReader::with_capacity(65536, handle);
    let mut state = Journal::new(identity, domains, accepted, records)?;
    let mut digest = Sha256::new();
    let mut received = 0u64;
    let mut line_index = 0usize;
    loop {
        let mut bytes = Vec::new();
        loop {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                break;
            }
            let take = available
                .iter()
                .position(|b| *b == b'\n')
                .map_or(available.len(), |i| i + 1);
            let next = received
                .checked_add(take as u64)
                .ok_or_else(|| error("canonical_ledger_resource_limit", "max_bytes"))?;
            if limits.max_bytes.is_some_and(|max| next > max)
                || limits
                    .max_line_bytes
                    .is_some_and(|max| bytes.len().saturating_add(take) > max)
            {
                return Err(error("canonical_ledger_resource_limit", "record"));
            }
            bytes
                .try_reserve(take)
                .map_err(|_| error("canonical_ledger_resource_limit", "allocation"))?;
            bytes.extend_from_slice(&available[..take]);
            digest.update(&available[..take]);
            let complete = available[take - 1] == b'\n';
            reader.consume(take);
            received = next;
            if complete {
                break;
            }
        }
        let count = bytes.len();
        if count == 0 {
            break;
        }
        let complete = bytes.last() == Some(&b'\n');
        if complete {
            bytes.pop();
        }
        let line = line_index + 1;
        let text = String::from_utf8_lossy(&bytes);
        let record = serde_json::from_str::<Json>(&text);
        if !complete {
            state.repaired_torn_tail = true;
            if record.is_err() {
                break;
            }
        }
        if limits.max_records.is_some_and(|max| line_index >= max) {
            return Err(error("canonical_ledger_resource_limit", "max_records"));
        }
        if bytes.is_empty() {
            return Err(corrupt(format!("blank_line:{line}")));
        }
        let record = record.map_err(|_| corrupt(format!("invalid_json:{line}")))?;
        state.consume(&record, line)?;
        visit(&record)?;
        line_index += 1;
    }
    Ok((state, format!("{:x}", digest.finalize())))
}
pub(super) fn ensure(root: &Path, dir: &Path) -> Result<()> {
    let mut existing = root;
    while !existing.exists() {
        existing = existing
            .parent()
            .ok_or_else(|| error("invalid_input", "rootDir"))?;
    }
    codevalanche_projects::fs::assert_physical_directory(existing)?;
    std::fs::create_dir_all(root)?;
    let target = checked(root, dir, true)?;
    #[cfg(unix)]
    let mut newly_created = Vec::new();
    #[cfg(unix)]
    {
        let mut current = target.as_path();
        while current != root && !current.exists() {
            newly_created.push(current.to_path_buf());
            current = current.parent().unwrap();
        }
    }
    std::fs::create_dir_all(&target)?;
    codevalanche_projects::fs::assert_physical_directory(&target)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for current in newly_created {
            std::fs::set_permissions(current, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}
