#[path = "../../../../desktop/src-tauri/src/commands/authorities/account_session_renewal.rs"]
mod receipts;

#[test]
fn only_the_exact_grant_can_consume_its_single_use_renewal_receipt() {
    let receipts = receipts::RenewalGrantReceipts::default();
    receipts.remember("refresh-a");
    assert!(!receipts.consume("interactive-b"));
    assert!(receipts.consume("refresh-a"));
    assert!(!receipts.consume("refresh-a"));
    receipts.remember("refresh-a");
    receipts.clear();
    assert!(!receipts.consume("refresh-a"));
}

#[test]
fn unconsumed_grants_are_bounded_and_old_receipts_do_not_survive_the_bound() {
    let receipts = receipts::RenewalGrantReceipts::default();
    for index in 0..33 {
        receipts.remember(&format!("grant-{index}"));
    }
    assert!(!receipts.consume("grant-0"));
    assert!(receipts.consume("grant-32"));
}
