//! What is kept of a command's output while Git writes it.
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, io::{BufRead, BufReader, Read}, time::Duration};

/// The most that is kept of what a command says beside its answer.
const MESSAGES: usize = 1024 * 1024;
/// The last line of each count that `--progress` shows.
const COUNTS: [&str; 11] = [
    "Enumerating objects:", "Counting objects:", "Compressing objects:", "Writing objects:", "Receiving objects:",
    "Resolving deltas:", "Updating files:", "Filtering content:", "Unpacking objects:", "Delta compression using", "Total ",
];

/// How long a fetch or push of the panel may take. It holds the project all
/// that time, so it cannot go on for as long as it moves data.
pub(super) const TRANSFER_LIMIT: Duration = Duration::from_secs(120);

/// The most that one answer may hold. A list of the whole index is longer
/// than this in a project of about 110,000 files, so its readers say below
/// which entries they need and the others are never held.
pub(super) const LIMIT: usize = 16 * 1024 * 1024;
/// Every entry of the index, for `Keep::Links` and `Keep::IndexWithout`.
pub(super) const INDEX: [&str; 3] = ["ls-files", "--stage", "-z"];

pub(super) enum Keep {
    All,
    /// Only a hash of the output.
    Fingerprint,
    /// From `INDEX`: the repositories inside this one, and `.gitmodules`.
    Links,
    /// From `INDEX`: a hash of every entry but the ones of these files.
    IndexWithout(BTreeSet<String>),
}

impl Keep {
    /// Reads to the end, or to just over the limit.
    pub(super) fn read(self, mut out: impl Read) -> Vec<u8> {
        let mut kept = vec![];
        match self {
            Self::All => {
                let _ = out.take(LIMIT as u64 + 1).read_to_end(&mut kept);
                kept
            }
            Self::Fingerprint => {
                let mut hash = Sha256::new();
                let mut buffer = [0u8; 65536];
                while let Ok(n @ 1..) = out.read(&mut buffer) {
                    hash.update(&buffer[..n]);
                }
                named(hash)
            }
            Self::Links => {
                records(out, |record, path| {
                    if record.starts_with(b"160000 ") || path == b".gitmodules" {
                        kept.extend_from_slice(record);
                    }
                    kept.len() <= LIMIT
                });
                kept
            }
            Self::IndexWithout(files) => {
                let mut hash = Sha256::new();
                records(out, |record, path| {
                    if !files.contains(String::from_utf8_lossy(path).as_ref()) {
                        hash.update(record);
                    }
                    true
                });
                named(hash)
            }
        }
    }
}

/// The messages of a transfer without its counts; `heard` runs each time Git
/// or the remote says anything, a count included.
pub(super) fn messages(mut from: impl Read, heard: impl Fn()) -> Vec<u8> {
    let (mut kept, mut line, mut buffer) = (vec![], vec![], [0u8; 8192]);
    let mut keep = |line: &mut Vec<u8>| {
        let words = line.strip_prefix(b"remote: ").unwrap_or(line);
        if !COUNTS.iter().any(|count| words.starts_with(count.as_bytes())) && kept.len() + line.len() <= MESSAGES {
            kept.extend_from_slice(line);
        }
        line.clear();
    };
    while let Ok(n @ 1..) = from.read(&mut buffer) {
        heard();
        for &byte in &buffer[..n] {
            // A lone return means that the line is written over.
            if line.last() == Some(&b'\r') && byte != b'\n' {
                line.clear();
            }
            if line.len() < MESSAGES {
                line.push(byte);
            }
            if byte == b'\n' {
                keep(&mut line);
            }
        }
    }
    keep(&mut line);
    kept
}

/// What a transfer run with `--progress` said, without its counts.
pub fn transfer_messages(said: &str) -> String {
    String::from_utf8_lossy(&messages(said.as_bytes(), || {})).into_owned()
}

fn named(hash: Sha256) -> Vec<u8> {
    format!("sha256:{:x}", hash.finalize()).into_bytes()
}

/// Gives each entry with its end, and its path, until `more` says no.
fn records(out: impl Read, mut more: impl FnMut(&[u8], &[u8]) -> bool) {
    let mut out = BufReader::with_capacity(65536, out);
    let mut record = vec![];
    while out.read_until(0, &mut record).is_ok_and(|n| n > 0) {
        let path = record.iter().position(|b| *b == b'\t').map_or(&[][..], |tab| &record[tab + 1..]);
        if !more(&record, path.strip_suffix(b"\0").unwrap_or(path)) {
            return;
        }
        record.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Gives one byte at a time.
    struct Slow<'a>(&'a [u8]);
    impl Read for Slow<'_> {
        fn read(&mut self, to: &mut [u8]) -> std::io::Result<usize> {
            let n = to.len().min(1);
            self.0.read(&mut to[..n])
        }
    }

    #[test]
    fn a_transfer_keeps_its_messages_and_not_its_counts() {
        let heard = std::cell::Cell::new(0);
        let said = "Writing objects:  50% (1/2)\rWriting objects: 100% (2/2), done.\nremote: Resolving deltas: 100% (1/1)\rremote: error: GH001: Large files detected.\r\n ! [remote rejected] main\nfatal: the end";
        let kept = messages(Slow(said.as_bytes()), || heard.set(heard.get() + 1));
        assert_eq!(String::from_utf8(kept).unwrap(), "remote: error: GH001: Large files detected.\r\n ! [remote rejected] main\nfatal: the end");
        assert_eq!(heard.get(), said.len());
    }

    #[test]
    fn links_are_found_wherever_the_reads_end() {
        let long = "d/".repeat(50_000);
        let index = format!("100644 a 0\ta\t160000 \x00100644 b 0\t.gitmodules\x00160000 c 2\t{long}\x00100644 d 0\td\x00160000 e 0\tlast");
        let kept = format!("100644 b 0\t.gitmodules\x00160000 c 2\t{long}\x00160000 e 0\tlast");
        assert!(Keep::Links.read(Slow(index.as_bytes())) == kept.as_bytes());
        assert!(Keep::Links.read(index.as_bytes()) == kept.as_bytes());
    }

    #[test]
    fn a_change_of_any_other_entry_is_noticed() {
        let hash = |index: &str| Keep::IndexWithout(BTreeSet::from(["mine".to_owned()])).read(Slow(index.as_bytes()));
        let before = hash("100644 a 0\tmine\x00100644 b 0\tother\0");
        assert_eq!(before, hash("100644 c 0\tmine\x00100644 b 0\tother\0"));
        assert_eq!(before, hash("100644 b 0\tother\0"));
        for changed in ["100644 c 0\tother\0", "100755 b 0\tother\0", "100644 b 0\tother2\0", "100644 b 0\tother\x00100644 b 0\tnew\0", ""] {
            assert_ne!(before, hash(changed), "{changed:?}");
        }
    }
}
