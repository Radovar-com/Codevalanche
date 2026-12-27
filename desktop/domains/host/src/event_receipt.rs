//! Public event receipt. Keep the provider's optional fields, including
//! any override of the initial flag, in the same insertion order as ok_merge.
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Serialize)]
pub struct EventAcknowledgement<'a> {
    pub ok: bool,
    #[serde(flatten)]
    pub additional: Option<&'a Map<String, Value>>,
}
