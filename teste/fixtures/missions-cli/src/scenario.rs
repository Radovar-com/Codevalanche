use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub const SCENARIO_DIRECTORY_ENV: &str = "CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_DIR";
const SCHEMA: &str = "CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1";
const SCENARIO_FILE: &str = "scenario.json";
const MAX_BYTES: u64 = 16 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Normal,
    Silent,
    Crash,
    CrashMidTurn,
    Long,
    InvalidJson,
    Approval,
    Correction,
    Question,
    QuotaLimit,
    Delegate,
    DelegateHold,
    BarrierWorker,
    // Execuție 36 (COR-H) hooks; see protocol_hooks.rs.
    Reply,
    CorrectReply,
    VerifyRead,
    WriteFile,
    WritePdfVerify,
    ApprovalExpires,
}

impl Mode {
    pub fn delegates(self) -> bool {
        matches!(self, Self::Delegate | Self::DelegateHold)
    }

    /// A mode that acts on its own after a delay, so the server keeps a clock.
    pub fn timed(self) -> bool {
        matches!(self, Self::ApprovalExpires)
    }
}

/// The optional values of a hook mode (COR-H). Each is read only by the modes
/// that name it; the scenario refuses a rule whose mode lacks a required one.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Rule {
    pub(crate) contains: String,
    pub(crate) mode: Mode,
    /// `reply`: the whole answer; `correct_reply`: the words to correct;
    /// `write_file` / `write_pdf_verify`: the file name in the working folder.
    #[serde(default)]
    pub(crate) text: Option<String>,
    /// `correct_reply`: what is true now.
    #[serde(default)]
    pub(crate) correction: Option<String>,
    /// `verify_read`: the worker (its title) the Coordinator checks.
    #[serde(default)]
    pub(crate) agent: Option<String>,
    /// `approval_expires`: after how long the CLI settles its own request.
    #[serde(default)]
    pub(crate) expire_after_ms: Option<u64>,
}

impl Default for Mode {
    fn default() -> Self {
        Self::Normal
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Worker {
    pub title: String,
    pub instructions: String,
    /// `"worktree"` or `"folder"`, passed to `missions_start_agents` as is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Document {
    schema: String,
    run_id: String,
    scenario_id: String,
    mode: Mode,
    #[serde(default)]
    rules: Vec<Rule>,
    #[serde(default)]
    workers: Vec<Worker>,
}

pub struct Scenario {
    pub run_id: String,
    pub scenario_id: String,
    pub mode: Mode,
    pub rules: Vec<Rule>,
    pub workers: Vec<Worker>,
}

impl Scenario {
    pub fn read_from(directory: &Path) -> io::Result<(Self, PathBuf)> {
        if !directory.is_absolute() {
            return Err(invalid("scenario directory must be absolute"));
        }
        let directory_meta = fs::symlink_metadata(directory)?;
        if !directory_meta.is_dir() || is_redirect(&directory_meta) {
            return Err(invalid("scenario directory must be a plain directory"));
        }
        let directory = directory.canonicalize()?;
        let path = directory.join(SCENARIO_FILE);
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file()
            || is_redirect(&meta)
            || path.canonicalize()?.parent() != Some(directory.as_path())
        {
            return Err(invalid("scenario must be a plain file in the QA directory"));
        }
        let mut bytes = Vec::new();
        File::open(path)?
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(invalid("scenario is too large"));
        }
        let document: Document = serde_json::from_slice(&bytes)
            .map_err(|_| invalid("scenario JSON does not match the fixture schema"))?;
        if document.schema != SCHEMA
            || !valid_identity(&document.run_id)
            || !valid_identity(&document.scenario_id)
            || document.rules.len() > 32
            || document
                .rules
                .iter()
                .any(|rule| rule.contains.trim().is_empty() || rule.contains.len() > 256)
        {
            return Err(invalid("unsupported scenario schema or rule"));
        }
        let chaos_fault = match document.scenario_id.as_str() {
            "T801" => Some(Mode::Silent),
            "T802" => Some(Mode::CrashMidTurn),
            "T803" => Some(Mode::InvalidJson),
            _ => None,
        };
        let mut modes = std::iter::once(document.mode)
            .chain(document.rules.iter().map(|rule| rule.mode));
        if let Some(fault) = chaos_fault {
            if !document.workers.is_empty() || modes.any(|mode| mode != Mode::Normal && mode != fault) {
                return Err(invalid("unsupported fault or workers in chaos scenario"));
            }
        } else if modes.any(|mode| mode == Mode::CrashMidTurn) {
            return Err(invalid("crash_mid_turn requires scenario T802"));
        }
        let unsupported_barrier = |mode| match mode {
            Mode::DelegateHold => document.scenario_id != crate::t404::SCENARIO_ID,
            Mode::BarrierWorker => !crate::t404::supports_worker_barrier(&document.scenario_id),
            _ => false,
        };
        if unsupported_barrier(document.mode)
            || document.rules.iter().any(|rule| unsupported_barrier(rule.mode))
        {
            return Err(invalid("barrier mode is outside the supported mission scenario"));
        }
        if document.rules.iter().any(|rule| !crate::protocol::hooks::rule_is_complete(rule))
            || document.workers.iter().any(|worker| {
                worker.isolation.as_deref().is_some_and(|kind| kind != "worktree" && kind != "folder")
            })
            || crate::protocol::hooks::needs_rule(document.mode)
        {
            return Err(invalid("hook mode without its value, or an unknown isolation"));
        }
        let delegates =
            document.mode.delegates() || document.rules.iter().any(|rule| rule.mode.delegates());
        if (delegates && document.workers.is_empty())
            || document.workers.len() > 8
            || document.workers.iter().any(|worker| {
                worker.title.trim().is_empty()
                    || worker.title.chars().count() > 120
                    || worker.instructions.trim().is_empty()
                    || worker.instructions.chars().count() > 20_000
            })
        {
            return Err(invalid(
                "delegate requires 1 to 8 workers with valid title and instructions",
            ));
        }
        Ok((
            Self {
                run_id: document.run_id,
                scenario_id: document.scenario_id,
                mode: document.mode,
                rules: document.rules,
                workers: document.workers,
            },
            directory,
        ))
    }

    pub fn quota_released(&self, directory: &Path) -> bool {
        self.scenario_id == "T407"
            && fs::symlink_metadata(directory.join("quota-released"))
                .is_ok_and(|metadata| metadata.is_file() && !is_redirect(&metadata))
    }

    pub fn mode_for(&self, input: &Value) -> Mode {
        self.rule_for(input).map_or(self.mode, |rule| rule.mode)
    }

    /// Whether any declared mode settles on its own after a delay.
    pub fn timed(&self) -> bool {
        self.mode.timed() || self.rules.iter().any(|rule| rule.mode.timed())
    }

    /// The first rule whose words are in the turn's text.
    pub fn rule_for(&self, input: &Value) -> Option<&Rule> {
        self.rules
            .iter()
            .find(|rule| {
                input
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| part["type"] == "text")
                    .filter_map(|part| part["text"].as_str())
                    .filter_map(|text| {
                        if self.scenario_id == "T417" {
                            t417_current_prompt(text)
                        } else {
                            Some(text)
                        }
                    })
                    .any(|text| text.contains(rule.contains.as_str()))
            })
    }
}

// The native handoff prepends JSONL history to the current prompt in one
// Codex text item. T417's trigger rules apply to the current turn only: a
// previous wake (or block) must not become a trigger on the next turn.
fn t417_current_prompt(text: &str) -> Option<&str> {
    const HISTORY_START: &str = "[Earlier conversation history]\n";
    const HISTORY_END: &str = "\n[End of earlier conversation history]\n\n";
    match text.strip_prefix(HISTORY_START) {
        Some(history) => history.split_once(HISTORY_END).map(|(_, current)| current),
        None => Some(text),
    }
}

fn valid_identity(value: &str) -> bool {
    (1..=80).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(crate) fn is_redirect(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn declared_rules_match_text_in_order_and_other_input_uses_default() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(SCENARIO_FILE), json!({
            "schema": SCHEMA, "runId": "qa-unit", "scenarioId": "T401", "mode": "normal",
            "rules": [{"contains": "QA_SILENT", "mode": "silent"}, {"contains": "QA_CRASH", "mode": "crash"}]
        }).to_string()).unwrap();
        let (scenario, _) = Scenario::read_from(dir.path()).unwrap();
        assert_eq!(
            scenario.mode_for(&json!([{"type":"text","text":"QA_CRASH then QA_SILENT"}])),
            Mode::Silent
        );
        assert_eq!(
            scenario.mode_for(&json!([{"type":"text","text":"QA_CRASH"}])),
            Mode::Crash
        );
        assert_eq!(
            scenario.mode_for(&json!([{"type":"localImage","text":"QA_CRASH"}])),
            Mode::Normal
        );
    }

    #[test]
    fn t417_rules_only_consider_the_current_turn_after_native_handoff() {
        const WAKE: &str = "This message is from the app, not the owner.";
        const BLOCK: &str = "QA_T417_COORD_BLOCK";
        let mut scenario = Scenario {
            run_id: "qa-unit".to_owned(),
            scenario_id: "T417".to_owned(),
            mode: Mode::Normal,
            // The runner prepends the first rule to the T417 fixture rules.
            rules: [
                (WAKE, Mode::Normal),
                ("Codevalanche: a message from the conversation", Mode::Normal),
                (BLOCK, Mode::Silent),
                ("QA_DELEGATE_T417", Mode::Delegate),
                ("QA_T417_ASK_", Mode::Question),
            ]
            .into_iter()
            .map(|(contains, mode)| Rule { contains: contains.to_owned(), mode, ..Rule::default() })
            .collect(),
            workers: vec![],
        };
        let turn = |text: &str| json!([{"type": "text", "text": text}]);
        let handoff = |earlier: &str, current: &str| {
            format!(
                "[Earlier conversation history]\n{}\n[End of earlier conversation history]\n\n{current}",
                json!({"role": "user", "text": earlier})
            )
        };
        let blocked = handoff(WAKE, BLOCK);
        assert_eq!(scenario.mode_for(&turn(&blocked)), Mode::Silent);
        assert_eq!(
            scenario.mode_for(&turn(&handoff(WAKE, "Run QA_T417_COORD_BLOCK and remain silent."))),
            Mode::Silent
        );
        assert_eq!(scenario.mode_for(&turn(&handoff(BLOCK, WAKE))), Mode::Normal);
        assert_eq!(scenario.mode_for(&turn(&handoff(BLOCK, "Continue."))), Mode::Normal);
        assert_eq!(
            scenario.mode_for(&turn(&handoff(WAKE, "QA_T417_ASK_A. Ask the fixture question."))),
            Mode::Question
        );
        assert_eq!(scenario.mode_for(&turn(BLOCK)), Mode::Silent);

        // No change to the T404 or T411 barrier contract or other selectors.
        for case in ["T404", "T411"] {
            scenario.scenario_id = case.to_owned();
            assert_eq!(scenario.mode_for(&turn(&blocked)), Mode::Normal);
        }
    }

    #[test]
    fn missing_or_malformed_configuration_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Scenario::read_from(Path::new(".")).is_err());
        assert!(Scenario::read_from(dir.path()).is_err());
        let path = dir.path().join(SCENARIO_FILE);
        for content in [
            json!({"schema": "old", "mode": "normal"}).to_string(),
            json!({"schema": SCHEMA, "runId": "qa-unit", "scenarioId": "T401", "mode": "unknown"}).to_string(),
            json!({"schema": SCHEMA, "runId": "qa-unit", "scenarioId": "T401", "mode": "normal", "command": "external"}).to_string(),
            json!({"schema": SCHEMA, "runId": "qa-unit", "scenarioId": "T401", "mode": "normal", "rules": [{"contains": "", "mode": "crash"}]}).to_string(),
            " ".repeat(MAX_BYTES as usize + 1),
        ] {
            fs::write(&path, content).unwrap();
            assert!(Scenario::read_from(dir.path()).is_err());
        }
    }

    #[test]
    fn delegate_rules_require_a_valid_worker_list() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SCENARIO_FILE);
        let mut config = json!({
            "schema": SCHEMA, "runId": "qa-unit", "scenarioId": "T401", "mode": "normal",
            "rules": [{"contains": "QA_DELEGATE", "mode": "delegate"}],
        });
        fs::write(&path, config.to_string()).unwrap();
        assert!(Scenario::read_from(dir.path()).is_err());
        config["workers"] = json!([{"title": "Worker", "instructions": "QA_AGENT_TACUT"}]);
        fs::write(&path, config.to_string()).unwrap();
        let (scenario, _) = Scenario::read_from(dir.path()).unwrap();
        assert_eq!(scenario.workers.len(), 1);
        assert_eq!(scenario.workers[0].instructions, "QA_AGENT_TACUT");
        assert_eq!(
            scenario.mode_for(&json!([{"type": "text", "text": "QA_DELEGATE"}])),
            Mode::Delegate
        );
        for invalid in [
            json!([{"title": "", "instructions": "text"}]),
            json!([{"title": "title", "instructions": " "}]),
            json!([{"title": "title", "instructions": "text", "command": "external"}]),
            json!(vec![json!({"title": "title", "instructions": "text"}); 9]),
        ] {
            config["workers"] = invalid;
            fs::write(&path, config.to_string()).unwrap();
            assert!(Scenario::read_from(dir.path()).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_scenario_symlink_cannot_read_a_file_outside_the_qa_directory() {
        let qa = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let path = outside.path().join(SCENARIO_FILE);
        fs::write(
            &path,
            json!({"schema": SCHEMA, "runId": "qa-unit", "scenarioId": "T401", "mode": "normal"})
                .to_string(),
        )
        .unwrap();
        std::os::unix::fs::symlink(path, qa.path().join(SCENARIO_FILE)).unwrap();
        assert!(Scenario::read_from(qa.path()).is_err());
    }
}
