#[test]
fn fn7_has_explicit_default_off_production_registrations() {
    let rows = astra129_demand::native_route_extensions::REGISTERED;
    let matching: Vec<_> = rows
        .iter()
        .filter(|row| row.flag == "CODEVALANCHE_DESKTOP_FN7_NATIVE")
        .collect();
    // The FN-7 domains, then its auth rows: one flag, one registration list.
    assert_eq!(
        matching.iter().map(|row| row.name).collect::<Vec<_>>(),
        ["fn7", "fn7_auth_entry", "fn7_auth_session", "fn7_auth_logout"],
        "FN7 must be mounted through the 131 extension registry"
    );
    assert!(
        astra129_demand::proxy::http_ingress::extensions::ExtensionTable::from_values(
            rows,
            &Default::default()
        )
        .routes
        .is_empty()
    );
}
