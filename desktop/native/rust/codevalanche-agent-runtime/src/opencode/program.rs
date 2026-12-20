//! The qualified program of an admitted OpenCode run: the stored publisher binary.
//! The file whose bytes were qualified is held; a change before launch refuses
//! the run (`opencode_installation_changed`).
use super::admission::Admitted;
use crate::{ports::QualifiedProgram, AgentError, AgentResult};
use codevalanche_ai_connections as fn2;
use std::path::PathBuf;

pub struct OpenCodeProgram {
    command: PathBuf,
    args: Vec<String>,
    fingerprint: Option<String>,
    _file: Option<std::fs::File>,
}
fn changed() -> AgentError {
    AgentError::new(409, "opencode_installation_changed", "opencode_installation_changed")
}
impl OpenCodeProgram {
    pub fn open(admitted: &Admitted) -> AgentResult<Self> {
        let fingerprint = fn2::accounts::claude::fingerprint(&admitted.command);
        if fingerprint.is_none() {
            return Err(changed());
        }
        Ok(Self { command: admitted.command.clone(), args: admitted.args.clone(), fingerprint, _file: std::fs::File::open(&admitted.command).ok() })
    }
}
impl QualifiedProgram for OpenCodeProgram {
    fn base_command(&self) -> std::process::Command {
        let mut command = std::process::Command::new(&self.command);
        command.args(&self.args);
        command
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.fingerprint.is_some() && fn2::accounts::claude::fingerprint(&self.command) == self.fingerprint {
            Ok(())
        } else {
            Err(changed())
        }
    }
}
