//! How the shell reads the one answer of a helper program it started.
use std::io::{self, Read};
use std::process::ChildStdout;
use std::sync::mpsc::{sync_channel, Receiver};

/// Reads the answer beside the caller, who decides how long to wait for it.
/// Bounded at one byte past `limit`, so an answer that is too long is seen as
/// such instead of being cut into something that happens to parse.
pub(crate) fn read_beside(stdout: ChildStdout, limit: usize) -> Receiver<io::Result<Vec<u8>>> {
    let (sender, receiver) = sync_channel(1);
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let outcome = stdout.take(limit as u64 + 1).read_to_end(&mut buffer);
        let _ = sender.send(outcome.map(|_| buffer));
    });
    receiver
}
