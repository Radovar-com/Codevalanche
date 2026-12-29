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

#[test]
fn information_terminal_commands() {
    use crate::{native_route_fn7::NativeFn7, proxy::http_ingress::extensions::ExtensionHandler};
    use codevalanche_desktop_domain_api::{self as api, Access, Domain, Owner};
    use serde_json::json;

    let route = api::ROUTES.iter()
        .find(|route| route.owner == Owner::Native(Domain::TerminalCommand)).unwrap();
    // Only read the frame's body limit. No owner, session or command is started.
    let adapter = NativeFn7::new(api::Router::new(), String::new(), String::new());
    for (id, method) in [("terminalCommandRead", "GET"), ("terminalCommandWrite", "POST")] {
        let method = route.methods.split(", ").find(|m| *m == method).unwrap();
        let request = api::Request {
            path: route.path.into(), method: method.into(), body: String::new(),
            query: Vec::new(), headers: Default::default(), now_ms: 0,
        };
        let Some(Access::Tenant(action)) = api::required_access(&request) else { panic!("terminal command route") };
        println!("\nCV_INFO_ROUTE {}", json!({
            "id":id, "path":route.path, "method":method, "action":action,
            "requestBytes":adapter.max_body_at(route.path,&method.parse().unwrap(),action),
            "deadlines":{"nativeMs":null}
        }));
    }
}
