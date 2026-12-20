use serde_json::Value;
use sha2::{Digest, Sha256};

pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
pub fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut block = [0u8; 64];
    let key = if key.len() > 64 {
        Sha256::digest(key).to_vec()
    } else {
        key.to_vec()
    };
    block[..key.len()].copy_from_slice(&key);
    let mut inner = Sha256::new();
    inner.update(block.map(|x| x ^ 0x36));
    inner.update(data);
    let mut outer = Sha256::new();
    outer.update(block.map(|x| x ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().to_vec()
}
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[usize::from(byte >> 4)] as char);
        out.push(DIGITS[usize::from(byte & 15)] as char);
    }
    out
}
pub fn mac(key: &str, value: &Value) -> String {
    hex(&hmac(key.as_bytes(), stringify(value, true).as_bytes()))
}

/// Canonical bytes of a signed head or audit entry, excluding only the
/// top-level signature. These are normally flat objects. Nested values
/// still use the same recursive canonicalizer as the signer.
pub(super) fn verifies_record(record: &Value, secret: &str) -> Option<bool> {
    let fields = record.as_object()?;
    let signature = fields.get("mac")?.as_str()?;
    let mut keys: Vec<_> = fields.keys().filter(|k| k.as_str() != "mac").collect();
    keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut bytes = Vec::with_capacity(384);
    bytes.push(b'{');
    for (i, key) in keys.into_iter().enumerate() {
        if i > 0 {
            bytes.push(b',');
        }
        serde_json::to_writer(&mut bytes, key).ok()?;
        bytes.push(b':');
        match &fields[key] {
            Value::Null | Value::Bool(_) | Value::String(_) => {
                serde_json::to_writer(&mut bytes, &fields[key]).ok()?
            }
            other => bytes.extend_from_slice(stringify(other, true).as_bytes()),
        }
    }
    bytes.push(b'}');
    Some(mac_matches(signature, &hex(&hmac(secret.as_bytes(), &bytes))))
}

/// Compare every byte of equal-length MACs before deciding whether they match.
pub(super) fn mac_matches(signature: &str, expected: &str) -> bool {
    signature.len() == expected.len()
        && signature
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

/// JSON.stringify's numeric spelling and property order, or the audit's recursive UTF-16 key order.
pub fn stringify(value: &Value, stable: bool) -> String {
    match value {
        Value::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(|v| stringify(v, stable))
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(m) => {
            let mut keys: Vec<_> = m.keys().collect();
            if stable {
                keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            } else {
                fn index(s: &str) -> Option<u32> {
                    s.parse::<u32>()
                        .ok()
                        .filter(|n| *n != u32::MAX && n.to_string() == s)
                }
                keys.sort_by_key(|k| (index(k).is_none(), index(k).unwrap_or(0)));
            }
            format!(
                "{{{}}}",
                keys.into_iter()
                    .map(|k| format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        stringify(&m[k], stable)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if f == 0.0 {
                "0".into()
            } else {
                ryu_js::Buffer::new().format_finite(f).into()
            }
        }
        _ => value.to_string(),
    }
}
pub fn uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h = hex(&b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
pub fn secret() -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let bytes: [u8; 32] = rand::random();
    let mut out = String::new();
    let mut bits = 0u32;
    let mut count = 0;
    for b in bytes {
        bits = (bits << 8) | b as u32;
        count += 8;
        while count >= 6 {
            count -= 6;
            out.push(CHARS[((bits >> count) & 63) as usize] as char);
        }
    }
    if count > 0 {
        out.push(CHARS[((bits << (6 - count)) & 63) as usize] as char);
    }
    out
}
