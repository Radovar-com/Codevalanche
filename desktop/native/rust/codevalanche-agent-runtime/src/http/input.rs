//! Native validation of the retained HTTP edge shapes. Domain admission is separate.
use crate::{AgentError, AgentResult};
use serde_json::Value;
use std::sync::OnceLock;
pub fn parse(name: &str, value: &Value) -> AgentResult<Value> {
    static SCHEMAS: OnceLock<Value> = OnceLock::new();
    let schema = SCHEMAS
        .get_or_init(|| {
            serde_json::from_str(include_str!("input_schemas.json"))
                .expect("captured HTTP input schemas")
        })
        .get(name)
        .ok_or_else(|| {
            AgentError::new(
                500,
                "agent_input_schema_unknown",
                "Unknown native Agent input schema.",
            )
        })?;
    codevalanche_projects::studio::history::parse_schema(schema, value).map_err(|error| {
        let mut error = AgentError::from(error);
        error.status = 400;
        error.code = "agent_route_input_invalid".into();
        error
    })
}
