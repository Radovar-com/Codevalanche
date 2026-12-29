//! GET providers/acp/connections exposes display metadata only.
use super::{json_answer, ExtensionResponse};
use serde::Serialize;

const OK: u16 = 200;

#[derive(Serialize)]
pub struct Label {
    pub id: String,
    pub label: String,
    pub version: String,
}

#[derive(Serialize)]
pub struct InstalledAgent {
    #[serde(flatten)]
    pub label: Label,
    pub installed: bool,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum AgentOffer {
    Available(Label),
    Present(InstalledAgent),
}

#[derive(Serialize)]
pub struct Listing {
    pub ok: bool,
    pub agents: Vec<AgentOffer>,
}

fn label(id: &str, name: &str, version: impl Into<String>) -> Label {
    Label { id: id.into(), label: name.into(), version: version.into() }
}

pub(super) fn available(id: &str, name: &str, version: impl Into<String>) -> AgentOffer {
    AgentOffer::Available(label(id, name, version))
}

pub(super) fn present(id: &str, name: &str, version: String) -> AgentOffer {
    AgentOffer::Present(InstalledAgent { label: label(id, name, version), installed: true })
}

pub(super) fn listing(agents: Vec<AgentOffer>) -> ExtensionResponse {
    json_answer(OK, &serde_json::json!(Listing { ok: true, agents }))
}
