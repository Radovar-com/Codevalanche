//! Muse and Pi read one event per pass. The caller owns cancellation,
//! protocol responses and the adapter-specific close reason.
use codevalanche_agent_process::{redaction, AgentProcess, ProcessEvent};
use std::{collections::VecDeque, io, time::Duration};

pub(super) enum Read {
    Output(Vec<u8>),
    Pending,
    Closed,
}

pub(super) fn receive(process: &mut AgentProcess, stderr: &mut VecDeque<String>) -> Read {
    let exited = process.child_exit_code().is_some();
    let timeout = Duration::from_millis(if exited { 100 } else { 10 });
    classify(process.recv_timeout(timeout), exited, stderr)
}

fn classify(event: io::Result<ProcessEvent>, exited: bool, stderr: &mut VecDeque<String>) -> Read {
    match event {
        Ok(ProcessEvent::Stdout(bytes)) => Read::Output(bytes),
        Ok(ProcessEvent::Stderr(bytes)) => {
            let text = redaction::diagnostic(&String::from_utf8_lossy(&bytes));
            for line in text.lines().filter(|line| !line.trim().is_empty()) {
                stderr.push_back(utf16_prefix(line, 2000));
                if stderr.len() > 64 {
                    stderr.pop_front();
                }
            }
            Read::Pending
        }
        Err(error) if !exited && error.kind() == io::ErrorKind::TimedOut => Read::Pending,
        Ok(ProcessEvent::Exit(_)) | Err(_) => Read::Closed,
    }
}

fn utf16_prefix(value: &str, limit: usize) -> String {
    let mut count = 0;
    value
        .chars()
        .take_while(|c| {
            count += c.len_utf16();
            count <= limit
        })
        .collect()
}
pub(super) fn uuid_like() -> String {
    let bytes: [u8; 16] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_live_timeout_waits_and_buffered_output_survives_exit() {
        let mut tail = VecDeque::new();
        let timeout = || Err(io::Error::from(io::ErrorKind::TimedOut));
        assert!(matches!(classify(timeout(), false, &mut tail), Read::Pending));
        assert!(matches!(classify(timeout(), true, &mut tail), Read::Closed));
        assert!(matches!(classify(Ok(ProcessEvent::Exit(0)), false, &mut tail), Read::Closed));
        let output = Ok(ProcessEvent::Stdout(vec![0, 255]));
        assert!(matches!(classify(output, true, &mut tail), Read::Output(v) if v == [0, 255]));
    }

    #[test]
    fn diagnostic_tail_is_bounded_after_masking_and_never_splits_a_surrogate_pair() {
        let mut tail = VecDeque::new();
        let text = (0..65).map(|i| format!("line {i}\n")).collect::<String>();
        let event = Ok(ProcessEvent::Stderr(format!("{text}\n  \nTOKEN='sample value'").into_bytes()));
        assert!(matches!(classify(event, false, &mut tail), Read::Pending));
        assert_eq!(tail.len(), 64);
        assert_eq!(tail.front().map(String::as_str), Some("line 2"));
        assert!(tail.back().is_some_and(|s| s.contains("[REDACTED]") && !s.contains("sample")));
        assert_eq!(utf16_prefix("a🦊b", 2), "a");
        assert_eq!(utf16_prefix("a🦊b", 3), "a🦊");
        let id = uuid_like();
        assert_eq!(id.len(), 32);
        assert!(id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    }
}
