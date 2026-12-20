//! Derived deadlines only. Node remains the sole execution/lease authority.
use codevalanche_fs_journal::{
    atomic::{write_atomic, AtomicWriteOptions},
    FsLimits,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, fs, io::Read, path::PathBuf};

pub const LEAD_MS: i64 = 5_000;
pub const MAX_BYTES: u64 = 1_048_576;
const MAX_INSTANT: i64 = 8_640_000_000_000_000;
const MAX_SAFE: u64 = 9_007_199_254_740_991;
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeadlineKind {
    Schedule,
    Retry,
    Wake,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Deadline {
    pub id: String,
    pub kind: DeadlineKind,
    pub due_at_ms: i64,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClockDocument {
    pub schema: String,
    pub captured_at_ms: i64,
    pub time_zone: String,
    pub scheduled_automations: u64,
    pub pending_wakes: u64,
    pub deadlines: Vec<Deadline>,
}
impl ClockDocument {
    pub fn parse(mut value: Value) -> Result<Self, String> {
        // JSON has one number type: 1, 1.0 and 1e0 have the same Node value.
        let normalize = |value: &mut Value| {
            if let Some(number) = value
                .as_f64()
                .filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= 0.0 && *n <= MAX_SAFE as f64)
            {
                *value = Value::from(number as u64);
            }
        };
        if let Some(row) = value.as_object_mut() {
            for key in ["capturedAtMs", "scheduledAutomations", "pendingWakes"] {
                if let Some(number) = row.get_mut(key) {
                    normalize(number);
                }
            }
            if let Some(entries) = row.get_mut("deadlines").and_then(Value::as_array_mut) {
                for entry in entries {
                    if let Some(number) = entry.get_mut("dueAtMs") {
                        normalize(number);
                    }
                }
            }
        }
        let doc: Self = serde_json::from_value(value).map_err(|_| "automation_clock_invalid")?;
        doc.validate()?;
        Ok(doc)
    }
    pub fn validate(&self) -> Result<(), String> {
        let instant = |v| (0..=MAX_INSTANT).contains(&v);
        let mut ids = BTreeSet::new();
        if self.schema != "codevalanche.automation-clock@1"
            || !instant(self.captured_at_ms)
            || self.time_zone.is_empty()
            || self.time_zone.len() > 128
            || !self
                .time_zone
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_+:/.-".contains(&b))
            || self.scheduled_automations > MAX_SAFE
            || self.pending_wakes > MAX_SAFE
            || self.deadlines.len() > 5_000
            || self.deadlines.iter().any(|row| {
                row.id.is_empty()
                    || row.id.len() > 128
                    || !row
                        .id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                    || !ids.insert(&row.id)
                    || !instant(row.due_at_ms)
            })
        {
            return Err("automation_clock_invalid".into());
        }
        Ok(())
    }
    pub fn wake_at_ms(&self) -> Option<i64> {
        self.deadlines
            .iter()
            .map(|row| row.due_at_ms.saturating_sub(LEAD_MS).max(0))
            .min()
    }
    pub fn plan(&self, now_ms: i64) -> Value {
        let mut entries: Vec<_> = self.deadlines.iter().collect();
        entries.sort_by(|a, b| (a.due_at_ms, &a.id).cmp(&(b.due_at_ms, &b.id)));
        let due: Vec<_> = entries
            .into_iter()
            .filter(|row| row.due_at_ms <= now_ms)
            .map(|row| &row.id)
            .collect();
        json!({"wakeAtMs": self.wake_at_ms(), "dueIds": due})
    }
}
/// The same durable atomic replacement primitive used by native custody.
pub struct ClockStore {
    path: PathBuf,
}
impl ClockStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }
    pub fn read(&self) -> Result<ClockDocument, String> {
        let meta = fs::symlink_metadata(&self.path).map_err(|_| "automation_clock_unreadable")?;
        if !meta.is_file() || meta.len() > MAX_BYTES {
            return Err("automation_clock_unreadable".into());
        }
        let mut bytes = Vec::new();
        fs::File::open(&self.path)
            .map_err(|_| "automation_clock_unreadable")?
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "automation_clock_unreadable")?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err("automation_clock_unreadable".into());
        }
        ClockDocument::parse(
            serde_json::from_slice(&bytes).map_err(|_| "automation_clock_invalid")?,
        )
    }
    pub fn replace(&self, doc: &ClockDocument) -> Result<(), String> {
        doc.validate()?;
        let bytes = serde_json::to_vec(doc).map_err(|_| "automation_clock_invalid")?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err("automation_clock_too_large".into());
        }
        write_atomic(
            &self.path,
            &bytes,
            &AtomicWriteOptions::durable(),
            &FsLimits::default(),
        )
        .map_err(|_| "automation_clock_persist_failed".to_owned())?;
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClockAction {
    Wait,
    WakeFor(i64),
    Reconcile,
}
/// Wall time owns deadlines; monotonic time only detects discontinuities.
pub struct ClockAlarm {
    pub document: ClockDocument,
    wall_ms: i64,
    zone_stamp: String,
}
impl ClockAlarm {
    pub fn new(document: ClockDocument, wall_ms: i64, zone_stamp: String) -> Self {
        Self {
            document,
            wall_ms,
            zone_stamp,
        }
    }
    pub fn action(&self, now_ms: i64, elapsed_ms: i64, zone_stamp: &str) -> ClockAction {
        if zone_stamp != self.zone_stamp
            || (now_ms
                .saturating_sub(self.wall_ms)
                .saturating_sub(elapsed_ms))
            .unsigned_abs()
                > 2_000
        {
            return ClockAction::Reconcile;
        }
        match self
            .document
            .deadlines
            .iter()
            .map(|row| row.due_at_ms)
            .min()
        {
            Some(due) if now_ms >= due.saturating_sub(LEAD_MS) => ClockAction::WakeFor(due),
            _ => ClockAction::Wait,
        }
    }
}
