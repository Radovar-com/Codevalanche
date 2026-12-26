//! codevalanche-sha256 — SHA-256 (FIPS 180-4), pure safe Rust, ZERO dependencies.
//!
//! Why hand-written rather than a crate: this function is the whole integrity
//! guarantee of the downloader lane. Every dependency added here is a
//! dependency the guarantee rests on. The trade is explicit — we take on the
//! implementation, and in exchange the trust base is the compiler plus this
//! file. The implementation is not self-attested: it is graded against the
//! published FIPS 180-4 / NIST CAVS vectors below, against a streaming-vs-
//! one-shot equivalence property, and from the TypeScript side against
//! `node:crypto` over random bytes (an independent implementation).
//!
//! Not constant-time and not intended to be: SHA-256 over public artifact
//! bytes has no secret input, so there is no timing channel to protect.

#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

/// Shared SHA-512 primitive used by the update verifier and by the downloader's
/// update-artifact lane. Kept here so both Rust authorities grade one
/// implementation rather than carrying parallel hash code.
pub mod sha512;

// The standalone integrity library also builds directly with rustc. Compile
// the wire primitives from their owner and keep resumable transfers here.
#[path = "../../../codevalanche-digest-contract/src/block_buffer.rs"]
mod block_buffer;
#[path = "../../../codevalanche-digest-contract/src/encoding.rs"]
mod encoding;
pub use encoding::to_hex;
include!("../../../codevalanche-digest-contract/src/sha256.rs");

impl Sha256 {
    /// Intermediate state for an authenticated transfer checkpoint.
    pub fn checkpoint(&self) -> ([u32; 8], Vec<u8>, u64) {
        (self.state, self.block[..self.filled].to_vec(), self.total_bytes)
    }

    pub fn resume(state: [u32; 8], tail: &[u8], total_bytes: u64) -> Option<Self> {
        if tail.len() != (total_bytes % BLOCK_BYTES as u64) as usize { return None; }
        let mut block = [0; BLOCK_BYTES];
        block[..tail.len()].copy_from_slice(tail);
        Some(Self { state, block, filled: tail.len(), total_bytes })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_updates_and_resume_keep_partial_and_complete_blocks() {
        let input: Vec<u8> = (0..=255).cycle().take(387).collect();
        let expected = sha256_hex(&input);
        let wide = sha512::sha512_hex(&input);
        for split in [0, 1, 63, 64, 65, 127, 128, 129, 255, 256, 386, 387] {
            let (prefix, rest) = input.split_at(split);
            let mut first = Sha256::new();
            let mut second = sha512::Sha512::new();
            for bytes in [prefix, &[]] {
                first.update(bytes);
                second.update(bytes);
            }
            let (state, pending, total) = first.checkpoint();
            assert_eq!(total, split as u64);
            assert_eq!(pending, &prefix[split - split % 64..]);
            let mut resumed = Sha256::resume(state, &pending, total).unwrap();
            for bytes in rest.chunks(137) {
                resumed.update(bytes);
                second.update(bytes);
            }
            assert_eq!(to_hex(&resumed.finalize()), expected);
            assert_eq!(sha512::to_hex(&second.finalize()), wide);
        }
    }

    /// Published FIPS 180-4 / NIST CAVS vectors. These are third-party
    /// expectations: nothing in this file produced them. Every constant in this
    /// module was additionally re-derived from `node:crypto` (an independent
    /// implementation) before being written down, so none of them is
    /// memory-sourced.
    #[test]
    fn matches_published_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            sha256_hex(
                b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            ),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
    }

    #[test]
    fn matches_the_one_million_a_vector() {
        let mut hasher = Sha256::new();
        let chunk = [b'a'; 1000];
        for _ in 0..1000 {
            hasher.update(&chunk);
        }
        assert_eq!(
            to_hex(&hasher.finalize()),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    /// A streaming hasher whose result depended on chunk boundaries would be
    /// catastrophic for a resumable downloader: the resume path hashes the
    /// artifact in different chunk shapes than the fresh path does.
    #[test]
    fn streaming_matches_one_shot_at_every_chunk_boundary() {
        let data: Vec<u8> = (0..1024u32)
            .map(|i| (i.wrapping_mul(31) & 0xff) as u8)
            .collect();
        let expected = sha256_hex(&data);
        for split in 0..data.len() {
            let mut hasher = Sha256::new();
            hasher.update(&data[..split]);
            hasher.update(&data[split..]);
            assert_eq!(to_hex(&hasher.finalize()), expected, "split at {split}");
        }
    }

    /// The two padding regimes (length fits in this block vs needs another one)
    /// meet at 55/56 bytes. Off-by-one here silently corrupts one input length
    /// in 64, which random testing would rarely surface.
    #[test]
    fn covers_both_padding_regimes_around_the_block_boundary() {
        let expected_55 = "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318";
        let expected_56 = "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a";
        assert_eq!(sha256_hex(&[b'a'; 55]), expected_55);
        assert_eq!(sha256_hex(&[b'a'; 56]), expected_56);
    }

    #[test]
    fn a_single_flipped_bit_changes_the_digest() {
        let mut data = vec![7u8; 4096];
        let before = sha256_hex(&data);
        data[2048] ^= 0x01;
        assert_ne!(sha256_hex(&data), before);
    }

    #[test]
    fn hex_rendering_is_lowercase_and_fixed_width() {
        let digest = [0x0au8; 32];
        let hex = to_hex(&digest);
        assert_eq!(hex.len(), 64);
        assert!(hex
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        assert_eq!(&hex[..2], "0a");
    }
}
