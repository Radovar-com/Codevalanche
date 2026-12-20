mod common;
use common::*;
use creator_native_updates::{
    FeedAuthority, HttpRequest, NativeHttpsTransport, NativeUpdateService,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read},
    path::PathBuf,
    process::{Child, Command, Stdio},
};

struct Origin {
    child: Child,
    base: String,
    cert: Vec<u8>,
}
impl Drop for Origin {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn origin(root: &Root) -> Origin {
    let workspace = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
        .to_path_buf();
    let key = root.0.join("key.pem");
    let cert = root.0.join("cert.pem");
    let openssl = std::env::var_os("FN7_OPENSSL_EXE").unwrap_or_else(|| {
        if cfg!(windows) { "C:/Program Files/Git/usr/bin/openssl.exe".into() } else { "openssl".into() }
    });
    let status = Command::new(openssl)
        .args([
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "2",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=DNS:localhost,IP:127.0.0.1",
            "-keyout",
        ])
        .arg(&key)
        .arg("-out")
        .arg(&cert)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
    fs::write(root.0.join("payload.bin"), PAYLOAD).unwrap();
    let mut child = Command::new(std::env::var_os("FN7_NODE_EXE").unwrap_or_else(|| "node".into()))
        .arg(workspace.join("tests/updates/fn7-https-fixture.mjs"))
        .arg(&key)
        .arg(&cert)
        .arg(root.0.join("feed.json"))
        .arg(root.0.join("payload.bin"))
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let ready: Value = serde_json::from_str(&line).unwrap();
    Origin {
        child,
        base: format!("https://127.0.0.1:{}", ready["port"].as_u64().unwrap()),
        cert: fs::read(cert).unwrap(),
    }
}
#[test]
fn os_tls_download_redirect_repin_and_process_restart_recovery_use_no_node_relay() {
    let root = Root::new();
    let origin = origin(&root);
    let transport = NativeHttpsTransport::for_test_loopback(&origin.cert).unwrap();
    let mut headers = BTreeMap::new();
    headers.insert("Authorization".into(), "Bearer transient-test-only".into());
    let mut redirected = transport
        .get(HttpRequest {
            url: format!("{}/redirect", origin.base),
            headers,
        })
        .unwrap();
    let mut text = String::new();
    redirected.body.read_to_string(&mut text).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap()["authorization"],
        Value::Null
    );
    assert_eq!(
        transport
            .get(HttpRequest {
                url: format!("{}/loop", origin.base),
                headers: BTreeMap::new()
            })
            .err()
            .as_deref(),
        Some("update_redirect_limit")
    );
    assert!(transport
        .get(HttpRequest {
            url: format!("{}/private", origin.base),
            headers: BTreeMap::new()
        })
        .is_err());
    let mut document = body();
    document["installer"]["url"] = json!(format!("{}/artifact", origin.base));
    let (document, key) = sign(document);
    fs::write(
        root.0.join("feed.json"),
        serde_json::to_vec(&document).unwrap(),
    )
    .unwrap();
    let mut configuration = config(&root);
    configuration.feed = Some(FeedAuthority::new(
        format!("{}/feed", origin.base),
        "stable",
        None,
    ));
    let service =
        NativeUpdateService::new_for_test(configuration, vec![key.clone()], transport.clone());
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    drop(service);
    let mut configuration = config(&root);
    configuration.feed = Some(FeedAuthority::new(
        format!("{}/feed", origin.base),
        "stable",
        None,
    ));
    let reopened = NativeUpdateService::new_for_test(configuration, vec![key], transport);
    assert!(reopened.check().ok);
    assert_eq!(reopened.snapshot()["status"], "ready_to_install");
    assert_eq!(
        fs::read(root.0.join("updates/1.2.0/Creator Setup.exe")).unwrap(),
        PAYLOAD
    );
}
