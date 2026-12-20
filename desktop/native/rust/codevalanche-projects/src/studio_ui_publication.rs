//! Both draft records are atomically replaced one at a time. The primary file
//! commits their new contents. Until that point readers use the saved sidecar.
use super::{CHOICES, READ_LIMIT};
use crate::{fs, ProjectsError, ProjectsResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{io::{ErrorKind, Read}, path::Path};

const PENDING: &str = ".creator/studio-ui-publication.json";
const PRIMARY: &str = ".creator/studio-ui-state.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Publication {
    next_main_digest: String,
    previous_side: Option<String>,
}

fn read_optional(path: &Path) -> ProjectsResult<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn pending(root: &Path) -> ProjectsResult<Option<Publication>> {
    read_optional(&root.join(PENDING))?.map(|text| serde_json::from_str(&text).map_err(ProjectsError::from)).transpose()
}

fn remove(path: &Path) -> ProjectsResult<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn committed(root: &Path, pending: &Publication) -> ProjectsResult<bool> {
    let file = match std::fs::File::open(root.join(PRIMARY)) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let mut digest = Sha256::new();
    if file.metadata()?.len() > READ_LIMIT { return Ok(false); }
    std::io::copy(&mut file.take(READ_LIMIT), &mut digest)?;
    Ok(format!("{:x}", digest.finalize()) == pending.next_main_digest)
}

pub(super) fn side(root: &Path) -> ProjectsResult<Option<String>> {
    if let Some(record) = pending(root)? {
        if !committed(root, &record)? { return Ok(record.previous_side); }
    }
    read_optional(&root.join(CHOICES))
}

fn write_side(path: &Path, contents: Option<&str>) -> ProjectsResult<()> {
    if let Some(text) = contents { fs::write_atomic(path, text.as_bytes()) } else { remove(path) }
}

/// Complete or undo an interrupted publish before another mutation can replace its witness.
pub(super) fn recover(root: &Path) -> ProjectsResult<()> {
    let Some(record) = pending(root)? else { return Ok(()) };
    if !committed(root, &record)? {
        let path = root.join(CHOICES);
        if read_optional(&path)? != record.previous_side {
            write_side(&path, record.previous_side.as_deref())?;
        }
    }
    remove(&root.join(PENDING))
}

fn file_text(doc: &Value) -> String {
    let mut text = fs::json_stringify(doc, true);
    text.push('\n');
    text
}

pub(super) fn publish(root: &Path, doc: &Value, next_side: &Value, unreadable: bool) -> ProjectsResult<()> {
    let primary = root.join(PRIMARY);
    let side_path = root.join(CHOICES);
    let previous = read_optional(&side_path)?;
    let side = (!next_side.is_null()).then(|| file_text(next_side));
    let main = file_text(doc);
    let write_primary = || -> ProjectsResult<()> {
        if unreadable { super::set_aside(&primary)?; }
        fs::write_atomic(&primary, main.as_bytes())
    };
    if previous == side { return write_primary(); }
    let record = Publication { next_main_digest: format!("{:x}", Sha256::digest(main.as_bytes())), previous_side: previous };
    let pending = root.join(PENDING);
    fs::write_json(&pending, &serde_json::to_value(&record)?)?;
    if let Err(error) = write_side(&side_path, side.as_deref()).and_then(|()| write_primary()) {
        // If rollback is itself refused, the witness still gives readers the
        // prior side. The next mutation must finish recovery before it writes.
        let _ = recover(root);
        return Err(error);
    }
    remove(&pending)
}
