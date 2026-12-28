use super::*;
use std::io::Write;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationOutcome {
    CanonicalLedgerPresent,
    NoLegacyLedger,
    Published,
    PublishedByAnotherProcess,
}
/// A name this migration, or an older version of it, stages the ledger under.
pub fn is_stage(name: &str) -> bool {
    name.starts_with("turns.jsonl.") && name.ends_with(".migration.tmp")
}
struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
pub fn publish_legacy(
    root: &Path,
    identity: &Identity,
    limits: Limits,
) -> Result<MigrationOutcome> {
    let canonical = paths(root, identity, Domains::Canonical)?;
    if io::length(root, &canonical.ledger_file)? > 0 {
        return Ok(MigrationOutcome::CanonicalLedgerPresent);
    }
    let legacy = paths(root, identity, Domains::Legacy)?;
    if canonical.ledger_file == legacy.ledger_file || io::length(root, &legacy.ledger_file)? == 0 {
        return Ok(MigrationOutcome::NoLegacyLedger);
    }
    // Validate the complete legacy chain before making even a tentative canonical
    // document. Neither current reads nor this migration rewrite the legacy file.
    io::scan(
        root,
        &legacy.ledger_file,
        identity,
        Domains::Legacy,
        limits,
        false,
        false,
        |_| Ok(()),
    )?;
    io::ensure(root, &canonical.ledger_dir)?;
    let file = canonical.ledger_dir.join(format!(
        "turns.jsonl.{}.{}.migration.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let temp = Temporary(io::checked(root, &file, true)?);
    let mut output = codevalanche_fs_atomic::atomic::create_new_private_handle(&temp.0)?;
    let mut mapped = std::collections::BTreeMap::<String, String>::new();
    let mut previous: Option<String> = None;
    io::scan(
        root,
        &legacy.ledger_file,
        identity,
        Domains::Legacy,
        limits,
        false,
        false,
        |row| {
            let old = row.get("digest").text().unwrap();
            let mut next = without(row, &["digest"]);
            insert(&mut next, "identityHash", string(&canonical.identity_hash));
            insert(
                &mut next,
                "prevDigest",
                previous.as_ref().map_or(Json::Null, |s| string(s)),
            );
            if let Some(value) = next.get("baseDigest").text() {
                let digest = mapped
                    .get(&value)
                    .ok_or_else(|| corrupt("legacy_domain_unresolved_reference:baseDigest"))?;
                insert(&mut next, "baseDigest", string(digest));
            }
            for key in ["baseWatermark", "parentWatermark"] {
                if next.get(key).string().is_some() {
                    let (rev, digest) = contract::watermark(next.get(key))?;
                    let digest = mapped.get(&digest).ok_or_else(|| {
                        corrupt(format!("legacy_domain_unresolved_reference:{key}"))
                    })?;
                    insert(&mut next, key, string(&format!("ctv1:{rev}:{digest}")));
                }
            }
            let digest = record_digest(&next, Domains::Canonical);
            mapped.insert(old, digest.clone());
            previous = Some(digest.clone());
            insert(&mut next, "digest", string(&digest));
            let derived = [
                "digest",
                "identityHash",
                "prevDigest",
                "baseDigest",
                "baseWatermark",
                "parentWatermark",
            ];
            if stable_json(&without(row, &derived)) != stable_json(&without(&next, &derived)) {
                return Err(corrupt(format!(
                    "legacy_domain_content_drift:{}",
                    row.get("rev").number().unwrap()
                )));
            }
            output.write_all(next.stringify(false).as_bytes())?;
            output.write_all(b"\n")?;
            Ok(())
        },
    )?;
    output.sync_all()?;
    drop(output);
    // The new domain chain independently verifies before its name is published.
    io::scan(
        root,
        &temp.0,
        identity,
        Domains::Canonical,
        limits,
        false,
        false,
        |_| Ok(()),
    )?;
    let target = io::checked(root, &canonical.ledger_file, true)?;
    // Moved, not linked: with two names even for a moment, a reader would be refused.
    match codevalanche_fs_atomic::atomic::publish_staged_no_replace(&temp.0, &target) {
        Ok(()) => {
            sync_parent(&canonical.ledger_dir);
            Ok(MigrationOutcome::Published)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            // Reuse the fsynced same-directory stage; no whole-journal copy is
            // needed even when an earlier writer left a zero-byte name behind.
            let mut last = None;
            for attempt in 0..5 {
                if io::length(root, &target)? > 0 {
                    return Ok(MigrationOutcome::PublishedByAnotherProcess);
                }
                match codevalanche_fs_atomic::atomic::move_entry(&temp.0, &io::checked(root, &target, true)?) {
                    Ok(()) => {
                        last = None;
                        break;
                    }
                    Err(e) => {
                        last = Some(e);
                        if attempt < 4 {
                            std::thread::sleep(std::time::Duration::from_millis(50));
                        }
                    }
                }
            }
            if let Some(error) = last {
                return Err(error.into());
            }
            sync_parent(&canonical.ledger_dir);
            Ok(MigrationOutcome::Published)
        }
        Err(e) => Err(e.into()),
    }
}
fn sync_parent(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(file) = std::fs::File::open(dir) {
            let _ = file.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}
