#[test]
fn fn7_has_explicit_default_off_production_registrations() {
    let rows = crate::native_route_extensions::REGISTERED;
    let matching: Vec<_> = rows
        .iter()
        .filter(|row| row.flag == "CODEVALANCHE_DESKTOP_FN7_NATIVE")
        .collect();
    // The FN-7 domains, then its auth rows: one flag, one registration list.
    // Web sign-in and the accounts owners joined the list in 5e8186acc8.
    assert_eq!(
        matching.iter().map(|row| row.name).collect::<Vec<_>>(),
        [
            "fn7",
            "fn7_auth_entry",
            "fn7_auth_web",
            "fn7_auth_session",
            "fn7_auth_logout",
            "fn7_accounts"
        ],
        "the FN7 routes are mounted through the 131 extension registry"
    );
    assert!(
        crate::proxy::http_ingress::extensions::ExtensionTable::from_values(
            rows,
            &Default::default()
        )
        .routes
        .is_empty()
    );
}
