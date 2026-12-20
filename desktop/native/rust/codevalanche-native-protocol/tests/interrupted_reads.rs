use std::io::{self, BufReader, Cursor, Read};

use codevalanche_native_protocol::{read_frame, FrameRead};

struct InterruptedReader {
    bytes: Cursor<Vec<u8>>,
    interrupt_at: u64,
    interrupted: bool,
}

impl Read for InterruptedReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if !self.interrupted && self.bytes.position() >= self.interrupt_at {
            self.interrupted = true;
            return Err(io::Error::from(io::ErrorKind::Interrupted));
        }
        self.bytes.read(out)
    }
}

#[test]
fn interrupted_reads_preserve_pending_frames() {
    for interrupt_at in [0, 8] {
        let reader = InterruptedReader {
            bytes: Cursor::new(b"{\"type\":\"ping\",\"id\":7}\n{\"type\":\"ping\",\"id\":8}\n".to_vec()),
            interrupt_at,
            interrupted: false,
        };
        let mut input = BufReader::with_capacity(4, reader);
        assert_eq!(
            read_frame(&mut input),
            FrameRead::Frame("{\"type\":\"ping\",\"id\":7}".to_owned()),
            "interruption at byte {interrupt_at} must not disconnect the client",
        );
        assert_eq!(
            read_frame(&mut input),
            FrameRead::Frame("{\"type\":\"ping\",\"id\":8}".to_owned()),
        );
        assert_eq!(read_frame(&mut input), FrameRead::Eof);
    }
}
