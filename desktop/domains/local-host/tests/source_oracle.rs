use codevalanche_local_host_domain::local_servers::*;
use serde_json::Value;

#[test]
fn matches_preserved_typescript_source_oracle() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/source-oracle.json")).unwrap();
    for case in fixture["launch"].as_array().unwrap() {
        assert_eq!(
            serde_json::to_string(&parse_launch_servers(case["input"].as_str().unwrap())).unwrap(),
            case["expectedJson"].as_str().unwrap(),
            "launch input {}",
            case["input"]
        );
    }
    for case in fixture["netstat"].as_array().unwrap() {
        let got = serde_json::to_value(
            parse_netstat(case["input"].as_str().unwrap())
                .into_iter()
                .map(|l| serde_json::json!({"pid":l.pid,"host":l.host,"port":l.port}))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(got, case["expected"]);
    }
    for case in fixture["tasklist"].as_array().unwrap() {
        assert_eq!(
            serde_json::to_value(parse_tasklist(case["input"].as_str().unwrap())).unwrap(),
            case["expected"]
        );
    }
    for case in fixture["grouped"].as_array().unwrap() {
        let listeners = case["listeners"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| Listener {
                pid: l["pid"].as_u64().unwrap(),
                host: l["host"].as_str().unwrap().into(),
                port: l["port"].as_u64().unwrap() as u16,
            })
            .collect::<Vec<_>>();
        let excluded = case["excludePorts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_u64().unwrap() as u16)
            .collect::<Vec<_>>();
        assert_eq!(
            serde_json::to_value(build_processes(
                &listeners,
                &parse_tasklist(case["names"].as_str().unwrap()),
                &[],
                &excluded
            ))
            .unwrap(),
            case["expected"]
        );
    }
}
