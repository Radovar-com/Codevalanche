//! Probe ownership reuses the native CLI lifecycle with a whole-report deadline.
use super::*;
use codevalanche_cli_discovery::{ProbeFailure, ProbeInvocation, ProbeResult, Runtime, StdRuntime};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};
pub struct ScopedRuntime<'a> {
    pub ctx: &'a Context,
    pub cli_id: &'a str,
    pub cancelled: &'a AtomicBool,
    pub deadline: Instant,
}
impl Runtime for ScopedRuntime<'_> {
    fn is_file(&self, path: &str) -> bool {
        StdRuntime.is_file(path)
    }
    fn is_executable(&self, path: &str) -> bool {
        StdRuntime.is_executable(path)
    }
    fn modified_ms(&self, path: &str) -> Option<i64> {
        StdRuntime.modified_ms(path)
    }
    fn read_text(&self, path: &str) -> Option<String> {
        let p = Path::new(path);
        if !p.starts_with(&self.ctx.user_data) {
            return None;
        }
        storage::read_bytes(p, 256 * 1024)
            .ok()
            .flatten()
            .and_then(|b| String::from_utf8(b).ok())
    }
    fn write_text(&mut self, path: &str, text: &str) -> bool {
        let p = Path::new(path);
        p.starts_with(&self.ctx.user_data)
            && storage::write_bytes_atomic(p, text.as_bytes()).is_ok()
    }
    fn run(&mut self, mut invocation: ProbeInvocation) -> ProbeResult {
        let remaining = self
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if self.cancelled.load(Ordering::Acquire) || remaining < 250 {
            return ProbeResult {
                ok: false,
                stdout: String::new(),
                failure: Some(ProbeFailure::Cancelled),
            };
        }
        invocation.timeout_ms = invocation.timeout_ms.min(remaining);
        if self.cli_id == "claude"
            && cfg!(windows)
            && invocation.args.len() == 1
            && ["--version", "--help"].contains(&invocation.args[0].as_str())
            && Path::new(&invocation.executable)
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
        {
            let Some(owned) = crate::accounts::process::owned_executable(
                self.ctx,
                crate::accounts::profiles::Provider::Claude,
            ) else {
                return ProbeResult {
                    ok: false,
                    stdout: String::new(),
                    failure: Some(ProbeFailure::SpawnFailed),
                };
            };
            if !matches!((Path::new(&invocation.executable).canonicalize(),owned.path.canonicalize()),(Ok(a),Ok(b))if a==b)
            {
                return ProbeResult {
                    ok: false,
                    stdout: String::new(),
                    failure: Some(ProbeFailure::SpawnFailed),
                };
            }
            let command = owned.base_command();
            let mut args = command
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            args.extend(invocation.args);
            invocation.executable = command.get_program().to_string_lossy().into_owned();
            invocation.args = args;
            let result =
                codevalanche_cli_discovery::run_probe_with_cancellation(invocation, self.cancelled);
            drop(owned);
            return result;
        }
        codevalanche_cli_discovery::run_probe_with_cancellation(invocation, self.cancelled)
    }
}
