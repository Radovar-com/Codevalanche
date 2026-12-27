//! Public fields supplied by the POST route. Project-specific fields stay untouched.
use serde::Serialize;

#[derive(Serialize)]
pub struct AdoptionAccepted {
    pub ok: bool,
}

#[derive(Serialize)]
pub struct AdoptionRefused {
    pub ok: bool,
    pub error: &'static str,
}
