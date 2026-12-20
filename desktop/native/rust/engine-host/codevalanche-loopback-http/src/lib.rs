//! One fail-closed in-process gate for Codevalanche-owned loopback HTTP servers,
//! and the proofs a sender asks a loopback port for before it sends a secret.

pub mod port_owner;
pub mod proof;

/// One HTTP header as observed by the server. Callers pass every occurrence;
/// duplicates are security-relevant and must not be collapsed before the gate.
#[derive(Clone, Copy, Debug)]
pub struct Header<'a> {
    pub name: &'a str,
    pub value: &'a str,
}

/// Credential vocabulary for one server. Transport identity is mandatory even
/// when `expected_token` is absent (the credential-free `/identity` route).
///
/// `extra_native_token_header` is a SECOND accepted native header name for the
/// same expected token (the Anthropic-facade `x-api-key` case: Claude Code
/// sends the credential under that name). It is a synonym, not a second
/// credential: presenting BOTH native headers at once is refused as ambiguous,
/// exactly like a duplicated single header — a request that speaks two
/// credential channels is not one this gate can attribute to one caller.
#[derive(Clone, Copy, Debug)]
pub struct GatePolicy<'a> {
    pub expected_token: Option<&'a str>,
    pub native_token_header: Option<&'a str>,
    pub extra_native_token_header: Option<&'a str>,
    pub allow_bearer: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    HostForbidden,
    OriginForbidden,
    CredentialMissing,
    CredentialMismatch,
}

/// Applies the single gate order: Host, Origin, then credential.
pub fn authorize(headers: &[Header<'_>], policy: GatePolicy<'_>) -> Result<(), Refusal> {
    authorize_iter(headers.iter().copied(), policy)
}

/// Iterator form used by HTTP adapters so they do not allocate a temporary
/// header collection merely to enter the gate.
pub fn authorize_iter<'a>(
    headers: impl IntoIterator<Item = Header<'a>>,
    policy: GatePolicy<'_>,
) -> Result<(), Refusal> {
    let mut host = None;
    let mut host_count = 0usize;
    let mut origin_count = 0usize;
    let mut native_token = None;
    let mut native_token_count = 0usize;
    let mut extra_native_token = None;
    let mut extra_native_token_count = 0usize;
    let mut authorization = None;
    let mut authorization_count = 0usize;

    for header in headers {
        if header.name.eq_ignore_ascii_case("host") {
            host_count += 1;
            host.get_or_insert(header.value);
        } else if header.name.eq_ignore_ascii_case("origin") {
            origin_count += 1;
        } else if policy
            .native_token_header
            .is_some_and(|name| header.name.eq_ignore_ascii_case(name))
        {
            native_token_count += 1;
            native_token.get_or_insert(header.value);
        } else if policy
            .extra_native_token_header
            .is_some_and(|name| header.name.eq_ignore_ascii_case(name))
        {
            extra_native_token_count += 1;
            extra_native_token.get_or_insert(header.value);
        } else if header.name.eq_ignore_ascii_case("authorization") {
            authorization_count += 1;
            authorization.get_or_insert(header.value);
        }
    }

    if host_count != 1 || !host.is_some_and(is_loopback_authority) {
        return Err(Refusal::HostForbidden);
    }
    if origin_count != 0 {
        return Err(Refusal::OriginForbidden);
    }

    let Some(expected) = policy.expected_token else {
        return Ok(());
    };
    if native_token_count > 1 || extra_native_token_count > 1 || authorization_count > 1 {
        return Err(Refusal::CredentialMismatch);
    }
    // Two DIFFERENT native credential channels on one request is the same
    // ambiguity as one duplicated header: refused, never resolved by priority.
    if native_token_count != 0 && extra_native_token_count != 0 {
        return Err(Refusal::CredentialMismatch);
    }
    let presented = if native_token_count != 0 {
        if native_token.is_none_or(str::is_empty) {
            return Err(Refusal::CredentialMismatch);
        }
        native_token.expect("count proves presence")
    } else if extra_native_token_count != 0 {
        if extra_native_token.is_none_or(str::is_empty) {
            return Err(Refusal::CredentialMismatch);
        }
        extra_native_token.expect("count proves presence")
    } else if policy.allow_bearer {
        if authorization_count == 0 {
            return Err(Refusal::CredentialMissing);
        }
        read_bearer(authorization.expect("count proves presence"))
            .ok_or(Refusal::CredentialMismatch)?
    } else {
        return Err(Refusal::CredentialMissing);
    };

    if constant_time_eq(presented.as_bytes(), expected.as_bytes()) {
        Ok(())
    } else {
        Err(Refusal::CredentialMismatch)
    }
}

fn is_loopback_authority(value: &str) -> bool {
    if value.is_empty() || value.len() > 255 || value.trim() != value {
        return false;
    }
    if value == "127.0.0.1" || value == "[::1]" {
        return true;
    }
    if let Some(port) = value.strip_prefix("127.0.0.1:") {
        return valid_port(port);
    }
    if let Some(port) = value.strip_prefix("[::1]:") {
        return valid_port(port);
    }
    false
}

fn valid_port(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 5
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<u16>().is_ok_and(|port| port != 0)
}

fn read_bearer(value: &str) -> Option<&str> {
    let (scheme, rest) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    (!token.is_empty()).then_some(token)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut delta = 0u8;
    for (left, right) in left.iter().zip(right.iter()) {
        delta |= left ^ right;
    }
    delta == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers<'a>(values: &[(&'a str, &'a str)]) -> Vec<Header<'a>> {
        values
            .iter()
            .map(|(name, value)| Header { name, value })
            .collect()
    }

    fn bearer_policy<'a>(token: &'a str) -> GatePolicy<'a> {
        GatePolicy {
            expected_token: Some(token),
            native_token_header: None,
            extra_native_token_header: None,
            allow_bearer: true,
        }
    }

    #[test]
    fn exact_ipv4_and_bracketed_ipv6_loopback_authorities_pass() {
        for host in [
            "127.0.0.1",
            "127.0.0.1:1",
            "127.0.0.1:65535",
            "[::1]",
            "[::1]:8080",
        ] {
            let request = headers(&[("Host", host), ("Authorization", "Bearer secret")]);
            assert_eq!(
                authorize(&request, bearer_policy("secret")),
                Ok(()),
                "{host}"
            );
        }
    }

    #[test]
    fn names_malformed_authorities_and_invalid_ports_are_refused() {
        for host in [
            "localhost",
            "::1",
            "0.0.0.0",
            "127.0.0.2",
            "127.0.0.1:",
            "127.0.0.1:0",
            "127.0.0.1:65536",
            "127.0.0.1:http",
            "[::1]:",
            "[::1]:0",
            "[::1]:65536",
            "[::1]:http",
            "http://127.0.0.1",
            "user@127.0.0.1",
            "127.0.0.1/path",
        ] {
            let request = headers(&[("Host", host), ("Authorization", "Bearer secret")]);
            assert_eq!(
                authorize(&request, bearer_policy("secret")),
                Err(Refusal::HostForbidden),
                "{host}"
            );
        }
    }

    #[test]
    fn missing_or_duplicate_host_and_any_origin_are_refused_before_credentials() {
        assert_eq!(
            authorize(
                &headers(&[("Authorization", "Bearer secret")]),
                bearer_policy("secret")
            ),
            Err(Refusal::HostForbidden)
        );
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("host", "127.0.0.1"),
                    ("Authorization", "Bearer secret")
                ]),
                bearer_policy("secret")
            ),
            Err(Refusal::HostForbidden),
        );
        for origin in ["", "http://127.0.0.1", "https://evil.example"] {
            let request = headers(&[
                ("Host", "127.0.0.1"),
                ("Origin", origin),
                ("Authorization", "Bearer secret"),
            ]);
            assert_eq!(
                authorize(&request, bearer_policy("secret")),
                Err(Refusal::OriginForbidden)
            );
        }
    }

    #[test]
    fn bearer_scheme_is_case_insensitive_but_token_bytes_are_exact() {
        for value in [
            "Bearer secret",
            "bearer secret",
            "BEARER secret",
            "Bearer  secret ",
        ] {
            let request = headers(&[("Host", "127.0.0.1"), ("Authorization", value)]);
            assert_eq!(
                authorize(&request, bearer_policy("secret")),
                Ok(()),
                "{value}"
            );
        }
        for value in [
            "Basic secret",
            "Bearer",
            "Bearer ",
            "Bearer Secret",
            "Bearer secretx",
        ] {
            let request = headers(&[("Host", "127.0.0.1"), ("Authorization", value)]);
            assert_eq!(
                authorize(&request, bearer_policy("secret")),
                Err(Refusal::CredentialMismatch),
                "{value}"
            );
        }
    }

    #[test]
    fn native_header_precedes_bearer_and_ambiguity_never_falls_through() {
        let policy = GatePolicy {
            expected_token: Some("secret"),
            native_token_header: Some("x-codevalanche-engine-token"),
            extra_native_token_header: None,
            allow_bearer: true,
        };
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("x-codevalanche-engine-token", "secret")]),
                policy
            ),
            Ok(())
        );
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("Authorization", "Bearer secret")]),
                policy
            ),
            Ok(())
        );
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("x-codevalanche-engine-token", "wrong"),
                    ("Authorization", "Bearer secret")
                ]),
                policy
            ),
            Err(Refusal::CredentialMismatch),
        );
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("x-codevalanche-engine-token", "secret"),
                    ("X-Codevalanche-Engine-Token", "secret"),
                    ("Authorization", "Bearer secret")
                ]),
                policy
            ),
            Err(Refusal::CredentialMismatch),
        );
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("x-codevalanche-engine-token", "secret"),
                    ("Authorization", "Bearer secret"),
                    ("authorization", "Bearer secret"),
                ]),
                policy,
            ),
            Err(Refusal::CredentialMismatch),
            "a valid preferred credential must not hide duplicate security headers",
        );
    }

    #[test]
    fn extra_native_header_is_a_synonym_with_the_same_ambiguity_rules() {
        let policy = GatePolicy {
            expected_token: Some("secret"),
            native_token_header: Some("x-codevalanche-engine-token"),
            extra_native_token_header: Some("x-api-key"),
            allow_bearer: true,
        };
        // The synonym alone authenticates.
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("x-api-key", "secret")]),
                policy
            ),
            Ok(())
        );
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("X-Api-Key", "secret")]),
                policy
            ),
            Ok(()),
            "header-name comparison is case-insensitive"
        );
        // A wrong or empty synonym value is a mismatch, never a fall-through
        // to bearer.
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("x-api-key", "wrong"),
                    ("Authorization", "Bearer secret")
                ]),
                policy
            ),
            Err(Refusal::CredentialMismatch)
        );
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("x-api-key", "")]),
                policy
            ),
            Err(Refusal::CredentialMismatch)
        );
        // A duplicated synonym is refused, exactly like a duplicated primary.
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("x-api-key", "secret"),
                    ("x-api-key", "secret")
                ]),
                policy
            ),
            Err(Refusal::CredentialMismatch)
        );
        // BOTH native channels on one request is ambiguity, refused even when
        // both values are correct.
        assert_eq!(
            authorize(
                &headers(&[
                    ("Host", "127.0.0.1"),
                    ("x-codevalanche-engine-token", "secret"),
                    ("x-api-key", "secret")
                ]),
                policy
            ),
            Err(Refusal::CredentialMismatch)
        );
        // The primary native header and bearer keep working unchanged beside
        // the synonym's presence in the policy.
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("x-codevalanche-engine-token", "secret")]),
                policy
            ),
            Ok(())
        );
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("Authorization", "Bearer secret")]),
                policy
            ),
            Ok(())
        );
    }

    #[test]
    fn credential_free_policy_still_enforces_transport_identity() {
        let policy = GatePolicy {
            expected_token: None,
            native_token_header: None,
            extra_native_token_header: None,
            allow_bearer: false,
        };
        assert_eq!(
            authorize(&headers(&[("Host", "127.0.0.1")]), policy),
            Ok(())
        );
        assert_eq!(
            authorize(&headers(&[("Host", "evil.example")]), policy),
            Err(Refusal::HostForbidden)
        );
        assert_eq!(
            authorize(
                &headers(&[("Host", "127.0.0.1"), ("Origin", "http://127.0.0.1")]),
                policy
            ),
            Err(Refusal::OriginForbidden)
        );
    }
}
