//! The qualified program of an admitted ZCode run: ZCode's own runtime (its
//! Electron with `ELECTRON_RUN_AS_NODE=1`, else the person's `node`) running
//! the person's `zcode.cjs app-server`. The files whose bytes were qualified
//! are held, and any change before the launch refuses the run.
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
#[derive(Clone)]
pub struct ZCodeProgram {
    runtime: PathBuf,
    bundle: PathBuf,
    held: std::sync::Arc<[Held]>,
}
fn changed() -> AgentError {
    AgentError::new(409, "native_third_party_program_changed", "native_third_party_program_changed")
}
impl ZCodeProgram {
    pub fn open(admitted: &Admitted) -> AgentResult<Self> {
        if let Some(extra) = &admitted.extra {
            extra.program.assert_current()?;
            return Ok(extra.program.clone());
        }
        Self::hold(&admitted.installation, false)
    }

    pub(super) fn hold(installation: &super::install::Installation, catalog: bool) -> AgentResult<Self> {
        let runtime = installation.runtime.as_ref().ok_or_else(changed)?;
        let mut paths = vec![&runtime.executable, &installation.bundle_path];
        if catalog {
            paths.extend([&installation.provider_config_path, &installation.builtin_provider_config_path]);
        }
        let held: Vec<Held> = paths.into_iter().map(Held::open).collect();
        if held.iter().any(|h| h.fingerprint.is_none() || (catalog && h._file.is_none())) {
            return Err(changed());
        }
        Ok(Self { runtime: runtime.executable.clone(), bundle: installation.bundle_path.clone(), held: held.into() })
    }
}
impl QualifiedProgram for ZCodeProgram {
    fn base_command(&self) -> std::process::Command {
        let mut command = std::process::Command::new(&self.runtime);
        command.arg(&self.bundle).arg("app-server");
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
