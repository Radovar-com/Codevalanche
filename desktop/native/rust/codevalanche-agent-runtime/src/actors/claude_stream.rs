//! Decode retained CLI output. A single pipe read can contain multiple requests.
use super::{claude_lines, FrameIngress, ProcessEvent};
#[derive(Default)]
struct Utf8Decoder {
    pending: Vec<u8>,
}
impl Utf8Decoder {
    fn push(&mut self, bytes: &[u8], eof: bool) -> Result<String, String> {
        self.pending.extend_from_slice(bytes);
        let consumed = match std::str::from_utf8(&self.pending) {
            Ok(_) => self.pending.len(),
            Err(error) if error.error_len().is_none() && !eof => error.valid_up_to(),
            Err(_) => return Err("claude_invalid_utf8".into()),
        };
        let text = std::str::from_utf8(&self.pending[..consumed])
            .map_err(|_| "claude_invalid_utf8")?
            .to_owned();
        self.pending.drain(..consumed);
        Ok(text)
    }
}

#[derive(Default)]
pub(super) struct ClaudeBytes {
    stdout: claude_lines::Lines,
    stderr: Utf8Decoder,
}
impl ClaudeBytes {
    pub(super) fn event(
        &mut self,
        event: ProcessEvent,
        ctx: &mut FrameIngress<'_>,
    ) -> Result<(), String> {
        self.receive(event, ctx, |_| Ok(true))
    }
    pub(super) fn receive(
        &mut self,
        event: ProcessEvent,
        ctx: &mut FrameIngress<'_>,
        mut check: impl FnMut(&mut FrameIngress<'_>) -> Result<bool, String>,
    ) -> Result<(), String> {
        match event {
            ProcessEvent::Stdout(bytes) => {
                self.stdout.feed(&bytes, false, |text| {
                    if check(ctx)? {
                        ctx.line(text)
                    } else {
                        Ok(())
                    }
                })?;
            }
            ProcessEvent::Stderr(bytes) => {
                if check(ctx)? {
                    ctx.collector
                        .ingest_stderr(&self.stderr.push(&bytes, false)?);
                }
            }
            ProcessEvent::Exit(_) => {}
        }
        Ok(())
    }
    pub(super) fn finish(
        &mut self,
        ctx: &mut FrameIngress<'_>,
        mut check: impl FnMut(&mut FrameIngress<'_>) -> Result<bool, String>,
    ) -> Result<(), String> {
        self.stdout.feed(
            &[],
            true,
            |text| {
                if check(ctx)? {
                    ctx.line(text)
                } else {
                    Ok(())
                }
            },
        )?;
        if !self.stderr.pending.is_empty() && check(ctx)? {
            ctx.collector.ingest_stderr(&self.stderr.push(&[], true)?);
        }
        Ok(())
    }
}
