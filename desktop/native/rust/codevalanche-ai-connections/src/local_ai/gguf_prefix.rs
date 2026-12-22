//! Inspect only the beginning of the incoming stream. A large tokenizer or an
//! unfamiliar field yields no verdict. The full digest and native loader still run.
use std::io::{Cursor, Read};

fn number<const N: usize>(c: &mut Cursor<&[u8]>) -> Option<[u8; N]> {
    let mut value = [0; N];
    c.read_exact(&mut value).ok()?;
    Some(value)
}
fn string<'a>(c: &mut Cursor<&'a [u8]>) -> Option<&'a str> {
    let n = usize::try_from(u64::from_le_bytes(number(c)?)).ok()?;
    let at = c.position() as usize;
    let end = at.checked_add(n)?;
    let bytes = *c.get_ref();
    c.set_position(end as u64);
    std::str::from_utf8(bytes.get(at..end)?).ok()
}
pub(super) fn architecture(bytes: &[u8]) -> Option<&str> {
    let mut c = Cursor::new(bytes);
    if number::<4>(&mut c)? != *b"GGUF" || !matches!(u32::from_le_bytes(number(&mut c)?), 2 | 3) {
        return None;
    }
    number::<8>(&mut c)?;
    for _ in 0..u64::from_le_bytes(number(&mut c)?).min(256) {
        let key = string(&mut c)?;
        let kind = u32::from_le_bytes(number(&mut c)?);
        if kind == 8 {
            let text = string(&mut c)?;
            if key == "general.architecture" {
                return Some(text);
            }
            if key == "general.type" && matches!(text, "adapter" | "mmproj") {
                return Some("mmproj");
            }
        } else {
            let size = match kind {
                0 | 1 | 7 => 1,
                2 | 3 => 2,
                4..=6 => 4,
                10..=12 => 8,
                _ => return None,
            };
            c.set_position(c.position().checked_add(size)?);
        }
    }
    None
}

// Do not read ahead. Pause/cancel must remain observable even for a slow origin.
pub(super) struct Inspect {
    inner: Box<dyn Read + Send>,
    prefix: Vec<u8>,
    ctx: Option<crate::Context>,
}
impl Inspect {
    pub fn new(inner: Box<dyn Read + Send>, ctx: crate::Context) -> Self {
        Self {
            inner,
            prefix: Vec::new(),
            ctx: Some(ctx),
        }
    }
}
impl Read for Inspect {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let Some(ctx) = self.ctx.as_ref() else {
            return self.inner.read(out);
        };
        let remaining = 65536 - self.prefix.len();
        let limit = out.len().min(remaining);
        let n = self.inner.read(&mut out[..limit])?;
        self.prefix.extend_from_slice(&out[..n]);
        if let Some(arch) = architecture(&self.prefix) {
            if !super::runtime_packs::channel::supports(ctx, arch) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "browse_architecture_unsupported",
                ));
            }
            self.ctx = None;
        } else if n == remaining
            || !self
                .prefix
                .starts_with(&b"GGUF"[..self.prefix.len().min(4)])
        {
            self.ctx = None;
        }
        if self.ctx.is_none() {
            self.prefix = Vec::new();
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_prefix_is_independent_of_repo_metadata() {
        let mut bytes = b"GGUF".to_vec();
        bytes.extend(3u32.to_le_bytes());
        bytes.extend(1u64.to_le_bytes());
        bytes.extend(1u64.to_le_bytes());
        bytes.extend(20u64.to_le_bytes());
        bytes.extend(b"general.architecture");
        bytes.extend(8u32.to_le_bytes());
        bytes.extend(6u64.to_le_bytes());
        bytes.extend(b"dflash");
        assert_eq!(architecture(&bytes), Some("dflash"));
        for i in 0..bytes.len() {
            assert!(architecture(&bytes[..i]).is_none());
        }
        bytes[24..32].copy_from_slice(&u64::MAX.to_le_bytes());
        assert_eq!(architecture(&bytes), None);
    }
}
