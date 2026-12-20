//! Optimistic transport floor, not a production image proxy.
//! A warm Rust cache must return bytes across the process boundary. This probe
//! does no URL parsing, LRU bookkeeping, sniffing, JSON/base64 or egress work.
use std::io::{self, Read, Write};

fn main() -> io::Result<()> {
    let size: usize = std::env::args().nth(1).expect("size").parse().expect("integer size");
    let mut bytes = vec![0x5a; size];
    bytes[..8].copy_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut request = [0];
    while input.read_exact(&mut request).is_ok() {
        output.write_all(&bytes)?;
        output.flush()?;
    }
    Ok(())
}
