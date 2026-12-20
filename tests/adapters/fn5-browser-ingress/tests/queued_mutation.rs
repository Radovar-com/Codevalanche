#![cfg(all(debug_assertions, feature = "browser-ingress-queue-fixture"))]

#[test]
fn public_browser_mutation_keeps_its_epoch_while_waiting_for_the_proxy_permit() {
    for with_demand in [false, true] {
        for logout in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            fn5_browser_ingress_contracts::assert_queued_browser_mutation(
                directory.path(),
                with_demand,
                logout,
            );
        }
    }
}
