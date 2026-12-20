//! SHA-512 (FIPS 180-4), pure safe Rust, ZERO dependencies — plus the base64
//! rendering electron-builder uses for installer digests.
//!
//! Why hand-written rather than a crate: this function is the whole integrity
//! guarantee of the updater-verification lane, exactly as `codevalanche-sha256` is
//! for the downloader lane, and the same trade is taken deliberately — we own
//! the implementation, and in exchange the trust base is the compiler plus
//! this file.
//!
//! The implementation is not self-attested. Every constant below was DERIVED
//! (integer square/cube roots of the first primes, computed with BigInt in an
//! independent runtime) rather than copied from memory, and the digests are
//! graded three ways: against `node:crypto`-generated vectors pinned in the
//! tests below, against a streaming-vs-one-shot equivalence property, and from
//! the TypeScript grader suite against `node:crypto` over a fresh random
//! artifact on every run — an independent implementation that cannot share a
//! bug with this one.
//!
//! Not constant-time and not intended to be: SHA-512 over public installer
//! bytes has no secret input, so there is no timing channel to protect.

/// Initial hash value H(0) (FIPS 180-4 §5.3.5): fractional bits of the square
/// roots of the first 8 primes.
const INITIAL_STATE: [u64; 8] = [
    0x6a09_e667_f3bc_c908,
    0xbb67_ae85_84ca_a73b,
    0x3c6e_f372_fe94_f82b,
    0xa54f_f53a_5f1d_36f1,
    0x510e_527f_ade6_82d1,
    0x9b05_688c_2b3e_6c1f,
    0x1f83_d9ab_fb41_bd6b,
    0x5be0_cd19_137e_2179,
];

/// Round constants K(0..79) (FIPS 180-4 §4.2.3): fractional bits of the cube
/// roots of the first 80 primes.
const ROUND_CONSTANTS: [u64; 80] = [
    0x428a_2f98_d728_ae22,
    0x7137_4491_23ef_65cd,
    0xb5c0_fbcf_ec4d_3b2f,
    0xe9b5_dba5_8189_dbbc,
    0x3956_c25b_f348_b538,
    0x59f1_11f1_b605_d019,
    0x923f_82a4_af19_4f9b,
    0xab1c_5ed5_da6d_8118,
    0xd807_aa98_a303_0242,
    0x1283_5b01_4570_6fbe,
    0x2431_85be_4ee4_b28c,
    0x550c_7dc3_d5ff_b4e2,
    0x72be_5d74_f27b_896f,
    0x80de_b1fe_3b16_96b1,
    0x9bdc_06a7_25c7_1235,
    0xc19b_f174_cf69_2694,
    0xe49b_69c1_9ef1_4ad2,
    0xefbe_4786_384f_25e3,
    0x0fc1_9dc6_8b8c_d5b5,
    0x240c_a1cc_77ac_9c65,
    0x2de9_2c6f_592b_0275,
    0x4a74_84aa_6ea6_e483,
    0x5cb0_a9dc_bd41_fbd4,
    0x76f9_88da_8311_53b5,
    0x983e_5152_ee66_dfab,
    0xa831_c66d_2db4_3210,
    0xb003_27c8_98fb_213f,
    0xbf59_7fc7_beef_0ee4,
    0xc6e0_0bf3_3da8_8fc2,
    0xd5a7_9147_930a_a725,
    0x06ca_6351_e003_826f,
    0x1429_2967_0a0e_6e70,
    0x27b7_0a85_46d2_2ffc,
    0x2e1b_2138_5c26_c926,
    0x4d2c_6dfc_5ac4_2aed,
    0x5338_0d13_9d95_b3df,
    0x650a_7354_8baf_63de,
    0x766a_0abb_3c77_b2a8,
    0x81c2_c92e_47ed_aee6,
    0x9272_2c85_1482_353b,
    0xa2bf_e8a1_4cf1_0364,
    0xa81a_664b_bc42_3001,
    0xc24b_8b70_d0f8_9791,
    0xc76c_51a3_0654_be30,
    0xd192_e819_d6ef_5218,
    0xd699_0624_5565_a910,
    0xf40e_3585_5771_202a,
    0x106a_a070_32bb_d1b8,
    0x19a4_c116_b8d2_d0c8,
    0x1e37_6c08_5141_ab53,
    0x2748_774c_df8e_eb99,
    0x34b0_bcb5_e19b_48a8,
    0x391c_0cb3_c5c9_5a63,
    0x4ed8_aa4a_e341_8acb,
    0x5b9c_ca4f_7763_e373,
    0x682e_6ff3_d6b2_b8a3,
    0x748f_82ee_5def_b2fc,
    0x78a5_636f_4317_2f60,
    0x84c8_7814_a1f0_ab72,
    0x8cc7_0208_1a64_39ec,
    0x90be_fffa_2363_1e28,
    0xa450_6ceb_de82_bde9,
    0xbef9_a3f7_b2c6_7915,
    0xc671_78f2_e372_532b,
    0xca27_3ece_ea26_619c,
    0xd186_b8c7_21c0_c207,
    0xeada_7dd6_cde0_eb1e,
    0xf57d_4f7f_ee6e_d178,
    0x06f0_67aa_7217_6fba,
    0x0a63_7dc5_a2c8_98a6,
    0x113f_9804_bef9_0dae,
    0x1b71_0b35_131c_471b,
    0x28db_77f5_2304_7d84,
    0x32ca_ab7b_40c7_2493,
    0x3c9e_be0a_15c9_bebc,
    0x431d_67c4_9c10_0d4c,
    0x4cc5_d4be_cb3e_42b6,
    0x597f_299c_fc65_7e2a,
    0x5fcb_6fab_3ad6_faec,
    0x6c44_198c_4a47_5817,
];

const BLOCK_BYTES: usize = 128;

/// Streaming SHA-512. `update` may be called with arbitrary chunk boundaries;
/// the digest is identical to hashing the concatenation in one call (pinned by
/// `streaming_matches_one_shot_at_every_chunk_boundary`).
#[derive(Clone)]
pub struct Sha512 {
    state: [u64; 8],
    block: [u8; BLOCK_BYTES],
    filled: usize,
    total_bytes: u128,
}

impl Default for Sha512 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha512 {
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: INITIAL_STATE,
            block: [0u8; BLOCK_BYTES],
            filled: 0,
            total_bytes: 0,
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u128);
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

    /// Finish and return the 64-byte digest (FIPS 180-4 §5.1.2 padding: 0x80,
    /// zeros, then the message length in bits as a 128-bit big-endian field).
    #[must_use]
    pub fn finalize(mut self) -> [u8; 64] {
        let length_bits = self.total_bytes.wrapping_mul(8);

        // 0x80 then zeros until the block has 112 bytes, then the 16-byte length.
        let mut padding = [0u8; 144];
        padding[0] = 0x80;
        let padding_len = if self.filled < 112 {
            112 - self.filled
        } else {
            240 - self.filled
        };
        self.update(&padding[..padding_len]);
        self.update(&length_bits.to_be_bytes());
        debug_assert_eq!(self.filled, 0, "padding must land on a block boundary");

        let mut digest = [0u8; 64];
        for (slot, word) in digest.chunks_exact_mut(8).zip(self.state.iter()) {
            slot.copy_from_slice(&word.to_be_bytes());
        }
        digest
    }
}

fn compress(state: &mut [u64; 8], block: &[u8; BLOCK_BYTES]) {
    let mut schedule = [0u64; 80];
    for (slot, word) in schedule.iter_mut().take(16).zip(block.chunks_exact(8)) {
        *slot = u64::from_be_bytes([
            word[0], word[1], word[2], word[3], word[4], word[5], word[6], word[7],
        ]);
    }
    for index in 16..80 {
        let a = schedule[index - 15];
        let b = schedule[index - 2];
        let s0 = a.rotate_right(1) ^ a.rotate_right(8) ^ (a >> 7);
        let s1 = b.rotate_right(19) ^ b.rotate_right(61) ^ (b >> 6);
        schedule[index] = schedule[index - 16]
            .wrapping_add(s0)
            .wrapping_add(schedule[index - 7])
            .wrapping_add(s1);
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for (constant, word) in ROUND_CONSTANTS.iter().zip(schedule.iter()) {
        let s1 = e.rotate_right(14) ^ e.rotate_right(18) ^ e.rotate_right(41);
        let ch = (e & f) ^ ((!e) & g);
        let temp1 = h
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(*constant)
            .wrapping_add(*word);
        let s0 = a.rotate_right(28) ^ a.rotate_right(34) ^ a.rotate_right(39);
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

/// Lowercase hex of a 64-byte digest.
#[must_use]
pub fn to_hex(digest: &[u8; 64]) -> String {
    let mut out = String::with_capacity(128);
    for byte in digest {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    out
}

/// One-shot convenience: lowercase hex digest of `data`.
#[must_use]
pub fn sha512_hex(data: &[u8]) -> String {
    let mut hasher = Sha512::new();
    hasher.update(data);
    to_hex(&hasher.finalize())
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding — the rendering electron-builder uses for the
/// `sha512` field of `latest.yml` and of Codevalanche's release manifest. For a
/// 64-byte digest this is always 86 alphabet characters followed by `==`.
#[must_use]
pub fn to_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = chunk.get(1).copied();
        let b2 = chunk.get(2).copied();
        out.push(BASE64_ALPHABET[usize::from(b0 >> 2)] as char);
        out.push(BASE64_ALPHABET[usize::from(((b0 & 0x03) << 4) | (b1.unwrap_or(0) >> 4))] as char);
        match (b1, b2) {
            (Some(b1), Some(b2)) => {
                out.push(BASE64_ALPHABET[usize::from(((b1 & 0x0f) << 2) | (b2 >> 6))] as char);
                out.push(BASE64_ALPHABET[usize::from(b2 & 0x3f)] as char);
            }
            (Some(b1), None) => {
                out.push(BASE64_ALPHABET[usize::from((b1 & 0x0f) << 2)] as char);
                out.push('=');
            }
            (None, _) => {
                out.push('=');
                out.push('=');
            }
        }
    }
    out
}

/// One-shot convenience: base64 SHA-512 of `data`, the electron-builder shape.
#[must_use]
pub fn sha512_base64(data: &[u8]) -> String {
    let mut hasher = Sha512::new();
    hasher.update(data);
    to_base64(&hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Vectors generated with `node:crypto` (an independent implementation) on
    /// 2026-08-07, quoted verbatim — nothing in this file produced them. The
    /// empty/`abc` values also match the published FIPS 180-4 examples.
    #[test]
    fn matches_node_crypto_generated_vectors() {
        assert_eq!(
            sha512_hex(b""),
            "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce\
             47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e"
        );
        assert_eq!(
            sha512_hex(b"abc"),
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a\
             2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
        );
    }

    /// The two padding regimes (length fits in this block vs needs another one)
    /// meet at 111/112 bytes for SHA-512. Off-by-one here silently corrupts one
    /// input length in 128, which random testing would rarely surface. Both
    /// digests were generated with `node:crypto`.
    #[test]
    fn covers_both_padding_regimes_around_the_block_boundary() {
        assert_eq!(
            sha512_hex(&[b'a'; 111]),
            "fa9121c7b32b9e01733d034cfc78cbf67f926c7ed83e82200ef868181969217\
             60b4beff48404df811b953828274461673c68d04e297b0eb7b2b4d60fc6b566a2"
        );
        assert_eq!(
            sha512_hex(&[b'a'; 112]),
            "c01d080efd492776a1c43bd23dd99d0a2e626d481e16782e75d54c2503b5dc32\
             bd05f0f1ba33e568b88fd2d970929b719ecbb152f58f130a407c8830604b70ca"
        );
    }

    /// A streaming hasher whose result depended on chunk boundaries would let a
    /// resumed read and a fresh read of the same installer disagree.
    #[test]
    fn streaming_matches_one_shot_at_every_chunk_boundary() {
        let data: Vec<u8> = (0..1024u32)
            .map(|i| (i.wrapping_mul(31) & 0xff) as u8)
            .collect();
        let expected = sha512_hex(&data);
        for split in 0..data.len() {
            let mut hasher = Sha512::new();
            hasher.update(&data[..split]);
            hasher.update(&data[split..]);
            assert_eq!(to_hex(&hasher.finalize()), expected, "split at {split}");
        }
    }

    #[test]
    fn a_single_flipped_bit_changes_the_digest() {
        let mut data = vec![7u8; 4096];
        let before = sha512_hex(&data);
        data[2048] ^= 0x01;
        assert_ne!(sha512_hex(&data), before);
    }

    /// The base64 rendering is graded against a `node:crypto` `digest("base64")`
    /// vector, which exercises alphabet, ordering and `==` padding at once.
    #[test]
    fn base64_matches_the_node_crypto_rendering() {
        assert_eq!(
            sha512_base64(b"abc"),
            "3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw=="
        );
        let rendered = sha512_base64(b"");
        assert_eq!(rendered.len(), 88);
        assert!(rendered.ends_with("=="));
    }

    #[test]
    fn base64_handles_every_tail_length() {
        assert_eq!(to_base64(b""), "");
        assert_eq!(to_base64(b"f"), "Zg==");
        assert_eq!(to_base64(b"fo"), "Zm8=");
        assert_eq!(to_base64(b"foo"), "Zm9v");
        assert_eq!(to_base64(b"foob"), "Zm9vYg==");
        assert_eq!(to_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(to_base64(b"foobar"), "Zm9vYmFy");
    }
}
