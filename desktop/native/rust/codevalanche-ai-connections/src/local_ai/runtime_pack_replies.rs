//! Public answers of an install. The pack service still owns every decision.
use super::{LocalError, Response};
use serde::Serialize;
use serde_json::json;
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackReady {
    pub ok: bool,
    pub status_code: u16,
    pub pack_id: String,
    pub payload_root: PathBuf,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackFailure {
    pub ok: bool,
    pub status_code: u16,
    pub error: String,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRefused {
    pub ok: bool,
    pub status_code: u16,
    pub pack_id: String,
    pub error: String,
    pub message: String,
}

pub(super) fn unsupported() -> Response {
    Response::json(400, json!(PackFailure {
        ok: false, status_code: 400, error: "unsupported_runtime_pack_action".into(),
        message: "Unsupported runtime-pack action.".into(),
    }))
}

pub(super) fn activated(id: &str, payload_root: PathBuf) -> Response {
    Response::json(200, json!(PackReady {
        ok: true, status_code: 200, pack_id: id.into(), payload_root,
        message: format!("{id} was verified and activated."),
    }))
}

pub(super) fn refused(id: &str, e: LocalError) -> Response {
    Response::json(e.status, json!(PackRefused {
        ok: false, status_code: e.status, pack_id: id.into(), error: e.code, message: e.message,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_answers_keep_the_names_the_screen_reads() {
        let ready = PackReady { ok: true, status_code: 200, pack_id: "p".into(), payload_root: "r".into(), message: "m".into() };
        assert_eq!(json!(ready), json!({"ok":true,"statusCode":200,"packId":"p","payloadRoot":"r","message":"m"}));
        let refused = PackRefused { ok: false, status_code: 409, pack_id: "p".into(), error: "e".into(), message: "m".into() };
        assert_eq!(json!(refused), json!({"ok":false,"statusCode":409,"packId":"p","error":"e","message":"m"}));
    }
}
