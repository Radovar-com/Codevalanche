//! Transport-only, single-use proof that a session grant came from a private
//! renewal admission rather than an interactive account rebind.
use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};

const MAX_RECEIPTS: usize = 32;
const RECEIPT_TTL: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(super) struct RenewalGrantReceipts(Mutex<VecDeque<(String, Instant)>>);

impl RenewalGrantReceipts {
    pub(super) fn remember(&self, grant: &str) {
        let Ok(mut receipts) = self.0.lock() else {
            return;
        };
        receipts.retain(|(value, at)| value != grant && at.elapsed() < RECEIPT_TTL);
        if receipts.len() >= MAX_RECEIPTS {
            receipts.pop_front();
        }
        receipts.push_back((grant.to_owned(), Instant::now()));
    }

    pub(super) fn consume(&self, grant: &str) -> bool {
        let Ok(mut receipts) = self.0.lock() else {
            return false;
        };
        receipts.retain(|(_, at)| at.elapsed() < RECEIPT_TTL);
        let Some(index) = receipts.iter().position(|(value, _)| value == grant) else {
            return false;
        };
        receipts.remove(index);
        true
    }

    pub(super) fn clear(&self) {
        if let Ok(mut receipts) = self.0.lock() {
            receipts.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_expired_grant_is_not_a_renewal_receipt() {
        let receipts = RenewalGrantReceipts(Mutex::new(VecDeque::from([(
            "expired".to_owned(),
            Instant::now() - RECEIPT_TTL,
        )])));
        assert!(!receipts.consume("expired"));
    }
}
