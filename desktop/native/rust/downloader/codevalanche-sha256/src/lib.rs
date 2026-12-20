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

/// Initial hash value H(0) (FIPS 180-4 §5.3.3).
const INITIAL_STATE: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
    0x5be0_cd19,
];

/// Round constants K(0..63) (FIPS 180-4 §4.2.2).
const ROUND_CONSTANTS: [u32; 64] = [
    0x428a_2f98,
    0x7137_4491,
    0xb5c0_fbcf,
    0xe9b5_dba5,
    0x3956_c25b,
    0x59f1_11f1,
    0x923f_82a4,
    0xab1c_5ed5,
    0xd807_aa98,
    0x1283_5b01,
    0x2431_85be,
    0x550c_7dc3,
    0x72be_5d74,
    0x80de_b1fe,
    0x9bdc_06a7,
    0xc19b_f174,
    0xe49b_69c1,
    0xefbe_4786,
    0x0fc1_9dc6,
    0x240c_a1cc,
    0x2de9_2c6f,
    0x4a74_84aa,
    0x5cb0_a9dc,
    0x76f9_88da,
    0x983e_5152,
    0xa831_c66d,
    0xb003_27c8,
    0xbf59_7fc7,
    0xc6e0_0bf3,
    0xd5a7_9147,
    0x06ca_6351,
    0x1429_2967,
    0x27b7_0a85,
    0x2e1b_2138,
    0x4d2c_6dfc,
    0x5338_0d13,
    0x650a_7354,
    0x766a_0abb,
    0x81c2_c92e,
    0x9272_2c85,
    0xa2bf_e8a1,
    0xa81a_664b,
    0xc24b_8b70,
    0xc76c_51a3,
    0xd192_e819,
    0xd699_0624,
    0xf40e_3585,
    0x106a_a070,
    0x19a4_c116,
    0x1e37_6c08,
    0x2748_774c,
    0x34b0_bcb5,
    0x391c_0cb3,
    0x4ed8_aa4a,
    0x5b9c_ca4f,
    0x682e_6ff3,
    0x748f_82ee,
    0x78a5_636f,
    0x84c8_7814,
    0x8cc7_0208,
    0x90be_fffa,
    0xa450_6ceb,
    0xbef9_a3f7,
    0xc671_78f2,
];

const BLOCK_BYTES: usize = 64;

/// Streaming SHA-256. `update` may be called with arbitrary chunk boundaries;
/// the digest is identical to hashing the concatenation in one call (pinned by
/// `streaming_matches_one_shot_at_every_chunk_boundary`).
#[derive(Clone)]
pub struct Sha256 {
    state: [u32; 8],
    block: [u8; BLOCK_BYTES],
    filled: usize,
    total_bytes: u64,
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256 {
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: INITIAL_STATE,
            block: [0u8; BLOCK_BYTES],
            filled: 0,
            total_bytes: 0,
        }
    }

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

    pub fn update(&mut self, data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u64);
        let mut rest = data;

        if self.filled > 0 {
            let take = (BLOCK_BYTES - self.filled).min(rest.len());
            self.block[self.filled..self.filled + take].copy_from_slice(&rest[..take]);
            self.filled += take;
            rest = &rest[take..];
            if self.filled == BLOCK_BYTES {
                let block = self.block;
                compress(&mut self.state, &block);
                self.filled = 0;
            }
        }

        let mut chunks = rest.chunks_exact(BLOCK_BYTES);
        for chunk in &mut chunks {
            let mut block = [0u8; BLOCK_BYTES];
            block.copy_from_slice(chunk);
            compress(&mut self.state, &block);
        }

        let tail = chunks.remainder();
        if !tail.is_empty() {
            self.block[..tail.len()].copy_from_slice(tail);
            self.filled = tail.len();
        }
    }

    /// Finish and return the 32-byte digest (FIPS 180-4 §5.1.1 padding).
    #[must_use]
    pub fn finalize(mut self) -> [u8; 32] {
        // Message length in bits. Messages this crate can be handed are file
        // sized, so the 2^64-bit field cannot overflow in practice; the
        // wrapping form documents that we never silently truncate a length.
        let length_bits = self.total_bytes.wrapping_mul(8);

        // 0x80 then zeros until the block has 56 bytes, then the 64-bit length.
        let mut padding = [0u8; 72];
        padding[0] = 0x80;
        let padding_len = if self.filled < 56 {
            56 - self.filled
        } else {
            120 - self.filled
        };
        self.update(&padding[..padding_len]);
        self.update(&length_bits.to_be_bytes());
        debug_assert_eq!(self.filled, 0, "padding must land on a block boundary");

        let mut digest = [0u8; 32];
        for (slot, word) in digest.chunks_exact_mut(4).zip(self.state.iter()) {
            slot.copy_from_slice(&word.to_be_bytes());
        }
        digest
    }
}

/// Lowercase hex of a 32-byte digest — the only rendering this project uses.
#[must_use]
pub fn to_hex(digest: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    out
}

/// One-shot convenience: lowercase hex digest of `data`.
#[must_use]
pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    to_hex(&hasher.finalize())
}

fn compress(state: &mut [u32; 8], block: &[u8; BLOCK_BYTES]) {
    let mut schedule = [0u32; 64];
    for (slot, word) in schedule.iter_mut().take(16).zip(block.chunks_exact(4)) {
        *slot = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
    }
    for index in 16..64 {
        let a = schedule[index - 15];
        let b = schedule[index - 2];
        let s0 = a.rotate_right(7) ^ a.rotate_right(18) ^ (a >> 3);
        let s1 = b.rotate_right(17) ^ b.rotate_right(19) ^ (b >> 10);
        schedule[index] = schedule[index - 16]
            .wrapping_add(s0)
            .wrapping_add(schedule[index - 7])
            .wrapping_add(s1);
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for (constant, word) in ROUND_CONSTANTS.iter().zip(schedule.iter()) {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let temp1 = h
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(*constant)
            .wrapping_add(*word);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let temp2 = s0.wrapping_add(maj);

        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(temp1);
        d = c;
        c = b;
        b = a;
        a = temp1.wrapping_add(temp2);
    }

    for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
        *slot = slot.wrapping_add(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
