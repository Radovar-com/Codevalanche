//! Public options displayed on the account pages. HTTP status remains separate.
use super::OidcConfig;
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDisplayOptions {
    pub signup: bool,
    pub enabled_brokers: Vec<&'static str>,
}

pub fn capabilities(config: &OidcConfig) -> Value {
    let brokers = ["google", "apple", "github"]
        .into_iter()
        .filter(|mode| config.enabled_brokers.iter().any(|value| value == mode))
        .collect::<Vec<_>>();
    json!(WebDisplayOptions {
        signup: config.registration_path.as_ref().is_some_and(|path| !path.is_empty()),
        enabled_brokers: brokers,
    })
}
