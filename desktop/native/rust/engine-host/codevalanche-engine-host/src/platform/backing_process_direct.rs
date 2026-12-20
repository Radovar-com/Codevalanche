use std::io;
use std::process::{Command, Stdio};
#[cfg(windows)]
use codevalanche_process_supervisor::windows_process;
pub(crate) type BackingChild = std::process::Child;

pub(crate) fn spawn(
    exe: &str,
    args: &[String],
    env: &[(String, String)],
) -> io::Result<BackingChild> {
    let mut command = Command::new(exe);
    command
        .args(args)
        .env_clear()
        .envs(env.iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        windows_process::spawn_hidden(&mut command)
    }
    #[cfg(not(windows))]
    {
        command.spawn()
    }
}

pub(crate) fn cleanup(child: &mut BackingChild) -> io::Result<()> {
    #[cfg(windows)]
    windows_process::terminate_owned_tree(child);
    #[cfg(not(windows))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

pub(crate) fn dispatch(_args: &[String]) -> Option<i32> {
    None
}

pub(crate) fn try_wait(child: &mut BackingChild) -> io::Result<Option<std::process::ExitStatus>> {
    // The previous Windows startup loop handled only Ok(Some(status)); an
    // unreadable poll did not introduce a new startup refusal.
    Ok(child.try_wait().ok().flatten())
}

pub(crate) fn confirm_ready(_child: &mut BackingChild) -> io::Result<()> {
    Ok(())
}

pub(crate) fn cleanup_on_drop(child: &mut BackingChild) {
    if !matches!(child.try_wait(), Ok(Some(_))) {
        let _ = cleanup(child);
    }
}
