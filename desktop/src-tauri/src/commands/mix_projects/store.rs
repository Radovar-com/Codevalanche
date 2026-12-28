//! Profile-private Mix projects. A scope is data to hash, never a path.
//! Only a completed project.json makes an immutable source.mp4 visible.
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use codevalanche_fs_atomic::{
    atomic::{AtomicWrite, AtomicWriteOptions},
    journal_support::WorkspaceFs,
    FsLimits,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[path = "disk.rs"]
mod disk;
#[cfg(test)]
#[path = "tests.rs"]
mod tests;
#[path = "transfer.rs"]
mod transfer;

type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "mix_project_invalid";
const CONFLICT: &str = "mix_project_conflict";
const SOURCE: &str = "mix_project_source";
const CORRUPT: &str = "mix_project_corrupt";
const IO: &str = "mix_project_unavailable";
const MAX_MEDIA: u64 = 320 * 1024 * 1024;
const MAX_RECORD: u64 = 24 * 1024 * 1024;
const CHUNK: usize = 512 * 1024;
const MAX_REVISION: u64 = 9_007_199_254_740_990;

fn check(ok: bool, code: &'static str) -> Result<()> {
    ok.then_some(()).ok_or(code)
}
fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| IO)?
        .as_millis() as u64)
}
fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|v| {
        v.get_version_num() == 4 && v.get_variant() == uuid::Variant::RFC4122 && v.to_string() == id
    })
}
fn scope_key(scope: &str) -> Result<String> {
    const BAD: &str = "mix_project_scope";
    check(scope.len() <= 65536, BAD)?;
    // The Studio composer and its browser recording pass the same five fields:
    // tenant, user, workspace, workspace label/path and conversation.
    let fields: [String; 5] = serde_json::from_str(scope).map_err(|_| BAD)?;
    check(
        fields
            .iter()
            .all(|v| !v.trim().is_empty() && !v.chars().any(char::is_control)),
        BAD,
    )?;
    let canonical = serde_json::to_vec(&fields).map_err(|_| BAD)?;
    Ok(format!("{:x}", Sha256::digest(canonical)))
}
fn good_name(s: &str) -> bool {
    !s.trim().is_empty() && s.encode_utf16().count() <= 256 && !s.chars().any(char::is_control)
}
fn good_file(s: &str) -> bool {
    good_name(s) && !s.contains(['/', '\\', ':']) && !matches!(s, "." | "..")
}

#[derive(Deserialize)]
struct Request {
    scope: String,
    #[serde(flatten)]
    op: Op,
}
#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Op {
    List {},
    Begin {
        name: String,
        file_name: String,
        last_modified: u64,
        size: u64,
        duration_ms: u64,
    },
    Append {
        token: String,
        offset: u64,
        data: String,
    },
    Commit {
        token: String,
        edit: Edit,
    },
    Abort {
        token: String,
    },
    Get {
        id: String,
    },
    Read {
        token: String,
        offset: u64,
    },
    Update {
        id: String,
        revision: u64,
        name: Option<String>,
        edit: Edit,
    },
    Rename {
        id: String,
        revision: u64,
        name: String,
    },
    Delete {
        id: String,
        revision: u64,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Recent {
    version: u8,
    scope: String,
    id: String,
    name: String,
    size: u64,
    duration_ms: u64,
    revision: u64,
    updated_at: u64,
}
impl Recent {
    fn valid(&self, scope: &str, id: &str) -> bool {
        self.version == 2
            && self.scope == scope
            && self.id == id
            && good_name(&self.name)
            && (1..=MAX_MEDIA).contains(&self.size)
            && (1..=300_000).contains(&self.duration_ms)
            && (1..=MAX_REVISION).contains(&self.revision)
            && (1..=8_640_000_000_000_000).contains(&self.updated_at)
    }
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Project {
    recent: Recent,
    file_name: String,
    last_modified: u64,
    sha256: String,
    edit: Edit,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    history: String,
    marker: u64,
    active_platform: String,
}
impl Edit {
    // The renderer's projectCodec validates the full Undo graph before write
    // and after read. Check the version and source binding here independently.
    fn validate(&self, duration: u64) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Header {
            version: u8,
            source_duration_ms: u64,
            present: Current,
        }
        #[derive(Deserialize)]
        struct Current {
            variants: Vec<Variant>,
        }
        #[derive(Deserialize)]
        struct Variant {
            platform: String,
        }
        check(
            self.marker < duration
                && self.history.encode_utf16().take(5_500_001).count() <= 5_500_000,
            INVALID,
        )?;
        let h: Header = serde_json::from_str(&self.history).map_err(|_| INVALID)?;
        check(
            matches!(h.version, 1 | 2)
                && h.source_duration_ms == duration
                && matches!(
                    self.active_platform.as_str(),
                    "youtube" | "shorts" | "tiktok" | "reels"
                )
                && h.present
                    .variants
                    .iter()
                    .any(|v| v.platform == self.active_platform),
            INVALID,
        )
    }
}

// One shell owns the profile. Serialize revision checks and the corresponding
// publish. The transfer registry only holds handles and incremental hashes.
static TRANSFERS: Mutex<Vec<transfer::Transfer>> = Mutex::new(Vec::new());
pub(super) fn execute(profile: &Path, request: Value) -> Result<Value> {
    let Request { scope, op } = serde_json::from_value(request).map_err(|_| INVALID)?;
    let scope = scope_key(&scope)?;
    let mut pending = TRANSFERS.lock().map_err(|_| IO)?;
    pending.retain(|entry| entry.live());
    use Op::*;
    match op {
        Append {
            token,
            offset,
            data,
        } => transfer::append(&mut pending, profile, &scope, &token, offset, data),
        Read { token, offset } => transfer::read(&mut pending, profile, &scope, &token, offset),
        Abort { token } => transfer::abort(&mut pending, profile, &scope, &token),
        op => {
            let disk = disk::Disk::open(profile, scope)?;
            match op {
                List {} => disk.list(),
                Begin {
                    name,
                    file_name,
                    last_modified,
                    size,
                    duration_ms,
                } => {
                    check(
                        good_file(&file_name) && last_modified <= 8_640_000_000_000_000,
                        SOURCE,
                    )?;
                    let recent = Recent {
                        version: 2,
                        id: Uuid::new_v4().to_string(),
                        name,
                        scope: disk.scope.clone(),
                        revision: 1,
                        updated_at: now()?,
                        size,
                        duration_ms,
                    };
                    check(recent.valid(&disk.scope, &recent.id), INVALID)?;
                    transfer::begin(&mut pending, &disk, recent, file_name, last_modified)
                }
                Get { id } => transfer::get(&mut pending, &disk, id),
                Commit { token, edit } => transfer::commit(&mut pending, &disk, token, edit),
                Update {
                    id,
                    revision,
                    name,
                    edit,
                } => disk.change(&id, revision, name, Some(edit)),
                Rename { id, revision, name } => disk.change(&id, revision, Some(name), None),
                Delete { id, revision } => {
                    disk.delete(&id, revision)?;
                    pending.retain(|entry| !entry.matches(profile, &disk.scope, &id));
                    Ok(Value::Null)
                }
                _ => Err(INVALID),
            }
        }
    }
}
