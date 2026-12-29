//! Public notification fields sent with the inventory. No stored values.
pub const CURRENT: &str = "current";
pub const PENDING: &str = "pending";

pub(super) fn delivery(delivered: bool) -> &'static str {
    if delivered { CURRENT } else { PENDING }
}

pub const READY: &str = "ready";
pub const MUTATION_PENDING: &str = "mutation_pending";

pub(in super::super) fn runtime(ready: bool) -> &'static str {
    if ready { READY } else { MUTATION_PENDING }
}
