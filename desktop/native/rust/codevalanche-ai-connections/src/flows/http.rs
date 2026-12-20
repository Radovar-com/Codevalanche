//! The two routes' HTTP shape: which methods they export, how a GET query is read
//! (`URLSearchParams`, every key exactly once), and what each answers.
use super::{login, setup::{Action, Outcome, Recovery, SetupService, Target}};
use crate::configured::{managed::{self, Reply}, ojson::J};
use std::sync::Arc;

pub const SETUP_PATH: &str = "/api/codevalanche-desktop/connections/native-setup";
pub const LOGIN_PATH: &str = "/api/codevalanche-desktop/connections/login";

pub fn owns_setup(path: &str) -> bool {
    path == SETUP_PATH || path == "/api/creator-desktop/connections/native-setup"
}
pub fn owns_login(path: &str) -> bool {
    path == LOGIN_PATH || path == "/api/creator-desktop/connections/login"
}
/// What both routes export.
pub const EXPORTED: &[&str] = &["GET", "POST"];

/// `new URL(request.url).searchParams`: every pair, in order.
pub fn query_pairs(raw: &str) -> Vec<(String, String)> {
    url::form_urlencoded::parse(raw.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}
fn count(pairs: &[(String, String)], key: &str) -> usize {
    pairs.iter().filter(|(k, _)| k == key).count()
}
/// `Object.fromEntries(query)`: the last value of a repeated key wins.
pub fn object_of(pairs: &[(String, String)]) -> J {
    let mut entries: Vec<(String, J)> = Vec::new();
    for (key, value) in pairs {
        match entries.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = J::Str(value.clone()),
            None => entries.push((key.clone(), J::Str(value.clone()))),
        }
    }
    J::Obj(entries)
}

/// How a route reads the query of its GET.
pub enum Read<R, T> {
    Recover(R),
    Target(T),
    Invalid,
}
/// The shared decision of both GETs: a `requestId` selects recovery, else the target is `flowId` and `configuredConnectionId`.
pub fn read_query<R, T>(raw: &str, recovery: impl Fn(&J) -> Option<R>, target: impl Fn(&J) -> Option<T>) -> Read<R, T> {
    let pairs = query_pairs(raw);
    if pairs.iter().any(|(k, _)| k == "requestId") {
        let parsed = recovery(&object_of(&pairs));
        return match parsed {
            Some(parsed) if pairs.iter().all(|(k, _)| count(&pairs, k) == 1) => Read::Recover(parsed),
            _ => Read::Invalid,
        };
    }
    if pairs.iter().any(|(k, _)| k != "flowId" && k != "configuredConnectionId") || count(&pairs, "flowId") != 1 || count(&pairs, "configuredConnectionId") != 1 {
        return Read::Invalid;
    }
    match target(&object_of(&pairs)) {
        Some(target) => Read::Target(target),
        None => Read::Invalid,
    }
}

fn reply(outcome: &Outcome) -> Reply {
    Reply { status: outcome.status(), body: outcome.render(), no_store: true }
}
fn invalid() -> Outcome {
    Outcome { ok: false, setup: None, error: Some("native_setup_request_invalid") }
}
fn unavailable() -> Outcome {
    Outcome { ok: false, setup: None, error: Some("native_setup_store_unavailable") }
}

/// `GET` and `POST` of `connections/native-setup`. `service` is `None` when the profile cannot hold the store.
pub fn serve_setup(service: Option<&Arc<SetupService>>, method: &str, raw_query: &str, body: &[u8], session_key: &str) -> Reply {
    if method == "GET" {
        return match read_query(raw_query, Recovery::parse, Target::parse) {
            Read::Invalid => reply(&invalid()),
            Read::Recover(recovery) => reply(&service.map_or_else(unavailable, |s| s.recover(&recovery, session_key))),
            Read::Target(target) => reply(&service.map_or_else(unavailable, |s| s.read(&target, session_key))),
        };
    }
    let parsed = match managed::object_body(body, "native_setup_request_invalid") {
        Ok(parsed) => parsed,
        Err(refusal) => return refusal,
    };
    let Some(action) = Action::parse(&parsed) else { return reply(&invalid()) };
    reply(&service.map_or_else(unavailable, |s| s.execute(&action, session_key)))
}

fn login_reply(outcome: &login::Outcome) -> Reply {
    Reply { status: outcome.status(), body: outcome.render(), no_store: true }
}
fn login_error(error: &'static str) -> login::Outcome {
    login::Outcome { ok: false, flow: None, error: Some(error) }
}

/// `GET` and `POST` of `connections/login`. `service` is `None` when the profile cannot hold the store.
pub fn serve_login(service: Option<&Arc<login::LoginService>>, method: &str, raw_query: &str, body: &[u8], session_key: &str) -> Reply {
    let unavailable = || login_error("connection_login_store_unavailable");
    if method == "GET" {
        return match read_query(raw_query, login::Recovery::parse, login::Target::parse) {
            Read::Invalid => login_reply(&login_error("connection_login_request_invalid")),
            Read::Recover(recovery) => login_reply(&service.map_or_else(unavailable, |s| s.recover(&recovery, session_key))),
            Read::Target(target) => login_reply(&service.map_or_else(unavailable, |s| s.read(&target, session_key))),
        };
    }
    let parsed = match managed::object_body(body, "connection_login_request_invalid") {
        Ok(parsed) => parsed,
        Err(refusal) => return refusal,
    };
    let Some(action) = login::Action::parse(&parsed) else { return login_reply(&login_error("connection_login_request_invalid")) };
    login_reply(&service.map_or_else(unavailable, |s| s.execute(&action, session_key)))
}
