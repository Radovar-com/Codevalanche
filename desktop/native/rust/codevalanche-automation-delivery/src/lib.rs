#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]

mod authority;
mod activation;
mod contract;
mod retire;
mod schedule;
mod store;
mod zone_rules;

pub use authority::{AnswerAdmissionV1, AutomationDeliveryAuthority, FRESH_SCHEDULE_WINDOW_MS};
pub use contract::*;
pub use schedule::{latest_due_occurrence, next_occurrence};
pub use store::AuthorityStore;

mod clock_deadlines;
pub use clock_deadlines::{read_clock_deadlines, RetryClockDeadlineV1};
