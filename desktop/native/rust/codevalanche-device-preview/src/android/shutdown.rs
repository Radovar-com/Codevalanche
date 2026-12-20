//! `codevalancheAndroidShutdown.ts`: the shell's private quit door.
use crate::ordered::Json;

pub struct Answer {
    pub status: u16,
    pub body: String,
}

/// `auth`: the private-control check (`Err(status)` for a refusal). `browser_headers`:
/// the request carries `origin`, `referer` or `cookie`. `devices`: a device was ever created.
/// A device stop that fails answers 503 `unavailable`.
pub fn answer(auth: Result<(), u16>, browser_headers: bool, devices: bool, stop: &dyn Fn() -> Result<(), ()>) -> Answer {
    let refused = |status: u16| Answer { status, body: Json::object().with("ok", false).with("code", "permission").render() };
    match auth {
        Err(status) => return refused(status),
        Ok(()) if browser_headers => return refused(403),
        Ok(()) => {}
    }
    // The shell waits on this at every quit; with no device ever created there is nothing to stop.
    if devices && stop().is_err() {
        return Answer { status: 503, body: Json::object().with("ok", false).with("code", "unavailable").render() };
    }
    Answer { status: 200, body: Json::object().with("ok", true).render() }
}
