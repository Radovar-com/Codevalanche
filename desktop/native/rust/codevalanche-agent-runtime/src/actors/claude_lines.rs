//! Read each stdout byte once. The existing limit excludes LF, but the
//! collector needs the original line ending for every complete frame.
const MAX_LINE: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct Lines {
    stdout: Vec<u8>,
    remainder: Vec<u8>,
}

impl Lines {
    pub(crate) fn feed(
        &mut self,
        bytes: &[u8],
        eof: bool,
        mut emit: impl FnMut(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        if !self.remainder.is_empty() {
            let previous = std::mem::take(&mut self.remainder);
            self.packet(&previous, &mut emit)?;
        }
        self.packet(bytes, &mut emit)?;
        if eof && !self.stdout.is_empty() {
            let tail = std::mem::take(&mut self.stdout);
            emit(std::str::from_utf8(&tail).map_err(|_| "claude_invalid_utf8")?)?;
        }
        Ok(())
    }

    fn packet(
        &mut self,
        bytes: &[u8],
        emit: &mut impl FnMut(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut consumed = 0;
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            let complete = part.ends_with(b"\n");
            let size = part.len() - usize::from(complete);
            if size > MAX_LINE - self.stdout.len() {
                self.stdout = Vec::new();
                return Err("claude_frame_too_large".into());
            }
            consumed += part.len();
            let line = if complete && self.stdout.is_empty() {
                part
            } else {
                // Appending a newline at the exact limit must not double
                // the allocation to 16 MiB.
                if self.stdout.len() + part.len() > self.stdout.capacity()
                    && self.stdout.capacity() > MAX_LINE / 2
                {
                    self.stdout.reserve_exact(MAX_LINE + 1 - self.stdout.len());
                }
                self.stdout.extend_from_slice(part);
                if !complete {
                    continue;
                }
                &self.stdout
            };
            let delivered = std::str::from_utf8(line)
                .map_err(|_| "claude_invalid_utf8".to_owned())
                .and_then(&mut *emit);
            if self.stdout.capacity() > 64 * 1024 {
                self.stdout = Vec::new();
            } else {
                self.stdout.clear();
            }
            if let Err(error) = delivered {
                // The shutdown drain can still deliver the rest of this
                // single bounded pipe read after a callback failed.
                self.remainder.extend_from_slice(&bytes[consumed..]);
                return Err(error);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const MAX: usize = 8 * 1024 * 1024;

    #[test]
    fn large_cli_frame_releases_capacity_after_delivery() {
        let mut lines = Lines::default();
        let data = [b'x'; 16384];
        let start = std::time::Instant::now();
        for _ in 0..MAX / data.len() {
            lines
                .feed(&data, false, |_| panic!("incomplete frame"))
                .unwrap();
        }
        let mut lengths = vec![];
        lines
            .feed(b"\nend\n", false, |s| {
                lengths.push(s.len());
                Ok(())
            })
            .unwrap();
        eprintln!(
            "8 MiB in 512 reads={:?}, retained={}",
            start.elapsed(),
            lines.stdout.capacity()
        );
        assert_eq!(lengths, vec![MAX + 1, 4]);
        assert!(lines.stdout.capacity() <= 65536);
    }

    #[test]
    fn oversized_line_cannot_reserve_more_than_the_limit() {
        let mut lines = Lines::default();
        let err = lines
            .feed(&vec![b'x'; MAX + 1], false, |_| panic!())
            .unwrap_err();
        assert_eq!(err, "claude_frame_too_large");
        assert!(lines.stdout.capacity() <= MAX);
    }

    #[test]
    fn fragments_keep_utf8_line_endings_and_unterminated_tail() {
        let mut lines = Lines::default();
        let mut received = vec![];
        let mut emit = |s: &str| {
            received.push(s.to_owned());
            Ok(())
        };
        let all = "🌙\r\n\n終\nlast";
        for byte in all.as_bytes() {
            lines.feed(&[*byte], false, &mut emit).unwrap();
        }
        lines.feed(&[], true, &mut emit).unwrap();
        assert_eq!(received, ["🌙\r\n", "\n", "終\n", "last"]);
    }
}

#[test]
fn shutdown_can_take_the_rest_of_a_failed_packet() {
    let mut lines = Lines::default();
    let err = lines.feed(b"first\nterminal\n", false, |_| Err("callback".to_owned()));
    assert_eq!(err.unwrap_err(), "callback");
    let mut tail = String::new();
    lines
        .feed(&[], true, |line| {
            tail.push_str(line);
            Ok(())
        })
        .unwrap();
    assert_eq!(tail, "terminal\n");
}
