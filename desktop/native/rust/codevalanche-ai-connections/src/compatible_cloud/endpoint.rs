//! `normalizeCodevalancheCompatibleCloudBaseUrl` and
//! `CodevalancheCompatibleCloudRunConfigSchema`: the cloud endpoint's syntax.
//! The transport independently resolves and pins public DNS addresses.

pub(super) const INVALID: &str = "compatible_cloud_endpoint_invalid";

/// JS `String.prototype.trim`: white space and line terminators.
pub(super) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn dns_label(label: &str) -> bool {
    !label.is_empty() && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A cloud service must name DNS, never a local service or a literal IP.
/// `Err` carries Node's `compatible_cloud_endpoint_invalid`.
pub fn normalize_base_url(value: Option<&str>) -> Result<String, &'static str> {
    let Some(value) = value else { return Err(INVALID) };
    if value.is_empty() || utf16_len(value) > 2048 || value != js_trim(value) {
        return Err(INVALID);
    }
    let bytes = value.as_bytes();
    if bytes.len() < 8 || !bytes[..8].eq_ignore_ascii_case(b"https://") {
        return Err(INVALID);
    }
    if value[8..].split('/').next().is_some_and(|authority| authority.contains('@')) {
        return Err(INVALID);
    }
    if value.chars().any(|c| (c as u32) <= 32 || c as u32 == 127) || value.contains(['\\', '?', '#']) {
        return Err(INVALID);
    }
    // `%` followed by 00-1f or 7f, in either case.
    let lowered = value.to_ascii_lowercase();
    let hex = lowered.as_bytes();
    for at in 0..hex.len().saturating_sub(2) {
        if hex[at] == b'%' {
            let (a, b) = (hex[at + 1], hex[at + 2]);
            if (a == b'0' && b.is_ascii_hexdigit()) || (a == b'1' && b.is_ascii_hexdigit()) || (a == b'7' && b == b'f') {
                return Err(INVALID);
            }
        }
    }
    let url = url::Url::parse(value).map_err(|_| INVALID)?;
    let host = url.host_str().unwrap_or("").to_lowercase();
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || !host.contains('.')
        || host.ends_with('.')
        || host.contains(':')
        || host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || !host.split('.').all(dns_label)
        || host.split('.').any(|label| label.len() > 63 || label.starts_with('-') || label.ends_with('-'))
        || host.rsplit('.').next().is_some_and(|last| matches!(last, "localhost" | "local" | "internal" | "lan" | "home"))
        || matches!(host.as_str(), "localhost" | "local" | "internal" | "lan" | "home")
    {
        return Err(INVALID);
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

/// A run configuration that parsed: the normalized base URL.
pub(super) fn run_config(value: &serde_json::Value) -> Option<String> {
    let object = value.as_object()?;
    if object.len() != 2 || object.get("protocol")? != "chat_completions" {
        return None;
    }
    normalize_base_url(object.get("baseUrl")?.as_str()).ok()
}
