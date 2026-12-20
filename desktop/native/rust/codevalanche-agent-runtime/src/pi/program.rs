//! The qualified program of an admitted Pi run: the stored launch (the person's
//! `node` running the pinned package script, with the owned approval hook).
//! The files whose bytes were qualified are held; a change before launch
//! refuses the run.
use super::admission::Admitted;
use crate::{ports::QualifiedProgram, AgentError, AgentResult};
use codevalanche_ai_connections as fn2;
use std::path::PathBuf;

struct Held {
    path: PathBuf,
    fingerprint: Option<String>,
    _file: Option<std::fs::File>,
}
impl Held {
    fn open(path: &PathBuf) -> Self {
        Self { path: path.clone(), fingerprint: fn2::accounts::claude::fingerprint(path), _file: std::fs::File::open(path).ok() }
    }
    fn current(&self) -> bool {
        self.fingerprint.is_some() && fn2::accounts::claude::fingerprint(&self.path) == self.fingerprint
    }
}
pub struct PiProgram {
    command: PathBuf,
    args: Vec<String>,
    held: Vec<Held>,
}
fn changed() -> AgentError {
    AgentError::new(409, "pi_installation_changed", "pi_installation_changed")
}
impl PiProgram {
    pub fn open(admitted: &Admitted) -> AgentResult<Self> {
        let held: Vec<Held> = admitted.held.iter().map(Held::open).collect();
        if held.iter().any(|h| h.fingerprint.is_none()) {
            return Err(changed());
        }
        Ok(Self { command: admitted.command.clone(), args: admitted.args.clone(), held })
    }
}
impl QualifiedProgram for PiProgram {
    fn base_command(&self) -> std::process::Command {
        let mut command = std::process::Command::new(&self.command);
        command.args(&self.args);
        command
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.held.iter().all(Held::current) {
            Ok(())
        } else {
            Err(changed())
        }
    }
}
