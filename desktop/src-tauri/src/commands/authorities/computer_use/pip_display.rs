//! Renderer receipts only. The controller owns every action and decision.
use crate::commands::shell_reply::Flag;
use serde::Serialize;
use serde_json::{json, Value};

type Source = &'static str;

#[derive(Serialize)]
pub struct PipVisibility {
    pub ok: Flag<true>,
    pub visible: bool,
}

#[derive(Serialize)]
pub struct PipShown {
    #[serde(flatten)]
    pub visibility: PipVisibility,
    pub source: Source,
}

pub(super) fn shown() -> Value {
    json!(PipShown {
        visibility: PipVisibility { ok: Flag, visible: true },
        source: "latest_native_observation",
    })
}

pub(super) fn visibility(visible: bool) -> Value {
    json!(PipVisibility { ok: Flag, visible })
}
