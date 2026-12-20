use crate::scenario::Scenario;
use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA: &str = "CODEVALANCHE_PLAYLIST_MISSION_CLI_JOURNAL_V1";
const WATCHDOG_NUDGE: &str =
    "Status check from the app: continue your task, or say in one line what blocks you.";

pub struct Journal<'a, W> {
    output: W,
    scenario: &'a Scenario,
    pid: u32,
    seq: u64,
}

impl<'a> Journal<'a, File> {
    pub fn create(directory: &Path, scenario: &'a Scenario, pid: u32) -> io::Result<Self> {
        let path = directory.join(format!("mission-cli-{pid}.jsonl"));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        Ok(Self::new(options.open(path)?, scenario, pid))
    }
}

impl<'a, W: Write> Journal<'a, W> {
    pub fn new(output: W, scenario: &'a Scenario, pid: u32) -> Self {
        Self {
            output,
            scenario,
            pid,
            seq: 0,
        }
    }

    pub fn observe_reply(&mut self, request: &Value, reply: &Value) -> io::Result<()> {
        if reply["id"] != request["id"] {
            return Ok(());
        }
        match request["method"].as_str() {
            Some("turn/start") => {
                if let Some(turn) = reply["result"]["turn"]["id"].as_str() {
                    let mode = self.scenario.mode_for(&request["params"]["input"]);
                    let mut row = json!({"type": "turn", "turnId": turn, "mode": mode});
                    if mode.delegates() {
                        row["workerCount"] = json!(self.scenario.workers.len());
                    }
                    self.record(row)?;
                }
            }
            Some("turn/steer") => {
                if let Some(turn) = reply["result"]["turnId"].as_str() {
                    let nudge = request["params"]["input"].as_array().is_some_and(|parts| {
                        parts.len() == 1
                            && parts[0]["type"] == "text"
                            && parts[0]["text"] == WATCHDOG_NUDGE
                    });
                    self.record(json!({"type": "steer", "turnId": turn, "watchdogNudge": nudge}))?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub fn exit(&mut self, reason: &'static str) -> io::Result<()> {
        self.record(json!({"type": "exit", "reason": reason}))
    }

    fn record(&mut self, mut value: Value) -> io::Result<()> {
        self.seq += 1;
        value["schema"] = json!(SCHEMA);
        value["runId"] = json!(self.scenario.run_id);
        value["scenarioId"] = json!(self.scenario.scenario_id);
        value["pid"] = json!(self.pid);
        value["seq"] = json!(self.seq);
        value["atMs"] = json!(SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64);
        writeln!(self.output, "{value}")?;
        self.output.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenario::Mode;

    fn scenario() -> Scenario {
        Scenario {
            run_id: "qa-run".into(),
            scenario_id: "T401".into(),
            mode: Mode::Silent,
            rules: vec![],
            workers: vec![],
        }
    }

    #[test]
    fn journal_proves_the_watchdog_nudge_without_recording_any_input_text() {
        let scenario = scenario();
        let mut bytes = Vec::new();
        let mut log = Journal::new(&mut bytes, &scenario, 42);
        log.observe_reply(
            &json!({"id": 1, "method": "turn/start", "params": {"input": [{"type": "text", "text": "owner-fixture-text"}]}}),
            &json!({"id": 1, "result": {"turn": {"id": "fixture-turn"}}}),
        ).unwrap();
        for (text, valid) in [
            ("owner-correction-text", true),
            (WATCHDOG_NUDGE, false),
            (WATCHDOG_NUDGE, true),
        ] {
            let request = json!({"id": 2, "method": "turn/steer", "params": {"input": [{"type": "text", "text": text}]}});
            let reply = if valid {
                json!({"id": 2, "result": {"turnId": "fixture-turn"}})
            } else {
                json!({"id": 2, "error": {"code": -32000}})
            };
            log.observe_reply(&request, &reply).unwrap();
        }
        log.exit("interrupt").unwrap();
        let text = String::from_utf8(bytes).unwrap();
        for input in [
            "owner-fixture-text",
            "owner-correction-text",
            WATCHDOG_NUDGE,
        ] {
            assert!(!text.contains(input));
        }
        let rows: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 4);
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(row["schema"], SCHEMA);
            assert_eq!(row["runId"], "qa-run");
            assert_eq!(row["scenarioId"], "T401");
            assert_eq!(row["pid"], 42);
            assert_eq!(row["seq"], (index + 1) as u64);
        }
        assert_eq!(rows[0]["type"], "turn");
        assert_eq!(rows[0]["mode"], "silent");
        assert_eq!(rows[1]["watchdogNudge"], false);
        assert_eq!(rows[2]["type"], "steer");
        assert_eq!(rows[2]["watchdogNudge"], true);
        assert_eq!(rows[3]["type"], "exit");
        assert_eq!(rows[3]["reason"], "interrupt");
    }

    #[test]
    fn a_pid_log_is_created_once_in_the_approved_directory() {
        let dir = tempfile::tempdir().unwrap();
        let scenario = scenario();
        let mut log = Journal::create(dir.path(), &scenario, 42).unwrap();
        log.exit("eof").unwrap();
        assert!(dir.path().join("mission-cli-42.jsonl").is_file());
        assert!(Journal::create(dir.path(), &scenario, 42).is_err());
    }
}
