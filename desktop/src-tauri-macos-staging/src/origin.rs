//! Origin canonicalization for every webview permission decision.
//!
//! This is a direct port of `canonicalizeCodevalancheElectronOrigin` in the
//! Electron `session-permission-policy.cjs` (deleted with the shell), and it keeps
//! that module's
//! two load-bearing refusals:
//!
//!  - credentials are REFUSED, not stripped. `new URL("http://user:pass@host").origin`
//!    silently discards them, which would let `http://attacker:x@127.0.0.1:1234`
//!    present itself as the bound Studio origin;
//!  - only `http:` and `https:` survive, and an opaque origin (`"null"`) is
//!    never a match for anything.
//!
//! Everything here is pure and total: an input this module does not recognise
//! yields `None`, which every caller treats as a denial.

use url::Url;

/// The canonical `scheme://host[:port]` spelling of a URL or origin string, or
/// `None` when the value is not an origin this product will make a decision on.
///
/// The WHATWG parser is used deliberately (the `url` crate) so the spelling
/// matches what the Electron policy computes from `new URL(...)`: lowercased
/// scheme and host, IDN in punycode, and the default port elided.
pub fn canonicalize_origin(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    match url.scheme() {
        "http" | "https" => {}
        _ => return None,
    }
    let origin = url.origin();
    if !origin.is_tuple() {
        return None;
    }
    let serialized = origin.ascii_serialization();
    if serialized.is_empty() || serialized == "null" {
        return None;
    }
    Some(serialized)
}

/// The canonical origin for the three fields `WKSecurityOrigin` exposes
/// (`protocol`, `host`, `port`).
///
/// WebKit reports `0` for "the scheme's default port", and it reports an IPv6
/// host WITHOUT brackets (`::1`, not `[::1]`). Both are normalised here before
/// the value is handed to the same canonicalizer every other caller uses, so a
/// WKWebView decision and a WebView2 decision compare identical strings.
pub fn origin_from_parts(scheme: &str, host: &str, port: u16) -> Option<String> {
    let scheme = scheme.trim();
    let host = host.trim();
    if scheme.is_empty() || host.is_empty() {
        return None;
    }
    // A host that already carries a `:` is either IPv6 or malformed; bracket it
    // so the parser cannot read the colon as a port separator.
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let candidate = if port == 0 {
        format!("{scheme}://{host}")
    } else {
        format!("{scheme}://{host}:{port}")
    };
    canonicalize_origin(&candidate)
}

/// Exact origin equality, both sides canonicalized first.
///
/// Never compare raw strings anywhere else: `http://127.0.0.1:3000/` and
/// `http://127.0.0.1:3000` are the same origin and different strings.
pub fn origins_match(left: &str, right: &str) -> bool {
    match (canonicalize_origin(left), canonicalize_origin(right)) {
        (Some(left), Some(right)) => left == right,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_loopback_studio_origin() {
        assert_eq!(
            canonicalize_origin("http://127.0.0.1:53412/studio?x=1"),
            Some("http://127.0.0.1:53412".to_string())
        );
    }

    #[test]
    fn refuses_credentials_rather_than_stripping_them() {
        assert_eq!(canonicalize_origin("http://attacker:x@127.0.0.1:53412"), None);
        assert_eq!(canonicalize_origin("http://attacker@127.0.0.1:53412"), None);
    }

    #[test]
    fn refuses_non_http_schemes_and_opaque_origins() {
        for value in [
            "file:///C:/Windows/System32/calc.exe",
            "tauri://localhost",
            "data:text/html,<h1>x</h1>",
            "javascript:alert(1)",
            "about:blank",
            "null",
            "",
            "   ",
        ] {
            assert_eq!(canonicalize_origin(value), None, "expected refusal for {value}");
        }
    }

    #[test]
    fn elides_default_ports_and_lowercases() {
        assert_eq!(
            canonicalize_origin("HTTPS://Example.COM:443/a"),
            Some("https://example.com".to_string())
        );
        assert_eq!(
            canonicalize_origin("http://example.com:80"),
            Some("http://example.com".to_string())
        );
    }

    #[test]
    fn parts_handle_wk_default_port_and_ipv6() {
        assert_eq!(
            origin_from_parts("https", "example.com", 0),
            Some("https://example.com".to_string())
        );
        assert_eq!(
            origin_from_parts("http", "127.0.0.1", 53412),
            Some("http://127.0.0.1:53412".to_string())
        );
        assert_eq!(
            origin_from_parts("http", "::1", 53412),
            Some("http://[::1]:53412".to_string())
        );
        assert_eq!(origin_from_parts("file", "", 0), None);
        assert_eq!(origin_from_parts("https", "", 0), None);
    }

    #[test]
    fn match_is_canonical_not_textual() {
        assert!(origins_match(
            "http://127.0.0.1:53412/studio",
            "http://127.0.0.1:53412"
        ));
        assert!(!origins_match(
            "http://127.0.0.1:53412",
            "http://127.0.0.1:53413"
        ));
        assert!(!origins_match("null", "null"));
    }
}
