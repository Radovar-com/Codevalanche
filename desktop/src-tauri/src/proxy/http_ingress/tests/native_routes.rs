use crate::proxy::http_ingress::{
    envelope::{self, DomainResponse},
    routes::{authorize, match_route, NativeRoute, RouteMatch},
    session::{AdmittedSession, SessionSource},
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Uri};
use serde_json::Value;
use std::collections::BTreeMap;

const VECTORS: &str = include_str!("../../../../../../tests/fixtures/astra131/route-vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn route_named(name: &str) -> NativeRoute {
    NativeRoute::ALL
        .into_iter()
        .find(|route| format!("{route:?}") == name)
        .unwrap_or_else(|| panic!("no native route {name}"))
}

/// Node reads header bytes as Latin-1; the vectors carry them that way.
fn request_headers(pairs: &Value) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for pair in pairs.as_array().unwrap() {
        let name = pair[0].as_str().unwrap();
        let bytes: Vec<u8> = pair[1]
            .as_str()
            .unwrap()
            .chars()
            .map(|c| u8::try_from(u32::from(c)).unwrap())
            .collect();
        headers.append(
            HeaderName::from_bytes(name.as_bytes()).unwrap(),
            HeaderValue::from_bytes(&bytes).unwrap(),
        );
    }
    headers
}

fn domain_headers(headers: &Value) -> Vec<(&'static str, String)> {
    headers
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, value)| (&*name.clone().leak(), value.as_str().unwrap().to_owned()))
        .collect()
}

fn answered(headers: &HeaderMap) -> BTreeMap<String, String> {
    headers
        .keys()
        .map(|name| {
            let values: Vec<_> = headers.get_all(name).iter().collect();
            assert_eq!(values.len(), 1, "{name} is written once");
            (
                name.as_str().to_owned(),
                values[0].to_str().unwrap().to_owned(),
            )
        })
        .collect()
}

fn expected(layers: &[&Value]) -> BTreeMap<String, String> {
    let mut merged = BTreeMap::new();
    for layer in layers {
        for (name, value) in layer.as_object().unwrap() {
            merged.insert(name.clone(), value.as_str().unwrap().to_owned());
        }
    }
    merged
}

fn session(tenant: &str, user: &str) -> AdmittedSession {
    AdmittedSession {
        tenant_id: tenant.to_owned(),
        user_id: user.to_owned(),
        provider: "codevalanche-desktop".to_owned(),
        source: SessionSource::LocalDev,
        jti: "6f1c2a7e-0b5d-4c3e-9a8f-1d2e3f4a5b6c".to_owned(),
        issued_at_ms: 1_800_000_000_000,
        expires_at_ms: 1_800_003_600_000,
        source_version: None,
        account_subject: None,
    }
}

fn is_generated_request_id(value: &str) -> bool {
    value.strip_prefix("req_").is_some_and(|hex| {
        hex.len() == 12
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

#[test]
fn envelope_reproduces_the_headers_a_real_next_server_sent() {
    let vectors = vectors();
    let mut compared = 0;
    for recorded in vectors["httpFinal"].as_array().unwrap() {
        let Some(handler) = vectors["handlers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|lane| lane["route"] == recorded["route"] && lane["lane"] == "ok")
        else {
            continue;
        };
        let route = route_named(recorded["route"].as_str().unwrap());
        let mut incoming = HeaderMap::new();
        incoming.insert(
            "x-request-id",
            HeaderValue::from_str(recorded["headers"]["x-request-id"].as_str().unwrap()).unwrap(),
        );
        let uri: Uri = route.path().parse().unwrap();
        let matched = match_route(&Method::GET, &uri, &incoming).unwrap();
        let answer = envelope::finish(
            &matched,
            &incoming,
            DomainResponse {
                status: 200,
                headers: domain_headers(&handler["headers"]),
                body: Vec::new(),
            },
            true,
        );
        assert_eq!(
            answered(&answer.headers),
            expected(&[&recorded["headers"]]),
            "{route:?}"
        );
        compared += 1;
    }
    assert!(compared >= 5, "{compared}");
}

#[test]
fn domain_headers_yield_to_the_envelope_and_repeats_are_joined() {
    let matched = RouteMatch {
        route: NativeRoute::FeatureFlags,
        legacy_prefix: Some("/api/creator-desktop"),
    };
    let mut incoming = HeaderMap::new();
    incoming.insert("x-request-id", HeaderValue::from_static("astra131-own"));
    let answer = envelope::finish(
        &matched,
        &incoming,
        DomainResponse {
            status: 404,
            headers: vec![
                ("Content-Security-Policy", "default-src *".into()),
                ("x-request-id", "domain".into()),
                ("Vary", "accept".into()),
                ("X-Codevalanche-Legacy-Route", "/elsewhere".into()),
                ("Cache-Control", "no-store".into()),
                ("cache-control", "max-age=0".into()),
            ],
            body: Vec::new(),
        },
        true,
    );
    let vectors = vectors();
    let headers = answered(&answer.headers);
    assert_eq!(answer.status, 404);
    assert_eq!(headers["content-security-policy"], vectors["apiPolicy"]);
    assert_eq!(headers["x-request-id"], "astra131-own");
    assert_eq!(headers["vary"], envelope::VARY);
    assert_eq!(
        headers["x-codevalanche-legacy-route"],
        "/api/creator-desktop"
    );
    assert_eq!(headers["cache-control"], "no-store, max-age=0");
}

#[test]
fn only_exact_spellings_of_get_requests_match() {
    let vectors = vectors();
    let (mut native, mut relayed) = (0, 0);
    for spelling in vectors["spellings"].as_array().unwrap() {
        let name = spelling["name"].as_str().unwrap();
        let method = Method::from_bytes(spelling["method"].as_str().unwrap().as_bytes()).unwrap();
        let uri: Uri = spelling["path"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        let headers = request_headers(&spelling["headers"]);
        let matched = match_route(&method, &uri, &headers);
        let want = (!spelling["native"].is_null()).then(|| RouteMatch {
            route: route_named(spelling["native"]["route"].as_str().unwrap()),
            legacy_prefix: spelling["native"]["legacyPrefix"]
                .as_str()
                .map(|prefix| &*prefix.to_owned().leak()),
        });
        assert_eq!(matched, want, "{name}");
        // An alias match carries the prefix Node's proxy reports for it, and
        // every match is a spelling Node's proxy passed on to that very route:
        // the canonical path as is, an alias rewritten to it.
        if let Some(matched) = matched {
            let node = &spelling["node"];
            assert_eq!(
                matched.legacy_prefix,
                node["legacyRoute"].as_str(),
                "{name}"
            );
            assert_eq!(node["status"], 200, "{name}");
            let rewrite = matched.legacy_prefix.map(|_| matched.route.path());
            assert_eq!(node["rewrite"].as_str(), rewrite, "{name}");
            native += 1;
        } else {
            relayed += 1;
        }
    }
    assert!(native >= 16 && relayed >= 40, "{native} {relayed}");
}
