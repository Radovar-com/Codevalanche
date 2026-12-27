//! Response bodies for the two existing GitHub task actions.
use serde::Serialize;
use serde_json::{json, Value};

type TaskDocument = Value;

#[derive(Serialize)]
pub struct TaskRead {
    pub ok: bool,
    pub task: TaskDocument,
}

#[derive(Serialize)]
pub struct TaskPosted {
    pub ok: bool,
}

#[derive(Serialize)]
pub struct TaskRefused {
    pub ok: bool,
    pub code: String,
}

pub(super) fn read(task: TaskDocument) -> Value {
    json!(TaskRead { ok: true, task })
}

pub(super) fn posted() -> Value {
    json!(TaskPosted { ok: true })
}

pub(super) fn refused(code: &str) -> Value {
    json!(TaskRefused { ok: false, code: code.into() })
}
