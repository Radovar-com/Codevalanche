use codevalanche_computer_use_protocol::ApplicationRule;
use serde::Serialize;

#[derive(Serialize)]
pub struct RuleRevoked {
    pub ok: bool,
}

#[derive(Serialize)]
pub struct RuleUpserted {
    pub ok: bool,
    pub rule: ApplicationRule,
}
