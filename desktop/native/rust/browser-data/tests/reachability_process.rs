//! The local-servers page says which program holds each port (step 2):
//! a reachable loopback port answers with the listening process's pid
//! and executable name, as the operating system reports it.
use codevalanche_browser_data::reachability_route;
use serde_json::Value;
use std::{net::TcpListener, path::Path};

fn ask(url: &str) -> Value {
    let answer = reachability_route(Path::new("."), "GET", &[("url".into(), url.into())], &[]);
    assert_eq!(answer.status, 200, "{}", String::from_utf8_lossy(&answer.body));
    serde_json::from_slice(&answer.body).unwrap()
}

#[cfg(windows)]
#[test]
fn a_reachable_port_names_the_program_listening_on_it() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let body = ask(&format!("http://localhost:{port}/"));
    assert_eq!(body["reachable"], true, "{body}");
    assert_eq!(body["process"]["pid"], std::process::id(), "{body}");
    let exe = std::env::current_exe().unwrap();
    let expected = exe.file_name().unwrap().to_string_lossy().to_string();
    assert_eq!(body["process"]["name"].as_str(), Some(expected.as_str()), "{body}");
}

#[test]
fn a_closed_port_names_no_program() {
    let port = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    let body = ask(&format!("http://127.0.0.1:{port}/"));
    assert_eq!(body["reachable"], false, "{body}");
    assert!(body.get("process").is_none(), "{body}");
}
