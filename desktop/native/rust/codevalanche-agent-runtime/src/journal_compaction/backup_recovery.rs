//! Metadata-only undo for a rollback copy. Every old control file stays on
//! the same volume and the data prefix is never overwritten. Re-entry can
//! restore the previous generation without another payload read or write.
use super::{
    CResult, contained,
    swap::{self, BACKUP_MANIFEST},
};
use codevalanche_agent_durable_writer::RecordVerifier;
use codevalanche_fs_journal::{atomic::sync_dir, io_scope};
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
};

const CONTROLS: [&str; 5] = [
    "events.head.json",
    "anchor.head.json",
    "manifest.json",
    "events.archive-ledger.json",
    BACKUP_MANIFEST,
];
const UNDO: &str = ".backup-undo.";
const BIRTH: &str = ".backup-new.";
const PUBLISHING: &str = "control-publishing";
const DONE: &str = ".backup-done.";
const DOMAIN: &str = "codevalanche.backup-write-undo.v1";

pub(super) struct Undo {
    root: PathBuf,
    dir: PathBuf,
    active: PathBuf,
    done: PathBuf,
    length: u64,
    controls: u8,
    new: bool,
}

impl Undo {
    fn identity(signer: &RecordVerifier, dir: &Path, fields: &str) -> serde_json::Value {
        json!({"logId":signer.manifest()["audit"]["logId"],"backup":dir.file_name().and_then(|n|n.to_str()),"fields":fields})
    }

    fn paths(
        root: &Path,
        dir: &Path,
        signed: &str,
        length: u64,
        controls: u8,
        new: bool,
    ) -> CResult<Self> {
        Ok(Self {
            root: root.to_owned(),
            dir: dir.to_owned(),
            active: contained(root, &dir.join(format!("{UNDO}{signed}")))?,
            done: contained(root, &dir.join(format!("{DONE}{signed}")))?,
            length,
            controls,
            new,
        })
    }

    pub fn begin(
        root: &Path,
        dir: &Path,
        length: u64,
        new: bool,
        signer: &RecordVerifier,
    ) -> CResult<Self> {
        let mut controls = 0;
        for (i, name) in CONTROLS.iter().enumerate() {
            if contained(root, &dir.join(name))?
                .try_exists()
                .map_err(|e| e.to_string())?
            {
                controls |= 1 << i;
            }
        }
        let fields = format!("{length:x}-{controls:x}-{}", u8::from(new));
        let tag = signer.sign(DOMAIN, &Self::identity(signer, dir, &fields));
        let undo = Self::paths(root, dir, &format!("{fields}.{tag}"), length, controls, new)?;
        fs::create_dir(&undo.active).map_err(|e| e.to_string())?;
        sync_dir(dir).map_err(|e| e.to_string())?;
        Ok(undo)
    }

    // One exclusive staging file inside the authenticated undo directory.
    // A kill at any point in the write leaves a name this transaction owns.
    pub fn publish(&self, name: &str, bytes: &[u8], fault: &super::Fault) -> CResult<()> {
        use std::io::Write;
        if !CONTROLS.contains(&name) {
            return Err("backup_control_invalid".into());
        }
        let stage = self.active.join(PUBLISHING);
        let mut file = super::create_new_under(&self.root, &stage)?;
        let middle = bytes.len() / 2;
        file.write_all(&bytes[..middle])
            .map_err(|e| e.to_string())?;
        fault.at("backup-control-part-written")?;
        file.write_all(&bytes[middle..])
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        swap::rename_with_retry(&self.root, &stage, &self.dir.join(name))?;
        sync_dir(&self.dir).map_err(|e| e.to_string())
    }

    pub fn protect_controls(&self) -> CResult<()> {
        for (i, name) in CONTROLS.iter().enumerate() {
            if self.controls & (1 << i) != 0 {
                swap::rename_with_retry(&self.root, &self.dir.join(name), &self.active.join(name))?;
            }
        }
        sync_dir(&self.active).map_err(|e| e.to_string())?;
        sync_dir(&self.dir).map_err(|e| e.to_string())
    }

    fn clean_done(&self) -> CResult<()> {
        for name in CONTROLS {
            let saved = contained(&self.root, &self.done.join(name))?;
            if saved.try_exists().map_err(|e| e.to_string())? {
                io_scope::remove_file(saved).map_err(|e| e.to_string())?;
            }
        }
        fs::remove_dir(&self.done).map_err(|e| e.to_string())?;
        sync_dir(&self.dir).map_err(|e| e.to_string())
    }

    pub fn commit(&self) -> CResult<()> {
        swap::rename_with_retry(&self.root, &self.active, &self.done)?;
        sync_dir(&self.dir).map_err(|e| e.to_string())?;
        self.clean_done()
    }

    pub fn restore(&self) -> CResult<()> {
        let stage = contained(&self.root, &self.active.join(PUBLISHING))?;
        match io_scope::remove_file(stage) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        let copy = contained(&self.root, &self.dir.join("events.jsonl"))?;
        if self.new {
            if copy.try_exists().map_err(|e| e.to_string())? {
                io_scope::remove_file(&copy).map_err(|e| e.to_string())?;
            }
        } else {
            let file = codevalanche_fs_journal::atomic::open_existing_for_write(&copy)
                .map_err(|e| e.to_string())?;
            if file.metadata().map_err(|e| e.to_string())?.len() < self.length {
                return Err("backup_original_prefix_missing".into());
            }
            file.set_len(self.length)
                .and_then(|_| file.sync_all())
                .map_err(|e| e.to_string())?;
        }
        for (i, name) in CONTROLS.iter().enumerate() {
            let saved = contained(&self.root, &self.active.join(name))?;
            let path = contained(&self.root, &self.dir.join(name))?;
            if saved.try_exists().map_err(|e| e.to_string())? {
                swap::rename_with_retry(&self.root, &saved, &path)?;
            } else if self.controls & (1 << i) == 0
                && path.try_exists().map_err(|e| e.to_string())?
            {
                io_scope::remove_file(path).map_err(|e| e.to_string())?;
            }
        }
        sync_dir(&self.dir).map_err(|e| e.to_string())?;
        fs::remove_dir(&self.active).map_err(|e| e.to_string())?;
        sync_dir(&self.dir).map_err(|e| e.to_string())?;
        if self.new {
            fs::remove_dir(&self.dir).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

// A signed sibling survives both empty-directory windows around a first copy.
pub(super) fn birth(root: &Path, dir: &Path, signer: &RecordVerifier) -> CResult<PathBuf> {
    let base = dir.parent().ok_or("backup_directory_invalid")?;
    if dir.try_exists().map_err(|e| e.to_string())? {
        return Err("backup_directory_exists".into());
    }
    let name = dir
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("backup_directory_invalid")?;
    let tag = signer.sign(DOMAIN, &Undo::identity(signer, dir, "birth"));
    let marker = contained(root, &base.join(format!("{BIRTH}{name}.{tag}")))?;
    fs::create_dir(&marker).map_err(|e| e.to_string())?;
    sync_dir(base).map_err(|e| e.to_string())?;
    Ok(marker)
}

pub(super) fn finish_birth(path: &Path) -> CResult<()> {
    let base = path.parent().ok_or("backup_directory_invalid")?;
    sync_dir(base).map_err(|e| e.to_string())?;
    fs::remove_dir(path).map_err(|e| e.to_string())?;
    sync_dir(base).map_err(|e| e.to_string())
}

pub(super) fn recover(root: &Path, signer: &RecordVerifier) -> CResult<()> {
    let base = contained(root, &root.join(swap::BACKUPS_DIR))?;
    let mut births = Vec::new();
    let dirs = io_scope::read_dir(&base).map_err(|e| e.to_string())?;
    for dir in dirs {
        let dir = dir.map_err(|e| e.to_string())?;
        if let Some(signed) = dir.file_name().to_str().and_then(|n| n.strip_prefix(BIRTH)) {
            let (target, tag) = signed.rsplit_once('.').ok_or("backup_birth_invalid")?;
            if !target.starts_with("journal-") || !crate::projection::valid_id(target) {
                return Err("backup_birth_invalid".into());
            }
            let path = contained(root, &base.join(target))?;
            if !signer.verify(DOMAIN, &Undo::identity(signer, &path, "birth"), tag) {
                return Err("backup_birth_invalid".into());
            }
            births.push((contained(root, &dir.path())?, path));
            continue;
        }
        if !dir
            .file_name()
            .to_str()
            .is_some_and(|n| n.starts_with("journal-"))
        {
            continue;
        }
        let dir = contained(root, &dir.path())?;
        for entry in io_scope::read_dir(&dir)
            .map_err(|e| e.to_string())?
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?
        {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some((completed, signed)) = name
                .strip_prefix(UNDO)
                .map(|s| (false, s))
                .or_else(|| name.strip_prefix(DONE).map(|s| (true, s)))
            else {
                continue;
            };
            let invalid = "backup_undo_signature_invalid";
            let (fields, tag) = signed.split_once('.').ok_or(invalid)?;
            if !signer.verify(DOMAIN, &Undo::identity(signer, &dir, fields), tag) {
                return Err(invalid.into());
            }
            let parts: Vec<_> = fields.split('-').collect();
            let [len, mask, new] = parts.as_slice() else {
                return Err(invalid.into());
            };
            let length = u64::from_str_radix(len, 16).map_err(|_| invalid)?;
            let controls = u8::from_str_radix(mask, 16).map_err(|_| invalid)?;
            let undo = Undo::paths(root, &dir, signed, length, controls, *new == "1")?;
            if completed {
                undo.clean_done()?;
            } else {
                undo.restore()?;
            }
        }
    }
    for (marker, dir) in births {
        if dir.try_exists().map_err(|e| e.to_string())? && !dir.join(BACKUP_MANIFEST).is_file() {
            // Remove only an empty directory explicitly named by the signed birth.
            fs::remove_dir(&dir).map_err(|e| e.to_string())?;
        }
        finish_birth(&marker)?;
    }
    // A failed first copy may have been the only entry blocking retirement.
    if io_scope::read_dir(&base)
        .map_err(|e| e.to_string())?
        .next()
        .is_none()
    {
        fs::remove_dir(base).map_err(|e| e.to_string())?;
    }
    Ok(())
}
