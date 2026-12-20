use super::{write_frame_to, MAX_FRAME};
use std::io::{self, ErrorKind, Write};

#[derive(Default)]
struct Wire {
    bytes: Vec<u8>,
    calls: usize,
    partial: bool,
    fail_at: Option<usize>,
}

impl Write for Wire {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.calls += 1;
        if self.fail_at == Some(self.bytes.len()) {
            return Err(ErrorKind::BrokenPipe.into());
        }
        if self.partial && self.calls % 2 == 1 {
            return Err(ErrorKind::Interrupted.into());
        }
        let count = if self.partial { 1.min(data.len()) } else { data.len() };
        self.bytes.extend_from_slice(&data[..count]);
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn one_header_write_for_each_uninterrupted_frame() {
    let mut wire = Wire::default();
    for _ in 0..1024 {
        write_frame_to(&mut wire, 1, b"abc").unwrap();
    }
    assert_eq!(wire.bytes, [1, 3, 0, 0, 0, b'a', b'b', b'c'].repeat(1024));
    assert_eq!(wire.calls, 2048);
}

#[test]
fn partial_and_interrupted_writes_preserve_frame_order_and_empty_close() {
    let mut wire = Wire { partial: true, ..Default::default() };
    write_frame_to(&mut wire, 1, b"abc").unwrap();
    write_frame_to(&mut wire, 1, b"z").unwrap();
    write_frame_to(&mut wire, 2, b"").unwrap();
    assert_eq!(wire.bytes, [1, 3, 0, 0, 0, b'a', b'b', b'c', 1, 1, 0, 0, 0, b'z', 2, 0, 0, 0, 0]);
}

#[test]
fn a_broken_pipe_stops_at_the_first_missing_byte() {
    for fail_at in 0..8 {
        let mut wire = Wire { partial: true, fail_at: Some(fail_at), ..Default::default() };
        let err = write_frame_to(&mut wire, 1, b"abc").unwrap_err();
        assert_eq!(err.kind(), ErrorKind::BrokenPipe);
        assert_eq!(wire.bytes, [1, 3, 0, 0, 0, b'a', b'b', b'c'][..fail_at]);
    }
}

#[test]
fn oversized_frames_never_send_a_header() {
    let mut wire = Wire::default();
    let data = vec![b'X'; MAX_FRAME + 1];
    let err = write_frame_to(&mut wire, 1, &data).unwrap_err();
    assert_eq!(err.kind(), ErrorKind::InvalidInput);
    assert_eq!(wire.calls, 0);
    write_frame_to(&mut wire, 1, &data[..MAX_FRAME]).unwrap();
    assert_eq!(&wire.bytes[..5], &[1, 0, 0, 128, 0]);
    assert_eq!(&wire.bytes[5..], &data[..MAX_FRAME]);
}

#[test]
fn unconfirmed_stop_with_open_peer_and_partial_header_or_body_returns() {
    use std::{sync::mpsc, thread, time::Duration};

    for prefix in [&[][..], &[1, 3][..], &[1, 3, 0, 0, 0, b'x'][..]] {
        let (mut process, mut peer) = super::s37_turn_answer_tests::over_scripted_helper();
        // Also simulate a supervisor that failed to confirm containment.
        if prefix.len() > 5 {
            process.supervised = Some(thread::spawn(|| {
                Err(codevalanche_platform::bounded_probe::ProbeError::Containment)
            }));
        }
        super::write_frame(&mut peer, 1, b"private tail").unwrap();
        peer.write_all(prefix).unwrap();
        let (sent, received) = mpsc::channel();
        let stopper = thread::spawn(move || {
            let error = process
                .stop_and_drain_with(|_| panic!("published unconfirmed output"))
                .unwrap_err();
            assert!(!process.closure_confirmed());
            sent.send(error.to_string()).unwrap();
        });
        // The peer must stay connected until stop returns. On a regression
        // close it before joining so the blocked reader is still released.
        let result = received.recv_timeout(Duration::from_secs(2));
        drop(peer);
        stopper.join().unwrap();
        assert_eq!(result.unwrap_or_else(|e| panic!("prefix {prefix:?}: {e}")), super::START_CLOSURE_UNCONFIRMED);
    }
}

#[test]
fn a_large_message_is_chunked_before_the_next_message_and_close() {
    let (mut process, mut peer) = super::s37_turn_answer_tests::over_scripted_helper();
    let limit = Some(std::time::Duration::from_secs(5));
    peer.set_read_timeout(limit).unwrap();
    process.socket.set_write_timeout(limit).unwrap();
    let reader = std::thread::spawn(move || {
        let (kind, first) = super::read_frame(&mut peer).unwrap();
        assert_eq!((kind, first.len()), (1, MAX_FRAME));
        assert!(first.iter().all(|&b| b == b'A'));
        assert_eq!(super::read_frame(&mut peer).unwrap(), (1, b"end".to_vec()));
        assert_eq!(super::read_frame(&mut peer).unwrap(), (1, b"next".to_vec()));
        assert_eq!(super::read_frame(&mut peer).unwrap(), (2, Vec::new()));
    });
    let mut message = vec![b'A'; MAX_FRAME];
    message.extend_from_slice(b"end");
    process.write(&message).unwrap();
    process.write(b"next").unwrap();
    process.close_stdin().unwrap();
    reader.join().unwrap();
}
