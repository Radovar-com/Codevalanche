use super::{ConsentRequest, Serialize};

#[derive(Serialize)]
pub struct ConsentListing {
    pub ok: bool,
    pub requests: Vec<ConsentRequest>,
    pub cursor: String,
}

#[derive(Serialize)]
pub struct Recorded {
    pub ok: bool,
    pub remembered: bool,
}

#[derive(Serialize)]
pub struct Refused {
    pub ok: bool,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
