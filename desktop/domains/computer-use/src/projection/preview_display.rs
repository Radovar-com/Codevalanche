use crate::AuthoritySnapshot;
use codevalanche_computer_use_protocol::ComputerUseSession;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct PreviewDisplay {
    pub ok: bool,
    pub authority: AuthoritySnapshot,
    pub session: ComputerUseSession,
    pub observation: Value,
}
