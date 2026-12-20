//! Minimal standard-alphabet base64, hand-rolled so the PTY data plane adds
//! ZERO third-party dependencies to the trust surface. PTY output is arbitrary
//! bytes (UTF-8 mid-sequence splits, control bytes, raw ANSI); NDJSON is
//! text-only, so the bytes must be encoded rather than lossily stringified.

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encoded length is deterministic: 4 characters per 3 input bytes, padded.
pub fn encoded_len(input_len: usize) -> usize {
    input_len.div_ceil(3) * 4
}

#[expect(
    clippy::indexing_slicing,
    reason = "each alphabet index is masked to six bits, within the 64-symbol table"
)]
pub fn encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(encoded_len(input.len()));
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk.first().copied().unwrap_or(0));
        let b1 = u32::from(chunk.get(1).copied().unwrap_or(0));
        let b2 = u32::from(chunk.get(2).copied().unwrap_or(0));
        let packed = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[(packed >> 18) as usize & 0x3f] as char);
        out.push(ALPHABET[(packed >> 12) as usize & 0x3f] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(packed >> 6) as usize & 0x3f] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[packed as usize & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

fn decode_symbol(symbol: u8) -> Option<u32> {
    match symbol {
        b'A'..=b'Z' => Some((symbol - b'A') as u32),
        b'a'..=b'z' => Some((symbol - b'a') as u32 + 26),
        b'0'..=b'9' => Some((symbol - b'0') as u32 + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Decodes standard-alphabet base64, rejecting wrong length, stray characters,
/// padding anywhere but the final quad's suffix, and nonzero unused pad bits.
pub fn decode(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (index, quad) in bytes.chunks_exact(4).enumerate() {
        let padding = quad.iter().filter(|symbol| **symbol == b'=').count();
        if padding > 2 {
            return None;
        }
        // Padding is only ever a suffix of the final quad.
        let (symbols, suffix) = quad.split_at_checked(4 - padding)?;
        if padding > 0
            && ((index + 1) * 4 != bytes.len() || suffix.iter().any(|symbol| *symbol != b'='))
        {
            return None;
        }
        let mut packed = 0u32;
        for symbol in symbols {
            packed = (packed << 6) | decode_symbol(*symbol)?;
        }
        // RFC 4648 section 3.5: unused bits must be zero in canonical encodings.
        if (padding == 2 && packed & 0x0f != 0) || (padding == 1 && packed & 0x03 != 0) {
            return None;
        }
        packed <<= 6 * padding;
        let [_, first, second, third] = packed.to_be_bytes();
        out.push(first);
        if padding < 2 {
            out.push(second);
        }
        if padding < 1 {
            out.push(third);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_byte_value_at_every_padding_offset() {
        for prefix in 0..3usize {
            let mut payload: Vec<u8> = vec![0xff; prefix];
            payload.extend(0u8..=255u8);
            let encoded = encode(&payload);
            assert_eq!(encoded.len(), encoded_len(payload.len()));
            assert_eq!(decode(&encoded).as_deref(), Some(payload.as_slice()));
        }
    }

    #[test]
    fn rejects_malformed_input_rather_than_guessing() {
        assert_eq!(decode("A"), None, "length must be a multiple of 4");
        assert_eq!(decode("A!=="), None, "stray symbol");
        assert_eq!(decode("=AAA"), None, "padding is a suffix, never a prefix");
        assert_eq!(
            decode("===="),
            None,
            "three pad characters is not decodable"
        );
    }

    #[test]
    fn rejects_padding_before_the_final_quad() {
        for input in ["YQ==Yg==", "YWI=Yw==", "YQ==YWJj", "Zg==Cg==", "Zm8=Cg==", "Zg==Zm9v", "Zm8=Zm9v"] {
            assert_eq!(decode(input), None, "internal padding in {input:?}");
        }
    }

    #[test]
    fn matches_known_vectors() {
        assert_eq!(encode(b""), "");
        assert_eq!(encode(b"f"), "Zg==");
        assert_eq!(encode(b"fo"), "Zm8=");
        assert_eq!(encode(b"foo"), "Zm9v");
        assert_eq!(encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn rejects_nonzero_unused_bits_in_padded_input() {
        for input in ["Zh==", "Zv==", "Zm9=", "Zm/=", "/x==", "//9="] {
            assert_eq!(decode(input), None, "noncanonical pad bits in {input:?}");
        }
        assert_eq!(decode("Zg=="), Some(b"f".to_vec()));
        assert_eq!(decode("Zm8="), Some(b"fo".to_vec()));
    }
}
