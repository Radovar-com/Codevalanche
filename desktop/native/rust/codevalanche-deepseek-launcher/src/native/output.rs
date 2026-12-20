//! Serialize one ACP frame directly into bounded stdout packets.
use super::{ProcessEvent, OUTPUT_CHUNK};
use serde_json::Value;
use std::io::{self, Write};
use std::sync::mpsc::SyncSender;

struct Output<'a> {
    sender: &'a SyncSender<ProcessEvent>,
    packet: Vec<u8>,
}

impl Write for Output<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let n = data.len().min(OUTPUT_CHUNK - self.packet.len());
        if self.packet.capacity() > OUTPUT_CHUNK / 2
            && self.packet.len() + n > self.packet.capacity()
        {
            self.packet.reserve_exact(OUTPUT_CHUNK - self.packet.len());
        }
        self.packet.extend_from_slice(&data[..n]);
        if self.packet.len() == OUTPUT_CHUNK {
            self.flush()?;
        }
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.packet.is_empty() {
            return Ok(());
        }
        let bytes = std::mem::take(&mut self.packet)
            .into_boxed_slice()
            .into_vec();
        self.sender
            .send(ProcessEvent::Stdout(bytes))
            .map_err(|_| io::ErrorKind::BrokenPipe.into())
    }
}

/// The caller holds the frame lock until the newline has been published.
/// A disconnected reader interrupts serialization at the next packet.
pub(super) fn write(sender: &SyncSender<ProcessEvent>, frame: &Value) -> io::Result<()> {
    let mut output = Output {
        sender,
        packet: Vec::new(),
    };
    serde_json::to_writer(&mut output, frame)?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn native_pressure_packet_edges_match_serde_and_keep_the_newline() {
        for size in [
            0,
            1,
            OUTPUT_CHUNK - 4,
            OUTPUT_CHUNK - 3,
            OUTPUT_CHUNK - 2,
            OUTPUT_CHUNK - 1,
            OUTPUT_CHUNK,
            OUTPUT_CHUNK + 1,
            OUTPUT_CHUNK * 2,
        ] {
            for tail in ["", "🧭\r\n\"\\\u{1}"] {
                let frame = Value::String("x".repeat(size) + tail);
                let mut expected = serde_json::to_vec(&frame).unwrap();
                expected.push(b'\n');
                let (sender, receiver) = mpsc::sync_channel(4);
                write(&sender, &frame).unwrap();
                let mut wire = Vec::new();
                for event in receiver.try_iter() {
                    let ProcessEvent::Stdout(bytes) = event else {
                        panic!("unexpected frame")
                    };
                    assert!(!bytes.is_empty() && bytes.capacity() <= OUTPUT_CHUNK);
                    wire.extend(bytes);
                }
                assert!(wire == expected);
            }
        }
    }

    #[test]
    fn native_pressure_reader_drop_interrupts_the_current_frame() {
        let (sender, receiver) = mpsc::sync_channel(1);
        drop(receiver);
        let frame = Value::String("x".repeat(OUTPUT_CHUNK + 1));
        assert!(write(&sender, &frame).is_err());
    }
}
