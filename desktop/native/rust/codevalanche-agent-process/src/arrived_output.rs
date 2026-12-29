//! What an agent had already written when it was stopped.
//!
//! Ending the helper by force resets its socket. Windows then drops whatever
//! the owner had not read yet, and the reader stops reading while its queue is
//! full. So a Stop first takes over what has arrived, and keeps the reader
//! moving until the helper is gone.
use super::*;

/// The longest a Stop waits for an agent that never pauses.
const LONGEST: Duration = Duration::from_millis(250);
/// Nothing for this long: what the agent had written is here.
const QUIET: Duration = Duration::from_millis(25);
/// How often the closing helper is looked at.
const STEP: Duration = Duration::from_millis(2);

impl AgentProcess {
    /// Deliver the confirmed tail once, in wire order, without collecting it.
    /// The callback runs on the caller's thread and should not block.
    pub fn stop_and_drain_with(&mut self, consume: impl FnMut(ProcessEvent)) -> io::Result<()> {
        let deadline = Instant::now() + LONGEST;
        self.hold_output(QUIET, |quiet| quiet || Instant::now() >= deadline);
        self.close_with(consume)
    }
    pub(super) fn take_until_ended(&mut self) {
        let Some(supervised) = self.supervised.take() else { return };
        self.hold_output(STEP, |_| supervised.is_finished());
        self.supervised = Some(supervised);
    }
    /// Moves output to `pending`, within its limits, until `enough` says so.
    /// `enough` is told whether nothing came during the last `wait`.
    fn hold_output(&mut self, wait: Duration, mut enough: impl FnMut(bool) -> bool) {
        let mut held = self.pending.iter().map(frame_bytes).sum::<usize>();
        while self.pending.len() < HELD_OUTPUT_FRAMES && held <= HELD_OUTPUT_BYTES - OUTPUT_CHUNK {
            let quiet = match self.events.recv_timeout(wait) {
                Ok(frame) => {
                    held += frame_bytes(&frame);
                    self.pending.push_back(frame);
                    false
                }
                Err(mpsc::RecvTimeoutError::Timeout) => true,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            };
            if enough(quiet) {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{s37_turn_answer_tests::over_scripted_helper, *};

    /// A helper that ends as Windows ends one: what the owner has not read
    /// from the socket by then is gone.
    fn ends_like_windows(process: &mut AgentProcess, helper: TcpStream) {
        let (cancel, unread) = (process.cancel.clone(), process.socket.clone());
        process.supervised = Some(thread::spawn(move || {
            while !cancel.load(Ordering::Acquire) {
                thread::yield_now();
            }
            drop(helper);
            let _ = io::copy(&mut unread.as_ref(), &mut io::sink());
            Err(codevalanche_platform::bounded_probe::ProbeError::Cancelled)
        }));
    }

    #[test]
    fn a_stop_keeps_every_line_already_written_when_the_ending_helper_drops_the_rest() {
        let (mut process, mut helper) = over_scripted_helper();
        for line in 0..500u32 {
            write_frame(&mut helper, 1, format!("line {line}\n").as_bytes()).unwrap();
        }
        ends_like_windows(&mut process, helper);
        let lines: Vec<u8> = process.stop_and_drain().unwrap().into_iter().flat_map(|event| match event {
            ProcessEvent::Stdout(bytes) => bytes,
            other => panic!("unexpected {other:?}"),
        }).collect();
        let written: String = (0..500u32).map(|line| format!("line {line}\n")).collect();
        assert_eq!(String::from_utf8(lines).unwrap(), written);
    }

    #[test]
    fn an_agent_that_never_pauses_is_still_stopped_at_once() {
        let (mut process, mut helper) = over_scripted_helper();
        ends_like_windows(&mut process, helper.try_clone().unwrap());
        let (_open, pace) = mpsc::channel::<()>();
        let (cancel, asked) = (process.cancel.clone(), Instant::now());
        let writer = thread::spawn(move || {
            while !cancel.load(Ordering::Acquire) {
                write_frame(&mut helper, 1, b"more\n").unwrap();
                let _ = pace.recv_timeout(Duration::from_millis(1));
            }
            asked.elapsed()
        });
        process.stop_and_drain().unwrap();
        let ended = writer.join().unwrap();
        assert!(ended < Duration::from_secs(2), "the Stop waited {ended:?}");
    }

    /// What the agent writes between the Stop and the end of its helper.
    #[test]
    fn the_reader_keeps_moving_until_the_helper_is_gone() {
        let (mut process, mut helper) = over_scripted_helper();
        let (cancel, unread, listening) = (process.cancel.clone(), process.socket.clone(), process.listening.clone());
        process.supervised = Some(thread::spawn(move || {
            while !cancel.load(Ordering::Acquire) {
                thread::yield_now();
            }
            for line in 0..500u32 {
                write_frame(&mut helper, 1, format!("line {line}\n").as_bytes()).unwrap();
            }
            // Read right after the last line, so it says the reader got there.
            let last = [listening_ports::Listening { pid: 1, port: 1, ipv6: false }];
            write_frame(&mut helper, listening_ports::FRAME, &listening_ports::encode(&last)).unwrap();
            let asked = Instant::now();
            while listening.lock().unwrap().is_empty() && asked.elapsed() < Duration::from_secs(5) {
                thread::yield_now();
            }
            drop(helper);
            let _ = io::copy(&mut unread.as_ref(), &mut io::sink());
            Err(codevalanche_platform::bounded_probe::ProbeError::Cancelled)
        }));
        assert_eq!(process.stop_and_drain().unwrap().len(), 500);
    }

    #[test]
    fn a_stop_that_discards_output_does_not_wait_for_it() {
        // The fastest of a few: a busy computer can only make one slower.
        let fastest = (0..5).map(|_| {
            let (mut process, mut helper) = over_scripted_helper();
            write_frame(&mut helper, 1, b"unwanted\n").unwrap();
            ends_like_windows(&mut process, helper);
            let asked = Instant::now();
            process.stop().unwrap();
            assert!(process.pending.is_empty() && process.closure_confirmed());
            asked.elapsed()
        }).min().unwrap();
        assert!(fastest < QUIET, "the Stop waited {fastest:?} for output nobody wants");
    }
}
