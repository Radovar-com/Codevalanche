//! Deterministic stored ZIP writer for the reviewed diagnostic snapshot.
use crate::desktop_diagnostic_redaction::scan;
use crate::studio_app_ui_state::js_json::JsValue as J;
use std::collections::HashSet;
const MAX: usize = 2 * 1024 * 1024;
fn string(value: Option<&J>) -> Option<&[u16]> {
    match value? {
        J::String(s) => Some(s),
        _ => None,
    }
}
fn safe_name(name: &str) -> bool {
    if name.contains("..") || !name.is_ascii() {
        return false;
    }
    let segments: Vec<_> = name.split('/').collect();
    if segments.is_empty() || segments.len() > 2 {
        return false;
    }
    if segments.iter().any(|s| {
        s.is_empty()
            || !s.as_bytes()[0].is_ascii_lowercase() && !s.as_bytes()[0].is_ascii_digit()
            || !s
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c))
    }) {
        return false;
    }
    let Some((_, extension)) = segments.last().unwrap().rsplit_once('.') else {
        return false;
    };
    !extension.is_empty()
        && extension
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}
fn crc(bytes: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for b in bytes {
        c ^= *b as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
    }
    c ^ 0xffff_ffff
}
fn u16_at(v: &mut [u8], at: usize, n: u16) {
    v[at..at + 2].copy_from_slice(&n.to_le_bytes());
}
fn u32_at(v: &mut [u8], at: usize, n: u32) {
    v[at..at + 4].copy_from_slice(&n.to_le_bytes());
}
pub fn build(files: &J, selected: &J) -> Result<Vec<u8>, ()> {
    build_internal(files, selected, true)
}
/// Packs the report export gate's audited files, including integrity files
/// generated after that gate. This is an in-process trust boundary: request
/// fields must never select this entry point or bypass the report gate.
pub fn build_audited(files: &J, selected: &J) -> Result<Vec<u8>, ()> {
    build_internal(files, selected, false)
}
fn build_internal(files: &J, selected: &J, audit_contents: bool) -> Result<Vec<u8>, ()> {
    let J::Array(files) = files else {
        return Err(());
    };
    let J::Array(selected) = selected else {
        return Err(());
    };
    if selected.is_empty() || selected.len() > files.len() || selected.len() > 64 {
        return Err(());
    }
    let mut seen = HashSet::new();
    let mut chosen = Vec::new();
    let mut total = 0;
    for selection in selected {
        let name = string(Some(selection)).ok_or(())?;
        if !seen.insert(name.to_vec()) {
            return Err(());
        }
        let file = files
            .iter()
            .find(|f| string(f.get("path")) == Some(name))
            .ok_or(())?;
        let contents = string(file.get("contents")).ok_or(())?;
        if scan(name) || audit_contents && scan(contents) {
            return Err(());
        }
        let name = String::from_utf16(name).map_err(|_| ())?;
        if !safe_name(&name) {
            return Err(());
        }
        let bytes = String::from_utf16_lossy(contents).into_bytes();
        total += bytes.len();
        if total > MAX {
            return Err(());
        }
        chosen.push((name, bytes));
    }
    let mut locals = Vec::new();
    let mut centrals = Vec::new();
    for (name, bytes) in &chosen {
        let offset = locals.len() as u32;
        let checksum = crc(bytes);
        let name = name.as_bytes();
        let mut local = vec![0; 30 + name.len()];
        u32_at(&mut local, 0, 0x04034b50);
        u16_at(&mut local, 4, 20);
        u16_at(&mut local, 6, 0x0800);
        u16_at(&mut local, 12, 0x21);
        u32_at(&mut local, 14, checksum);
        u32_at(&mut local, 18, bytes.len() as u32);
        u32_at(&mut local, 22, bytes.len() as u32);
        u16_at(&mut local, 26, name.len() as u16);
        local[30..].copy_from_slice(name);
        let mut central = vec![0; 46 + name.len()];
        u32_at(&mut central, 0, 0x02014b50);
        u16_at(&mut central, 4, 20);
        u16_at(&mut central, 6, 20);
        u16_at(&mut central, 8, 0x0800);
        u16_at(&mut central, 14, 0x21);
        u32_at(&mut central, 16, checksum);
        u32_at(&mut central, 20, bytes.len() as u32);
        u32_at(&mut central, 24, bytes.len() as u32);
        u16_at(&mut central, 28, name.len() as u16);
        u32_at(&mut central, 42, offset);
        central[46..].copy_from_slice(name);
        locals.extend(local);
        locals.extend(bytes);
        centrals.extend(central);
    }
    let mut end = vec![0; 22];
    u32_at(&mut end, 0, 0x06054b50);
    u16_at(&mut end, 8, chosen.len() as u16);
    u16_at(&mut end, 10, chosen.len() as u16);
    u32_at(&mut end, 12, centrals.len() as u32);
    u32_at(&mut end, 16, locals.len() as u32);
    locals.extend(centrals);
    locals.extend(end);
    if audit_contents && locals.len() > MAX {
        return Err(());
    }
    Ok(locals)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::studio_app_ui_state::js_json::{self, utf16};
    #[test]
    fn one_safe_selected_file_has_a_stored_zip_header() {
        let files =
            js_json::parse("[{\"path\":\"versions.json\",\"contents\":\"safe\\n\"}]").unwrap();
        let selected = J::Array(vec![J::String(utf16("versions.json"))]);
        assert_eq!(&build(&files, &selected).unwrap()[..4], &[0x50, 0x4b, 3, 4]);
    }
}
