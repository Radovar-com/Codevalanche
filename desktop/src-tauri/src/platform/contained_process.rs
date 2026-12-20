//! Non-Windows containment selection; native details stay in PLATFORM.
use super::*;

#[cfg(unix)]
#[path = "contained_process_posix.rs"]
mod implementation;

#[cfg(not(unix))]
mod implementation {
    use super::*;
    use std::process::{Child, Command, Stdio};

    pub struct ContainedChild {
        child: Child,
        pub pid: u32,
        identity: uuid::Uuid,
    }

    impl ContainedChild {
        pub(crate) fn identity(&self) -> uuid::Uuid { self.identity }
        pub(crate) fn resume(&mut self) -> Result<(), ContainmentError> { Err(ContainmentError::Unsupported) }
        pub(crate) fn never_started_confirmed(&self) -> bool { false }
        pub(crate) fn terminate_and_confirm_empty(&mut self, _timeout: std::time::Duration) -> Result<ContainmentReceipt, ContainmentVerificationError> {
            self.terminate();
            Err(ContainmentVerificationError::Unsupported)
        }
        pub fn exit_code(&self) -> Option<u32> {
            None
        }

        pub fn terminate(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl Drop for ContainedChild {
        fn drop(&mut self) {
            self.terminate();
        }
    }

    pub fn spawn_contained(
        executable: &Path,
        args: &[String],
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<ContainedChild, ContainmentError> {
        let child = Command::new(executable)
            .args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| ContainmentError::Spawn(error.to_string()))?;
        let pid = child.id();
        Ok(ContainedChild { child, pid, identity: uuid::Uuid::new_v4() })
    }

    pub fn create_contained_suspended(_executable: &Path, _args: &[String], _cwd: &Path, _env: &BTreeMap<String, String>) -> Result<ContainedChild, ContainmentError> {
        Err(ContainmentError::Unsupported)
    }
    pub fn create_contained_suspended_piped(_executable:&Path,_args:&[String],_cwd:&Path,_env:&BTreeMap<String,String>)->Result<ContainedPipedChild,ContainmentError>{Err(ContainmentError::Unsupported)}
    pub fn create_contained_suspended_piped_with_identity(_executable:&Path,_args:&[String],_cwd:&Path,_env:&BTreeMap<String,String>,_identity:uuid::Uuid)->Result<ContainedPipedChild,ContainmentError>{Err(ContainmentError::Unsupported)}
    pub fn recover_named_containment(_identity:uuid::Uuid,_root_pid:u32,_timeout:std::time::Duration)->Result<ContainmentReceipt,ContainmentVerificationError>{Err(ContainmentVerificationError::Unsupported)}
    pub fn verify_named_containment_empty(_identity:uuid::Uuid,_root_pid:u32,_timeout:std::time::Duration)->Result<ContainmentReceipt,ContainmentVerificationError>{Err(ContainmentVerificationError::Unsupported)}
}

pub use implementation::*;
