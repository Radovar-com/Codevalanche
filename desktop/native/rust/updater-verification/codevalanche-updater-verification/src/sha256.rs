//! SHA-256 for the `pinned-sha256` signer-policy mode.
//!
//! The shipped TypeScript staged-install pins the release signer as SHA-256
//! HASHES of the identity (`lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs`
//! hashes the leaf subject and the uppercase thumbprint), so the Rust gate must
//! compute the same hash the same way. Up to 1.1.36 this file carried its own
//! ~190-line copy of the algorithm; it now reads the one implementation, the
//! `codevalanche-sha256` crate this crate already depended on for SHA-512. The
//! FIPS 180-4 vectors below still grade it from here.

/// One-shot SHA-256 digest.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut hasher = codevalanche_sha256::Sha256::new();
    hasher.update(data);
    hasher.finalize()
}

/// Lowercase hex digest, as `createHash('sha256').update(...).digest('hex')`.
pub fn sha256_hex(data: &[u8]) -> String {
    codevalanche_sha256::sha256_hex(data)
}

#[cfg(test)]
#[expect(
    clippy::indexing_slicing,
    reason = "fixed test fixtures intentionally assert successful setup and expected shapes"
)]
mod tests {
    use super::*;

    /// Vectors generated with `node:crypto` (an independent implementation) on
    /// 2026-08-07, quoted verbatim — nothing in this file produced them. The
    /// empty/`abc` values also match the published FIPS 180-4 examples.
    #[test]
    fn matches_node_crypto_generated_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    /// The two padding regimes (length fits in this block vs needs another
    /// one) meet at 55/56 bytes for SHA-256. Both digests were generated with
    /// `node:crypto`.
    #[test]
    fn covers_both_padding_regimes_around_the_block_boundary() {
        assert_eq!(
            sha256_hex(&[b'a'; 55]),
            "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318"
        );
        assert_eq!(
            sha256_hex(&[b'a'; 56]),
            "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a"
        );
    }

    /// The exact identity shapes the product hashes: an X.500 subject and an
    /// uppercase SHA-1 thumbprint, digests generated with the SAME
    /// `createHash('sha256').update(Buffer.from(value,'utf8')).digest('hex')`
    /// call `hashIdentity` in codevalancheDesktopAuthenticodeIdentity.cjs makes.
    #[test]
    fn matches_the_product_hash_identity_vectors() {
        assert_eq!(
            sha256_hex(b"CN=Codevalanche Signing, O=Codevalanche"),
            "6af7b59b251817a7cd977db2afc8fed5e50865f76899b8fff2cc2eac18c22383"
        );
        assert_eq!(
            sha256_hex(b"AABBCCDDEEFF00112233445566778899AABBCCDD"),
            "858ecc683ee48d09b25944c137e858ccc76f30cc8a86eeaee931ce6c699dc87a"
        );
    }

    #[test]
    fn a_single_flipped_bit_changes_the_digest() {
        let mut data = vec![7u8; 512];
        let before = sha256_hex(&data);
        data[256] ^= 0x01;
        assert_ne!(sha256_hex(&data), before);
    }
}
