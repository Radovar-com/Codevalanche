//! The qualified program of an admitted connection: the files whose bytes were
//! checked are held, and any change before the launch refuses the run.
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
        let file = std::fs::File::open(path).ok();
        Self {
            path: path.clone(),
            fingerprint: fn2::accounts::claude::fingerprint(path),
            _file: file,
        }
    }
    fn current(&self) -> bool {
        self.fingerprint.is_some()
            && fn2::accounts::claude::fingerprint(&self.path) == self.fingerprint
    }
}
pub struct AcpProgram {
    command: PathBuf,
    args: Vec<String>,
    held: Vec<Held>,
}
impl AcpProgram {
    pub fn open(admitted: &Admitted) -> AgentResult<Self> {
        let held: Vec<Held> = admitted.held.iter().map(Held::open).collect();
        if held.iter().any(|h| h.fingerprint.is_none()) {
            return Err(AgentError::new(
                409,
                "acp_installation_changed",
                "acp_installation_changed",
            ));
        }
        Ok(Self {
            command: admitted.command.clone(),
            args: admitted.args.clone(),
            held,
        })
    }
}
impl QualifiedProgram for AcpProgram {
    fn base_command(&self) -> std::process::Command {
        let mut command = std::process::Command::new(&self.command);
        command.args(&self.args);
        command
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.held.iter().all(Held::current) {
            Ok(())
        } else {
            Err(AgentError::new(
                409,
                "acp_installation_changed",
                "acp_installation_changed",
            ))
        }
    }
}
