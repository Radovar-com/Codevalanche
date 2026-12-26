use codevalanche_browser_data::*;
use serde_json::{Value, json};
use std::{fs, net::TcpListener, path::Path};
fn baseline() -> Value {
    serde_json::from_str(include_str!("../node-baseline.json")).unwrap()
}
fn disk(dir: &Path) -> Value {
    let mut quarantines=fs::read_dir(dir).unwrap().filter_map(Result::ok).filter(|p|p.file_name().to_string_lossy().contains(".corrupt-")).map(|p|json!({"file":p.file_name().to_string_lossy().split(".corrupt-").next().unwrap(),"bytes":fs::read_to_string(p.path()).unwrap()})).collect::<Vec<_>>();
    quarantines.sort_by(|a, b| a["file"].as_str().cmp(&b["file"].as_str()));
    json!({"browser-history.json":fs::read_to_string(dir.join(HISTORY_FILE)).ok(),"browser-downloads.json":fs::read_to_string(dir.join(DOWNLOADS_FILE)).ok(),"quarantine":quarantines})
}
fn seed(dir: &Path, c: &Value) {
    for (field, file, raw, unreadable) in [
        ("history", HISTORY_FILE, "rawHistory", "directoryHistory"),
        (
            "downloads",
            DOWNLOADS_FILE,
            "rawDownloads",
            "directoryDownloads",
        ),
    ] {
        if let Some(v) = c.get(field) {
            fs::write(
                dir.join(file),
                format!("{}\n", serde_json::to_string_pretty(v).unwrap()),
            )
            .unwrap();
        }
        if let Some(v) = c.get(raw).and_then(Value::as_str) {
            fs::write(dir.join(file), v).unwrap();
        }
        if c[unreadable] == true {
            fs::create_dir(dir.join(file)).unwrap();
        }
    }
    if c["staging"] == true {
        fs::create_dir(dir.join(".tmp-private")).unwrap();
    }
}
#[test]
fn datastore_values_and_exact_disk_bytes_match_node_baseline() {
    let base = baseline();
    for c in base["cases"].as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        seed(dir.path(), c);
        for (i, op) in c["ops"].as_array().unwrap().iter().enumerate() {
            let input = &op[1];
            let p = dir.path();
            let result = match op[0].as_str().unwrap() {
                // The Node store read an unreadable list as an empty one; ours says so (its own test below).
                "list_history" => json!(list_history(p, input).unwrap_or_default()),
                "record_history" => {
                    json!(record_history_at(p, input, base["time"].as_str().unwrap()))
                }
                "update_title" => json!(update_history_title(p, input)),
                "remove_history" => json!(remove_history(p, input)),
                "clear_history" => json!(clear_history(p, input)),
                "list_downloads" => json!(list_downloads(p, input).unwrap_or_default()),
                "record_download" => json!(record_download(p, input)),
                "clear_downloads" => json!(clear_downloads(p, input)),
                _ => panic!(),
            };
            assert_eq!(
                result, c["expected"][i]["result"],
                "{} step {i} {} result",
                c["name"], op[0]
            );
            assert_eq!(
                disk(p),
                c["expected"][i]["disk"],
                "{} step {i} {} disk",
                c["name"],
                op[0]
            );
        }
    }
}
fn normalize_body(mut v: Value) -> Value {
    if let Some(issues) = v.get_mut("issues").and_then(Value::as_array_mut) {
        for issue in issues {
            issue.as_object_mut().unwrap().remove("message");
        }
    }
    v
}
#[test]
fn route_status_headers_body_and_disk_match_node_baseline() {
    let base = baseline();
    for (i, c) in base["routeCases"].as_array().unwrap().iter().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        // Identical seed used by the Node conservation runner.
        seed(
            dir.path(),
            &json!({"history":[{"workspaceId":"w1","url":"https://a.dev","title":"Before","visitedAt":"2026-10-20T12:00:00.000Z","visitCount":1}],"downloads":[{"id":"d1","workspaceId":"w1","origin":" https://example.com ","url":" https://example.com/f ","filename":" file.zip ","savedPath":" C:\\temp\\file.zip ","bytes":0,"status":"saved","grantedBy":" mode ","startedAt":"2026-10-21T12:00:00.000Z","completedAt":null,"error":null}]}),
        );
        let query = c["query"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                (
                    v[0].as_str().unwrap().to_owned(),
                    v[1].as_str().unwrap().to_owned(),
                )
            })
            .collect::<Vec<_>>();
        let answer = if c["domain"] == "history" {
            history_route_at(
                dir.path(),
                c["method"].as_str().unwrap(),
                &query,
                c["body"].as_str().unwrap().as_bytes(),
                base["time"].as_str().unwrap(),
            )
        } else {
            downloads_route(
                dir.path(),
                c["method"].as_str().unwrap(),
                &query,
                c["body"].as_str().unwrap().as_bytes(),
            )
        };
        assert_eq!(
            answer.status as u64,
            c["expected"]["status"].as_u64().unwrap(),
            "route {i} status"
        );
        assert_eq!(
            json!(answer.headers),
            c["expected"]["headers"],
            "route {i} headers"
        );
        assert_eq!(
            normalize_body(serde_json::from_slice(&answer.body).unwrap()),
            c["expected"]["body"],
            "route {i} body"
        );
        assert_eq!(disk(dir.path()), c["expected"]["disk"], "route {i} disk");
    }
}
#[test]
fn literal_loopback_target_allowlist_matches_node() {
    for t in baseline()["targets"].as_array().unwrap() {
        assert_eq!(
            json!(parse_reachability_target(t["input"].as_str().unwrap())),
            t["expected"],
            "target {}",
            t["input"]
        );
    }
}
#[test]
fn reachability_probes_tcp_only_and_route_reports_closed_or_open() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://127.0.0.1:{port}/path");
    let q = vec![("url".into(), url.clone())];
    let answer = reachability_route(dir.path(), "GET", &q, b"");
    assert_eq!(answer.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&answer.body).unwrap(),
        json!({"ok":true,"origin":format!("http://127.0.0.1:{port}"),"reachable":true})
    );
    assert!(
        answer
            .headers
            .contains(&("cache-control".into(), "no-store".into()))
    );
    let (mut stream, _) = listener.accept().unwrap();
    use std::io::Read;
    let mut bytes = [0; 1];
    assert_eq!(
        stream.read(&mut bytes).unwrap(),
        0,
        "probe must never send HTTP/TLS bytes"
    );
    drop(stream);
    drop(listener);
    let answer = reachability_route(dir.path(), "GET", &q, b"");
    assert_eq!(
        serde_json::from_slice::<Value>(&answer.body).unwrap()["reachable"],
        false
    );
    for query in [
        vec![],
        vec![("url".into(), url.clone()), ("url".into(), url.clone())],
        vec![("url".into(), "https://example.com".into())],
    ] {
        let a = reachability_route(dir.path(), "GET", &query, b"");
        assert_eq!(a.status, 400);
        assert_eq!(
            serde_json::from_slice::<Value>(&a.body).unwrap(),
            json!({"ok":false,"error":"local_browser_url_invalid"})
        );
    }
}
#[test]
fn concurrent_records_are_serialized_without_lost_rows() {
    let dir = tempfile::tempdir().unwrap();
    std::thread::scope(|scope| {
        for i in 0..40 {
            let p = dir.path();
            scope.spawn(move||{assert!(record_history_at(p,&json!({"workspaceId":"w","url":format!("https://x.dev/{i}")}),"2026-10-28T00:00:00.000Z")); assert!(record_download(p,&json!({"id":format!("d{i}"),"workspaceId":"w","url":"https://x.dev/f","filename":"f","startedAt":"2026-10-28"})));});
        }
    });
    assert_eq!(list_history(dir.path(), &json!({})).unwrap().len(), 40);
    assert_eq!(list_downloads(dir.path(), &json!({})).unwrap().len(), 40);
}

#[test]
fn automatic_and_unsupported_methods_match_the_next_framework_contract() {
    for c in baseline()["methodCases"].as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        let method = c["method"].as_str().unwrap();
        let a = match c["domain"].as_str().unwrap() {
            "history" => history_route(dir.path(), method, &[], b""),
            "downloads" => downloads_route(dir.path(), method, &[], b""),
            _ => reachability_route(dir.path(), method, &[], b""),
        };
        assert_eq!(
            a.status as u64,
            c["expected"]["status"].as_u64().unwrap(),
            "{c}"
        );
        assert_eq!(json!(a.headers), c["expected"]["headers"], "{c}");
        assert_eq!(
            String::from_utf8(a.body).unwrap(),
            c["expected"]["body"].as_str().unwrap(),
            "{c}"
        );
    }
}
#[test]
fn timeout_and_unexpected_errors_are_unknown_and_a_success_wins_over_unknown() {
    use std::io::{Error, ErrorKind};
    for kind in [
        ErrorKind::TimedOut,
        ErrorKind::PermissionDenied,
        ErrorKind::ConnectionReset,
        ErrorKind::AddrNotAvailable,
    ] {
        assert_eq!(classify_probe_error(&Error::from(kind)), None);
    }
    assert_eq!(
        classify_probe_error(&Error::from(ErrorKind::ConnectionRefused)),
        Some(false)
    );
    for (answers, expected) in [
        (vec![None], None),
        (vec![Some(false), None], None),
        (vec![Some(false), Some(false)], Some(false)),
        (vec![None, Some(true)], Some(true)),
        (vec![Some(true), Some(false)], Some(true)),
    ] {
        assert_eq!(combine_reachability(&answers), expected);
    }
}
#[test]
fn localhost_observes_a_real_ipv6_only_listener_and_its_stop() {
    let listener = TcpListener::bind("[::1]:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://localhost:{port}/private?secret=never-forwarded");
    assert_eq!(read_reachability(&url).unwrap().1, Some(true));
    drop(listener);
    assert_eq!(read_reachability(&url).unwrap().1, Some(false));
}

#[test]
fn title_utf16_clipping_and_lone_surrogates_preserve_exact_node_json_and_disk_bytes() {
    let base = baseline();
    let now = base["time"].as_str().unwrap();
    for c in base["utf16Cases"].as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        for (body, expected_response, expected_disk) in [
            ("body", "response", "disk1"),
            ("secondBody", "secondResponse", "disk2"),
            ("titleOnlyBody", "titleOnlyResponse", "disk3"),
        ] {
            let a = history_route_at(p, "POST", &[], c[body].as_str().unwrap().as_bytes(), now);
            assert_eq!(
                a.status,
                200,
                "{body}: {}",
                String::from_utf8_lossy(&a.body)
            );
            assert_eq!(
                String::from_utf8(a.body).unwrap(),
                c[expected_response].as_str().unwrap()
            );
            assert_eq!(
                fs::read_to_string(p.join(HISTORY_FILE)).unwrap(),
                c[expected_disk].as_str().unwrap(),
                "{body}: exact UTF16 disk bytes"
            );
            if body == "body" {
                let a = history_route_at(p, "GET", &[], b"", now);
                assert_eq!(
                    String::from_utf8(a.body).unwrap(),
                    c["listedBody"].as_str().unwrap(),
                    "history GET UTF16 bytes"
                );
            }
        }
    }
}
#[test]
#[cfg(windows)]
fn windows_sharing_failure_never_overwrites_or_quarantines_unreadable_existing_data() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    assert!(record_history_at(
        p,
        &json!({"workspaceId":"w1","url":"https://saved.dev"}),
        "2026-10-28T00:00:00.000Z"
    ));
    let path = p.join(HISTORY_FILE);
    let before = fs::read(&path).unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    assert!(!record_history_at(
        p,
        &json!({"workspaceId":"w1","url":"https://new.dev"}),
        "2026-10-28T00:00:00.000Z"
    ));
    assert!(!remove_history(p, &json!({"url":"https://saved.dev"})));
    assert!(!clear_history(p, &json!({"workspaceId":"w1"})));
    assert!(!clear_history(p, &json!({})));
    let a = history_route(p, "DELETE", &[], b"");
    assert_eq!(a.status, 500);
    assert_eq!(
        serde_json::from_slice::<Value>(&a.body).unwrap(),
        json!({"ok":false})
    );
    drop(held);
    assert_eq!(fs::read(path).unwrap(), before);
    assert!(
        fs::read_dir(p).unwrap().all(|f| !f
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".tmp"))
    );
    assert_eq!(fs::read_dir(p).unwrap().count(), 1);
}
#[test]
fn persisted_download_strings_preserve_utf16_and_negative_zero_when_read_and_rewritten() {
    let base = baseline();
    let c = &base["utf16Downloads"];
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    fs::write(p.join(DOWNLOADS_FILE), c["raw"].as_str().unwrap()).unwrap();
    let answer = downloads_route(p, "GET", &[], b"");
    assert_eq!(
        String::from_utf8(answer.body).unwrap(),
        c["listed"].as_str().unwrap()
    );
    assert!(record_download(p, &c["record"]));
    assert_eq!(
        fs::read_to_string(p.join(DOWNLOADS_FILE)).unwrap(),
        c["disk"].as_str().unwrap()
    );
}

#[test]
fn a_list_that_cannot_be_read_is_an_error_and_no_file_yet_is_an_empty_list() {
    let dir = tempfile::tempdir().unwrap();
    let get = |history: bool| {
        let route = if history { history_route } else { downloads_route };
        let answer = route(dir.path(), "GET", &[], &[]);
        (answer.status, serde_json::from_slice::<Value>(&answer.body).unwrap())
    };
    let files = [(true, "browser-history.json"), (false, "browser-downloads.json")];
    for (history, file) in files {
        assert_eq!(get(history), (200, json!({"ok":true,"entries":[]})));
        // Cut in the middle of a write by another program, then not readable at all.
        std::fs::write(dir.path().join(file), "[{\"id\":").unwrap();
        assert_eq!(get(history), (500, json!({"ok":false})), "{file}");
        std::fs::remove_file(dir.path().join(file)).unwrap();
        std::fs::create_dir(dir.path().join(file)).unwrap();
        assert_eq!(get(history), (500, json!({"ok":false})), "{file}");
    }
}
