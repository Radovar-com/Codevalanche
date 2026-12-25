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
