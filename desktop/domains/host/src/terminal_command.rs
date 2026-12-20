use crate::{terminal_installation::TerminalInstallation, HttpReply};
use serde_json::{json, Value};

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
        let answer = |status, body| HttpReply::json(status, body).no_store("no-store");
        match method {
            "GET" => {
                let (installed, available) = if self.bound() {
                    self.installation.state()
                } else {
                    (false, false)
                };
                Some(answer(
                    200,
                    json!({"ok":true,"installed":installed,"available":available}),
                ))
            }
            "POST" => {
                if !self.bound() {
                    return Some(answer(503, json!({"ok":false})));
                }
                let body: Value = match serde_json::from_str(body) {
                    Ok(body) => body,
                    Err(_) => {
                        return Some(answer(
                            400,
                            json!({"ok":false,"error":"Invalid terminal command request.","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}),
                        ))
                    }
                };
                let valid = body.as_object().is_some_and(|object| object.len() == 1)
                    && matches!(body["action"].as_str(), Some("install" | "remove"));
                if !valid {
                    return Some(answer(400, json!({"ok":false})));
                }
                let result = if body["action"] == "install" {
                    self.installation.install()
                } else {
                    self.installation.remove()
                };
                Some(if result.is_ok() {
                    let (installed, available) = self.installation.state();
                    answer(
                        200,
                        json!({"ok":true,"installed":installed,"available":available}),
                    )
                } else {
                    answer(409, json!({"ok":false}))
                })
            }
            _ => None,
        }
    }
}
