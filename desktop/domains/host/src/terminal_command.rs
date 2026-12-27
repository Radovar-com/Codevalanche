use crate::{terminal_installation::TerminalInstallation, HttpReply};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;

#[path = "../../../native/rust/codevalanche-native-host/src/desktop_information.rs"]
mod wire;
use wire::{Field, Flag};

type InfoNode = Value;
fn info_string(value: String) -> Value { Value::String(value) }
fn info_object(fields: Vec<(String, Value)>) -> Value { Value::Object(fields.into_iter().collect()) }

wire::record! { CommandState {
    required ok: Flag<true> => "ok",
    required installed: bool => "installed",
    required available: bool => "available",
} }

const READY: u16 = 200;

fn reply(status: u16, body: impl Field) -> HttpReply {
    HttpReply::json(wire::status(status), body.write()).no_store("no-store")
}

fn state(installed: bool, available: bool) -> HttpReply {
    reply(READY, CommandState { ok: Flag, installed, available })
}

#[test]
fn terminal_command_read() {
    let count = wire::verify_message("commandRead", READY, CommandState::schema(), 3, || {
        let response = state(false, true);
        (response.status, response.body)
    });
    println!("\nCV_INFO_BODY {}", json!({
        "id":"terminalCommandRead","status":READY,"response":CommandState::schema(),"mutations":count
    }));
}

const ACTION: &str = "action";
const INSTALL: &str = "install";
const REMOVE: &str = "remove";
const FIELDS: usize = 1;
const BAD_REQUEST: u16 = 400;
const CONFLICT: u16 = 409;
const UNAVAILABLE: u16 = 503;

wire::record! { Refused {
    required ok: Flag<false> => "ok",
} }
wire::tags! { Problem { Request => "Invalid terminal command request." } }
wire::tags! { Code { Invalid => "invalid_json" } }
wire::tags! { Message { Invalid => "Request body is not valid JSON." } }

struct RootPath;
impl Field for RootPath {
    fn write(self) -> Value { Value::Array(Vec::new()) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"array","items":{"type":"null"},"maxItems":0}) }
}

wire::record! { Issue {
    required code: Code => "code",
    required path: RootPath => "path",
    required message: Message => "message",
} }
wire::record! { Malformed {
    required ok: Flag<false> => "ok",
    required error: Problem => "error",
    required issues: Vec<Issue> => "issues",
} }

fn refused(status: u16) -> HttpReply { reply(status, Refused { ok: Flag }) }
fn malformed() -> HttpReply {
    reply(BAD_REQUEST, Malformed {
        ok: Flag, error: Problem::Request,
        issues: vec![Issue { code: Code::Invalid, path: RootPath, message: Message::Invalid }],
    })
}

#[test]
fn terminal_command_write() {
    fn emit(response: HttpReply) -> (u16, Value) { (response.status, response.body) }
    let mut mutations = wire::verify_message("commandWrite", READY, CommandState::schema(), 3,
        || emit(state(true, true)));
    mutations += wire::verify_message("commandJson", BAD_REQUEST, Malformed::schema(), 6, || emit(malformed()));
    for status in [BAD_REQUEST, CONFLICT, UNAVAILABLE] {
        mutations += wire::verify_message("commandRefused", status, Refused::schema(), 1, || emit(refused(status)));
    }
    println!("\nCV_INFO_BODY {}", json!({
        "id":"terminalCommandWrite","mutations":mutations,
        "request":{"type":"object","properties":{(ACTION):{"enum":[INSTALL,REMOVE]}},
                   "required":[ACTION],"additionalProperties":false},
        "limits":{"fields":FIELDS},"unavailable":UNAVAILABLE,
        "responses":{
            (READY.to_string()):CommandState::schema(),
            (BAD_REQUEST.to_string()):{"anyOf":[Refused::schema(),Malformed::schema()]},
            (CONFLICT.to_string()):Refused::schema(),
            (UNAVAILABLE.to_string()):Refused::schema()
        }
    }));
}

pub struct TerminalCommandOwner {
    installation: TerminalInstallation,
    launch_token: String,
}
impl TerminalCommandOwner {
    pub fn new(installation: TerminalInstallation, launch_token: String) -> Self {
        Self {
            installation,
            launch_token,
        }
    }
    fn bound(&self) -> bool {
        if !cfg!(windows) || self.launch_token.is_empty() {
            return false;
        }
        std::fs::read(
            self.installation
                .profile()
                .join("auth/terminal-session.json"),
        )
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|record| record["token"].as_str().map(str::to_owned))
        .is_some_and(|token| token == self.launch_token)
    }
    /// Session/permission admission is supplied by the ingress. This additional
    /// binding refuses descriptors left by a different application launch.
    pub fn handle(&self, method: &str, body: &str) -> Option<HttpReply> {
        match method {
            "GET" => {
                let (installed, available) = if self.bound() {
                    self.installation.state()
                } else {
                    (false, false)
                };
                Some(state(installed, available))
            }
            "POST" => {
                if !self.bound() {
                    return Some(refused(UNAVAILABLE));
                }
                let body: Value = match serde_json::from_str(body) {
                    Ok(body) => body,
                    Err(_) => return Some(malformed()),
                };
                let valid = body.as_object().is_some_and(|object| object.len() == FIELDS)
                    && matches!(body[ACTION].as_str(), Some(INSTALL | REMOVE));
                if !valid {
                    return Some(refused(BAD_REQUEST));
                }
                let result = if body[ACTION] == INSTALL {
                    self.installation.install()
                } else {
                    self.installation.remove()
                };
                Some(if result.is_ok() {
                    let (installed, available) = self.installation.state();
                    state(installed, available)
                } else {
                    refused(CONFLICT)
                })
            }
            _ => None,
        }
    }
}
