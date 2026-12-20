//! Pure port of desktopRequestGuard.ts. Transport credentials are supplied by
//! the shell; this module neither chooses a backend nor authenticates a session.
use serde_json::{json, Value};

const TOKEN: &str = "x-codevalanche-desktop-launch-token";
pub(super) fn trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c as u32, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff))
}
fn header<'a>(headers: &'a Value, name: &str) -> Option<&'a str> {
    headers
        .as_object()?
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))?
        .1
        .as_str()
}
fn setting<'a>(env: &'a Value, key: &str) -> &'a str {
    env.get(key).and_then(Value::as_str).unwrap_or("")
}
fn refusal(reason: &str) -> Value {
    json!({"ok":false,"status":403,"reason":reason})
}
fn allowed() -> Value {
    json!({"ok":true})
}

// decodeURIComponent fails the *whole* pass on a malformed escape or UTF-8.
// percent_decode_str alone would partially decode "%zz%2f" and change scope.
fn decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = (*bytes.get(index + 1)? as char).to_digit(16)?;
            let low = (*bytes.get(index + 2)? as char).to_digit(16)?;
            output.push((high * 16 + low) as u8);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}
fn canonical(path: &str) -> Option<String> {
    let path = trim(path);
    if path.is_empty() {
        return None;
    }
    let mut value = path.split('#').next()?.split('?').next()?.to_owned();
    for _ in 0..3 {
        let Some(decoded) = decode(&value) else { break };
        if decoded == value {
            break;
        }
        value = decoded;
    }
    let value = value.replace('\\', "/");
    let mut segments = Vec::new();
    for raw in value.split('/') {
        if raw.is_empty() || raw == "." {
            continue;
        }
        if raw == ".." {
            segments.pop();
            continue;
        }
        let segment = raw.trim_end_matches(['.', ' ']);
        if !segment.is_empty() {
            segments.push(segment);
        }
    }
    Some(format!("/{}", segments.join("/")).to_lowercase())
}
fn prefix(path: &str, base: &str) -> bool {
    path == base
        || path
            .strip_prefix(base)
            .is_some_and(|rest| rest.starts_with('/'))
}
fn applies(adapter: &str, path: Option<&str>) -> bool {
    let Some(path) = path else { return true };
    let Some(path) = canonical(path) else {
        return false;
    };
    if [
        "/codevalanche/oidc/callback",
        "/api/codevalanche/accounts",
        "/api/codevalanche/accounts/admin",
        "/api/codevalanche/accounts/events",
        "/api/codevalanche/accounts/feedback",
    ]
    .contains(&path.as_str())
    {
        return false;
    }
    if path.starts_with("/api/codevalanche/auth/") && path != "/api/codevalanche/auth/session" {
        return false;
    }
    prefix(&path, "/studio")
        || prefix(&path, "/api/codevalanche-desktop")
        || (adapter == "desktop-cookie"
            && ["/codevalanche", "/api/codevalanche", "/api/ai-usage"]
                .iter()
                .any(|base| prefix(&path, base)))
}
fn port_suffix(suffix: &str) -> bool {
    suffix.strip_prefix(':').is_some_and(|digits| {
        !digits.is_empty() && digits.len() <= 5 && digits.bytes().all(|b| b.is_ascii_digit())
    })
}
fn loopback(authority: &str) -> bool {
    if authority.is_empty()
        || authority
            .chars()
            .any(|c| trim(&c.to_string()).is_empty() || matches!(c, '/' | '\\' | '?' | '#' | '@'))
    {
        return false;
    }
    let hostname = if authority.starts_with('[') {
        let Some(close) = authority.find(']') else {
            return false;
        };
        let suffix = &authority[close + 1..];
        if !suffix.is_empty() && !port_suffix(suffix) {
            return false;
        }
        &authority[..=close]
    } else if authority.matches(':').count() == 1 {
        let (host, suffix) = authority.split_once(':').expect("one colon");
        if !port_suffix(&format!(":{suffix}")) {
            return false;
        }
        host
    } else {
        authority
    };
    ["localhost", "127.0.0.1", "::1", "[::1]"].contains(&hostname.to_lowercase().as_str())
}
fn admissible(host: &str, env: &Value) -> bool {
    if host.encode_utf16().count() > 255 {
        return false;
    }
    loopback(host)
        || trim(setting(env, "CODEVALANCHE_DESKTOP_ALLOWED_HOSTS"))
            .split(',')
            .map(trim)
            .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 255)
            .take(16)
            .any(|value| value.to_lowercase() == host.to_lowercase())
}

/// The bound Studio origin is trusted shell context, not a request field.
/// Extend only this request's existing host policy, and only for its exact
/// bound authority. Other 127/8 addresses and ports remain untrusted.
pub(super) fn allow_bound_native_host(env: &mut Value, host: &str, trusted_origin: &str) {
    let Ok(origin) = trusted_origin.parse::<http::Uri>() else { return };
    let Some(authority) = origin.authority() else { return };
    if origin.scheme_str() != Some("http")
        || origin.path_and_query().is_some_and(|path| path.as_str() != "/")
        || authority.as_str().contains('@')
        || authority.port_u16().is_none_or(|port| port == 0)
        || !authority.host().trim_matches(['[', ']']).parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
        || !host.eq_ignore_ascii_case(authority.as_str())
    {
        return;
    }
    let previous = setting(env, "CODEVALANCHE_DESKTOP_ALLOWED_HOSTS");
    let allowed = if previous.is_empty() { host.to_owned() } else { format!("{host},{previous}") };
    env["CODEVALANCHE_DESKTOP_ALLOWED_HOSTS"] = json!(allowed);
}

fn origin_host(origin: &str) -> Option<String> {
    let parsed = url::Url::parse(origin).ok()?;
    let host = parsed.host_str().unwrap_or("");
    // WHATWG URL.host is empty for opaque URLs, which cannot match an admitted Host.
    let host = host.to_owned();
    Some(match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

#[cfg(test)]
mod native_proxy_authority_tests {
    use super::*;
    const ORIGIN: &str = "http://127.23.45.67:4317";

    fn admits(host: &str, origin: &str, site: &str) -> bool {
        let mut env = json!({});
        allow_bound_native_host(&mut env, host, ORIGIN);
        browser_origin(&json!({"host":host,"origin":origin,"sec-fetch-site":site}), &env)["ok"] == true
    }

    #[test]
    fn only_the_exact_bound_native_authority_is_added() {
        assert!(admits("127.23.45.67:4317", ORIGIN, "same-origin"));
        assert!(!admits("127.23.45.68:4317", "http://127.23.45.68:4317", "same-origin"));
        assert!(!admits("127.23.45.67:4318", "http://127.23.45.67:4318", "same-origin"));
        assert!(!admits("127.23.45.67:4317, 127.23.45.67:4317", ORIGIN, "same-origin"));
    }

    #[test]
    fn bound_host_still_requires_truthful_origin_and_fetch_metadata() {
        assert!(!admits("127.23.45.67:4317", "https://not-the-studio.invalid", "same-origin"));
        assert!(!admits("127.23.45.67:4317", ORIGIN, "cross-site"));
        assert!(!admits("127.23.45.67:4317", "http://127.23.45.67:4317, https://not-the-studio.invalid", "same-origin"));
    }
}

pub fn browser_origin(headers: &Value, env: &Value) -> Value {
    let site = trim(header(headers, "sec-fetch-site").unwrap_or("")).to_lowercase();
    if !site.is_empty() && site != "same-origin" && site != "none" {
        return refusal("sec-fetch-site rejected by desktop request gate");
    }
    let host = trim(header(headers, "host").unwrap_or(""));
    if host.is_empty() {
        return refusal("host missing from desktop request gate");
    }
    if !admissible(host, env) {
        return refusal("host rejected by desktop request gate; the Codevalanche surface answers only to a loopback authority (set CODEVALANCHE_DESKTOP_ALLOWED_HOSTS to declare another)");
    }
    let origin = trim(header(headers, "origin").unwrap_or(""));
    if !origin.is_empty()
        && origin_host(origin)
            .is_none_or(|value| value.is_empty() || value.to_lowercase() != host.to_lowercase())
    {
        return refusal("origin rejected by desktop request gate");
    }
    allowed()
}

pub fn evaluate(input: &Value) -> Value {
    let adapter = input["adapter"].as_str().unwrap_or("");
    // The Node evaluator canonicalizes, then its scope helper canonicalizes
    // again. Keep both passes; deeply encoded spellings must not bypass it.
    let path = input
        .get("pathname")
        .map(|value| value.as_str().and_then(canonical));
    if !match path {
        None => applies(adapter, None),
        Some(Some(ref path)) => applies(adapter, Some(path)),
        Some(None) => false,
    } {
        return allowed();
    }
    let env = &input["env"];
    let origin = browser_origin(&input["headers"], env);
    if origin["ok"] != true {
        return origin;
    }
    if adapter == "hmac-proxy" {
        return allowed();
    }
    let expected = trim(setting(env, "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"));
    if expected.is_empty() {
        if ["development", "test"].contains(&setting(env, "NODE_ENV"))
            && setting(env, "CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN") == "1"
        {
            return allowed();
        }
        return refusal("desktop launch token is not configured; Codevalanche API requests are refused (set CODEVALANCHE_DESKTOP_LAUNCH_TOKEN, or CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN=1 with NODE_ENV=development or NODE_ENV=test to opt in)");
    }
    let presented = trim(header(&input["headers"], TOKEN).unwrap_or(""));
    if presented.is_empty() {
        return refusal("launch-token missing from desktop request gate");
    }
    let equal = presented.len() == expected.len()
        && presented
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0;
    if !equal {
        return refusal("launch-token rejected by desktop request gate");
    }
    allowed()
}

/// Port of `evaluateCodevalancheDesktopExemptRouteGuard` (desktopRequestGuard.ts).
/// The launch-token-exempt account and sign-in routes still answer only to a
/// loopback Host, and refuse cross-site writes, on the desktop surface
/// (security review 1.1.17, finding 2). A GET stays open to a cross-site
/// navigation because the sign-in callback is one.
pub fn exempt_route_guard(input: &Value) -> Value {
    if input["adapter"].as_str() != Some("desktop-cookie")
        || setting(&input["env"], "CODEVALANCHE_SERVICE_MODE") == "accounts"
    {
        return allowed();
    }
    let Some(path) = input["pathname"].as_str().and_then(canonical) else {
        return allowed();
    };
    let exempt = [
        "/codevalanche/oidc/callback",
        "/api/codevalanche/accounts",
        "/api/codevalanche/accounts/admin",
        "/api/codevalanche/accounts/events",
        "/api/codevalanche/accounts/feedback",
    ]
    .contains(&path.as_str())
        || (path.starts_with("/api/codevalanche/auth/") && path != "/api/codevalanche/auth/session");
    if !exempt {
        return allowed();
    }
    let env = &input["env"];
    let method = input["method"].as_str().unwrap_or("").trim().to_ascii_uppercase();
    if ["GET", "HEAD", "OPTIONS"].contains(&method.as_str()) {
        let host = trim(header(&input["headers"], "host").unwrap_or(""));
        if host.is_empty() || !admissible(host, env) {
            return refusal("host rejected by desktop request gate; the Codevalanche surface answers only to a loopback authority (set CODEVALANCHE_DESKTOP_ALLOWED_HOSTS to declare another)");
        }
        return allowed();
    }
    browser_origin(&input["headers"], env)
}

#[cfg(test)]
mod exempt_route_guard_tests {
    use super::*;

    fn guard(method: &str, path: &str, headers: Value) -> bool {
        exempt_route_guard(&json!({
            "adapter": "desktop-cookie",
            "method": method,
            "pathname": path,
            "headers": headers,
            "env": {},
        }))["ok"]
            == true
    }

    #[test]
    fn a_rebound_host_is_refused_even_on_the_exempt_routes() {
        assert!(!guard("GET", "/api/codevalanche/accounts", json!({"host": "evil.example:4317"})));
        assert!(!guard("GET", "/codevalanche/oidc/callback", json!({})));
        assert!(guard("GET", "/codevalanche/oidc/callback", json!({"host": "127.0.0.1:4317", "sec-fetch-site": "cross-site"})));
    }

    #[test]
    fn a_cross_site_write_to_an_exempt_route_is_refused() {
        assert!(!guard(
            "POST",
            "/api/codevalanche/accounts/feedback",
            json!({"host": "127.0.0.1:4317", "sec-fetch-site": "cross-site"})
        ));
        assert!(!guard(
            "POST",
            "/api/codevalanche/auth/logout",
            json!({"host": "127.0.0.1:4317", "origin": "https://evil.example"})
        ));
        assert!(guard(
            "POST",
            "/api/codevalanche/auth/logout",
            json!({"host": "127.0.0.1:4317", "origin": "http://127.0.0.1:4317"})
        ));
    }

    #[test]
    fn other_routes_and_other_adapters_are_untouched() {
        assert!(guard("POST", "/api/other", json!({"sec-fetch-site": "cross-site"})));
        assert_eq!(
            exempt_route_guard(&json!({"adapter": "hmac-proxy", "method": "POST", "pathname": "/api/codevalanche/accounts", "headers": {}, "env": {}}))["ok"],
            true
        );
    }
}
