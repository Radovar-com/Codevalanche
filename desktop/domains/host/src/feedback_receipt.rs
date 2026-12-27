//! Public feedback receipt. No request fields are returned.
use serde::Serialize;

const BACKEND: &str = "supabase";
const DELIVERY: &str = "confirmed";

#[derive(Serialize)]
pub struct FeedbackReceipt {
    pub ok: bool,
    pub backend: &'static str,
    pub delivery: &'static str,
    pub id: (),
}

pub(super) fn confirmed() -> FeedbackReceipt {
    FeedbackReceipt {
        ok: true,
        backend: BACKEND,
        delivery: DELIVERY,
        id: (),
    }
}
