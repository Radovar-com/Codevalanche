use codevalanche_local_host_domain::local_servers::parse_launch_servers;
use serde_json::json;

#[test]
fn launch_parser_keeps_only_declared_loopback_origins_and_strips_controls() {
    let raw = "\u{feff}{\"configurations\":[{\"port\":\"3000\",\"name\":\"  Web\\u0000 server  \",\"url\":\"https://127.0.0.1:3000/private?q=1\"},{\"port\":3000,\"name\":\"duplicate\"},{\"port\":80,\"url\":\"https://foreign.example/\"},{\"port\":70000},{\"port\":3.5}]}";
    assert_eq!(
        serde_json::to_value(parse_launch_servers(raw)).unwrap(),
        json!([
            {"id":"launch-3000","name":"Web server","port":3000,"url":"https://127.0.0.1:3000/","source":"launch.json"},
            {"id":"launch-80","name":"Port 80","port":80,"url":"http://localhost:80/","source":"launch.json"}
        ])
    );
}

#[test]
fn launch_names_slice_eighty_utf16_units_even_at_a_surrogate_boundary() {
    let raw=serde_json::json!({"configurations":[{"port":3000,"name":format!("{}😀","a".repeat(79))},{"port":3001,"name":"\u{feff}Hi\u{feff}"}]}).to_string();
    let result = serde_json::to_string(&parse_launch_servers(&raw)).unwrap();
    assert!(
        result.contains(&format!("\"name\":\"{}\\ud83d\"", "a".repeat(79))),
        "{result}"
    );
    assert!(result.contains("\"name\":\"Hi\""));
    let result = serde_json::to_string(&parse_launch_servers(
        r#"{"configurations":[{"port":3002,"name":"lone \ud800"}]}"#,
    ))
    .unwrap();
    assert!(result.contains("\"name\":\"lone \\ud800\""));
}

#[test]
fn launch_limit_counts_only_valid_unique_ports_and_retains_file_order() {
    let mut rows = vec![
        serde_json::json!({"port":false}),
        serde_json::json!({"port":" 12"}),
    ];
    rows.extend(
        (1..30)
            .map(|port| serde_json::json!({"port":port,"name":format!("{}😀", "x".repeat(100))})),
    );
    let result = parse_launch_servers(&serde_json::json!({"configurations":rows}).to_string());
    assert_eq!(result.len(), 24);
    assert_eq!(result[0].port, 1);
    assert_eq!(result[23].port, 24);
    assert_eq!(
        serde_json::to_value(&result[0]).unwrap()["name"],
        "x".repeat(80)
    );
    for raw in ["null", "[]", r#"{"configurations":{}}"#, "invalid"] {
        assert!(parse_launch_servers(raw).is_empty());
    }
}
