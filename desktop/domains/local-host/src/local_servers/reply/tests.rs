use super::*;
use crate::local_servers::{parse_launch_servers, LocalServersDomain};

#[test]
fn export_local_server_reply() {
    println!("\nCV_LOCAL_SERVERS {}", json!({"status": INVENTORY_STATUS, "response": Listing::schema()}));
}

fn sample(ok: bool, project: bool, populated: bool) -> (u16, Value) {
    let inventory = Inventory {
        ok,
        generated_at: "now".into(),
        servers: if populated {
            vec![ServerProcess {
                id: "s".into(),
                pid: 7,
                workspace_id: Some("w".into()),
                display_name: "test".into(),
                command: String::new(),
                args: String::new(),
                ports: vec![65535],
                addresses: vec![Address { host: "::1".into(), port: 65535, url: "http://[::1]:65535/".into() }],
            }]
        } else {
            vec![]
        },
        error: (!ok).then(|| "unsupported_platform".into()),
    };
    let launch = project.then(|| {
        if populated {
            parse_launch_servers(r#"{"configurations":[{"port":80}]}"#)
                .into_iter()
                .map(|declaration| LaunchServer { declaration, running: false })
                .collect()
        } else {
            vec![]
        }
    });
    let row = LocalServersDomain::reply(inventory, launch);
    (row.status, row.body_json().unwrap())
}

#[test]
fn local_server_writer_mutations() {
    let verify = |ok, project, populated, members| {
        probe::verify(Listing::schema(), 200, members, || sample(ok, project, populated))
    };
    let total = verify(true, true, true, 21) + verify(true, false, false, 3) + verify(false, true, false, 5);
    assert_eq!(total, 90);
}

#[test]
fn local_server_unpaired_utf16_is_written_directly() {
    let declaration = parse_launch_servers(r#"{"configurations":[{"name":"\ud800","port":80}]}"#).pop().unwrap();
    let inventory = Inventory { ok: true, generated_at: String::new(), servers: vec![], error: None };
    let row = LocalServersDomain::reply(inventory, Some(vec![LaunchServer { declaration, running: true }]));
    assert_eq!(row.status, 200);
    assert!(std::str::from_utf8(row.body_bytes()).unwrap().contains(r#""name":"\ud800""#));
}
