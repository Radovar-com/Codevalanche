//! F-9, `recordCodevalancheDesktopHarnessChoice`: the host's record of which
//! harness each driver was last run with (`<user data>/harness-choices.json`),
//! written once a run's model binding was ratified, so the models route's
//! default follows the person (FN-2 reads it, `models/details.rs`). Ids only;
//! total: a write that fails is a preference not saved, never a run's
//! problem. Replayed against scripts/fn3/harness-choice-oracle.mts.
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;

pub const FORMAT: &str = "codevalanche.desktop.harness_choice_memory.v1";
pub const FILE_NAME: &str = "harness-choices.json";
const MAX_BYTES: usize = 64 * 1024;
const MAX_ROWS: usize = 64;

/// What one write does to the prior document.
#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    /// The prior file is set aside as `<file>.corrupt-*` first.
    pub quarantine: bool,
    /// The new document, or `None` when the memory would not change.
    pub contents: Option<String>,
}

/// `IDENTIFIER_PATTERN`: `/^[a-z0-9][a-z0-9._-]{0,63}$/u`.
fn identifier(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(c))
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

/// `normalizeHarnessChoice`.
fn normalize(value: &Value) -> Option<Value> {
    let record = value.as_object()?;
    let field = |key: &str| record.get(key).and_then(Value::as_str).map(js_trim).unwrap_or("");
    let driver = field("driverId").to_lowercase();
    let harness = field("harnessId").to_lowercase();
    let chosen_at = field("chosenAt");
    if !identifier(&driver) || !identifier(&harness) || chosen_at.is_empty() || crate::steps::js::date_parse(chosen_at).is_none() {
        return None;
    }
    Some(json!({"driverId":driver,"harnessId":harness,"chosenAt":chosen_at}))
}

/// `readCodevalancheDesktopHarnessChoiceMemoryDocument`.
fn read_document(raw: &str) -> Vec<Value> {
    if raw.is_empty() || raw.encode_utf16().count() > MAX_BYTES {
        return vec![];
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else { return vec![] };
    if !parsed.is_object() || parsed["format"] != FORMAT {
        return vec![];
    }
    let Some(rows) = parsed["choices"].as_array() else { return vec![] };
    let mut out: Vec<Value> = vec![];
    for row in rows.iter().take(MAX_ROWS) {
        if let Some(choice) = normalize(row) {
            if !out.iter().any(|seen| seen["driverId"] == choice["driverId"]) {
                out.push(choice);
            }
        }
    }
    out
}

/// The write's decision for `prior` (`None`: no file), pure.
pub fn plan(prior: Option<&str>, driver_id: &str, harness_id: &str, chosen_at: &str) -> Plan {
    let mut memory = vec![];
    let mut quarantine = false;
    if let Some(text) = prior {
        let clean = text.strip_prefix('\u{feff}').unwrap_or(text);
        let valid = serde_json::from_str::<Value>(clean).is_ok_and(|v| v.is_object() && v["format"] == FORMAT && v["choices"].is_array());
        if valid {
            memory = read_document(clean);
        }
        // A document read as empty (too large to read) is kept aside too,
        // never written over with the new row alone.
        let too_large = clean.encode_utf16().count() > MAX_BYTES;
        quarantine = !valid || too_large || clean.len() != text.len();
    }
    let contents = normalize(&json!({"driverId":driver_id,"harnessId":harness_id,"chosenAt":chosen_at})).and_then(|choice| {
        if memory.iter().any(|row| row["driverId"] == choice["driverId"] && row["harnessId"] == choice["harnessId"]) {
            return None;
        }
        let mut merged = vec![choice.clone()];
        merged.extend(memory.into_iter().filter(|row| row["driverId"] != choice["driverId"]));
        merged.truncate(MAX_ROWS);
        Some(format!("{}\n", serde_json::to_string_pretty(&json!({"format":FORMAT,"choices":merged})).ok()?))
    });
    Plan { quarantine, contents }
}

static WRITES: Mutex<()> = Mutex::new(());

/// Records one ratified binding under `user_data_dir`. Never fails; `true`
/// when the document was written.
pub fn record(user_data_dir: &Path, driver_id: &str, harness_id: &str, chosen_at: &str) -> bool {
    if !user_data_dir.is_absolute() {
        return false;
    }
    let _serial = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let file = user_data_dir.join(FILE_NAME);
    let prior = match std::fs::read(&file) {
        Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return false,
    };
    let plan = plan(prior.as_deref(), driver_id, harness_id, chosen_at);
    if plan.quarantine {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        let aside = user_data_dir.join(format!("{FILE_NAME}.corrupt-{}-{}-{}", now.as_millis(), std::process::id(), now.subsec_nanos()));
        if codevalanche_fs_journal::atomic::move_entry(&file, &aside).is_err() {
            return false;
        }
    }
    let Some(contents) = plan.contents else { return false };
    codevalanche_projects::fs::write_atomic(
        &file,
        codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(contents.as_bytes())?)),
    )
    .is_ok()
}
