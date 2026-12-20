use crate::scenario::{is_redirect, Scenario};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub const SCENARIO_ID: &str = "T404";
const WITNESS_SCHEMA: &str = "CODEVALANCHE_PLAYLIST_T404_WITNESS_V1";
const WAKE_TRAILER: &str = "This message is from the app, not the owner.";
const RESULT_PREFIX: &str = "QA_T404_RESULT_";

pub fn supports_worker_barrier(scenario_id: &str) -> bool {
    matches!(scenario_id, SCENARIO_ID | "T411" | "T418")
}

#[derive(Clone, Copy)]
pub enum Barrier {
    Coordinator,
    Worker(u8),
}

impl Barrier {
    pub fn released(self, directory: &Path, scenario_id: &str) -> io::Result<bool> {
        let file = match self {
            Self::Coordinator => "release-coordinator".to_owned(),
            Self::Worker(_) if scenario_id == SCENARIO_ID => "release-workers".to_owned(),
            Self::Worker(slot) => format!("release-worker-{slot}"),
        };
        match fs::symlink_metadata(directory.join(file)) {
            Ok(meta) => Ok(meta.is_file()
                && !is_redirect(&meta)
                && (matches!(self, Self::Coordinator) || meta.len() == 0)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }
}

pub enum Event {
    Ready(Barrier),
    Completed(Barrier),
    Wake(Vec<String>),
}

pub fn worker_slot(input: &Value, scenario_id: &str) -> Option<u8> {
    if !supports_worker_barrier(scenario_id) {
        return None;
    }
    let prefix = format!("QA_{scenario_id}_WORKER_");
    let max_slot = if scenario_id == SCENARIO_ID { 5 } else { 8 };
    let mut slots = tokens(input).filter_map(|word| marker_slot(word, &prefix, max_slot));
    let slot = slots.next()?;
    slots.all(|other| other == slot).then_some(slot)
}

pub fn worker_result(scenario_id: &str, slot: u8) -> String {
    format!("QA_{scenario_id}_RESULT_{slot}")
}

pub fn wake_markers(input: &Value) -> Option<Vec<String>> {
    text_parts(input)
        .any(|text| text.contains(WAKE_TRAILER))
        .then(|| {
            tokens(input)
                .filter(|word| marker_slot(word, RESULT_PREFIX, 5).is_some())
                .map(str::to_owned)
                .collect()
        })
}

fn text_parts(input: &Value) -> impl Iterator<Item = &str> {
    input
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
}

fn tokens(input: &Value) -> impl Iterator<Item = &str> {
    text_parts(input)
        .flat_map(|text| text.split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_')))
}

fn marker_slot(word: &str, prefix: &str, max_slot: u8) -> Option<u8> {
    match word.strip_prefix(prefix)?.as_bytes() {
        [digit @ b'1'..=b'8'] if *digit - b'0' <= max_slot => Some(*digit - b'0'),
        _ => None,
    }
}

pub struct Witness {
    file: File,
    pid: u32,
    seq: u64,
}

impl Witness {
    pub fn create(directory: &Path, pid: u32) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(directory.join(format!("t404-witness-{pid}.jsonl")))?;
        Ok(Self { file, pid, seq: 0 })
    }

    pub fn record(&mut self, scenario: &Scenario, turn_id: &str, event: Event) -> io::Result<()> {
        let (kind, barrier, markers) = match event {
            Event::Ready(barrier) => ("ready", barrier, vec![]),
            Event::Completed(barrier) => {
                let markers = match barrier {
                    Barrier::Worker(slot) => vec![worker_result(&scenario.scenario_id, slot)],
                    Barrier::Coordinator => vec![],
                };
                ("completed", barrier, markers)
            }
            Event::Wake(markers) => ("wake", Barrier::Coordinator, markers),
        };
        let (role, slot) = match barrier {
            Barrier::Coordinator => ("coordinator", None),
            Barrier::Worker(slot) => ("worker", Some(slot)),
        };
        self.seq += 1;
        let at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let row = json!({
            "schema": WITNESS_SCHEMA,
            "runId": scenario.run_id,
            "scenarioId": scenario.scenario_id,
            "pid": self.pid,
            "seq": self.seq,
            "turnId": turn_id,
            "atMs": at_ms,
            "type": kind,
            "role": role,
            "slot": slot,
            "markers": markers,
        });
        writeln!(self.file, "{row}")?;
        self.file.flush()
    }
}
