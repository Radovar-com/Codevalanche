use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

struct ScratchRoot(PathBuf);

impl ScratchRoot {
    fn new(label: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-bridge-tls-host-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        Self(root)
    }
}

impl Drop for ScratchRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn invoke(root: &PathBuf, subcommand: &str, payload: Option<Value>) -> (Value, i32) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-bridge-tls-host"))
        .arg(subcommand)
        .arg("--state-root")
        .arg(root)
        .stdin(if payload.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn host");
    if let Some(payload) = payload {
        writeln!(child.stdin.take().unwrap(), "{payload}").unwrap();
    }
    let output = child.wait_with_output().unwrap();
    let response: Value = serde_json::from_slice(&output.stdout).expect("one response line");
    (response, output.status.code().expect("exit code"))
}

fn ensured(response: &Value) -> &Value {
    assert_eq!(response["type"], "result", "{response}");
    assert_eq!(response["result"]["kind"], "certificate_ensured", "{response}");
    &response["result"]
}

#[test]
fn first_run_generates_and_second_run_reloads_the_same_fingerprint() {
    let scratch = ScratchRoot::new("idempotent");
    let root = &scratch.0;

    let (first, code) = invoke(root, "ensure-certificate", Some(json!({})));
    assert_eq!(code, 0, "{first}");
    let first_result = ensured(&first);
    assert_eq!(first_result["created"], true);
    let cert_path = PathBuf::from(first_result["certPemPath"].as_str().expect("cert path"));
    let key_path = PathBuf::from(first_result["keyPemPath"].as_str().expect("key path"));
    assert!(cert_path.is_absolute());
    assert!(key_path.is_absolute());
    let fingerprint = first_result["spkiSha256Base64"]
        .as_str()
        .expect("fingerprint")
        .to_owned();
    assert_eq!(fingerprint.len(), 44, "SHA-256 in standard base64");
    assert!(fingerprint.ends_with('='));
    let cert_text = fs::read_to_string(&cert_path).expect("cert exists");
    let key_text = fs::read_to_string(&key_path).expect("key exists");
    assert!(cert_text.contains("BEGIN CERTIFICATE"));
    assert!(key_text.contains("PRIVATE KEY"));

    let (second, code) = invoke(root, "ensure-certificate", Some(json!({})));
    assert_eq!(code, 0, "{second}");
    let second_result = ensured(&second);
    assert_eq!(second_result["created"], false, "the second run reloads");
    assert_eq!(
        second_result["spkiSha256Base64"].as_str().expect("fingerprint"),
        fingerprint,
        "the reloaded pair must report the SAME fingerprint"
    );
    assert_eq!(
        fs::read_to_string(&cert_path).expect("cert unchanged"),
        cert_text
    );
    assert_eq!(
        fs::read_to_string(&key_path).expect("key unchanged"),
        key_text
    );
}

#[test]
fn a_corrupt_file_regenerates_and_reports_the_new_fingerprint() {
    let scratch = ScratchRoot::new("corrupt");
    let root = &scratch.0;

    let (first, code) = invoke(root, "ensure-certificate", Some(json!({})));
    assert_eq!(code, 0, "{first}");
    let first_result = ensured(&first);
    let key_path = PathBuf::from(first_result["keyPemPath"].as_str().expect("key path"));
    let first_fingerprint = first_result["spkiSha256Base64"].as_str().unwrap().to_owned();

    fs::write(&key_path, b"garbage that is not a key").expect("corrupt the key");

    let (regenerated, code) = invoke(root, "ensure-certificate", Some(json!({})));
    assert_eq!(code, 0, "{regenerated}");
    let regenerated_result = ensured(&regenerated);
    assert_eq!(regenerated_result["created"], true, "corruption mints a fresh pair");
    let new_fingerprint = regenerated_result["spkiSha256Base64"].as_str().unwrap();
    assert_ne!(
        new_fingerprint, first_fingerprint,
        "a fresh pair must report a NEW fingerprint, never the dead pin"
    );
    let regenerated_key = fs::read_to_string(&key_path).expect("key regenerated");
    assert!(regenerated_key.contains("PRIVATE KEY"));
}

#[test]
fn refusals_are_typed_json_with_exit_code_two() {
    let scratch = ScratchRoot::new("refusals");
    let root = &scratch.0;

    let (response, code) = invoke(root, "destroy", None);
    assert_eq!(code, 2);
    assert_eq!(response["type"], "refusal");
    assert_eq!(response["code"], "usage_invalid");

    let (response, code) = invoke(root, "ensure-certificate", Some(json!({"smuggled": true})));
    assert_eq!(code, 2, "unknown payload fields are a malformed frame");
    assert_eq!(response["code"], "frame_malformed");

    let child = Command::new(env!("CARGO_BIN_EXE_codevalanche-bridge-tls-host"))
        .arg("ensure-certificate")
        .arg("--state-root")
        .arg("relative/root")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn host");
    let output = child.wait_with_output().unwrap();
    let response: Value = serde_json::from_slice(&output.stdout).expect("response");
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(response["code"], "root_not_absolute");
}

#[cfg(unix)]
#[test]
fn non_unicode_cli_arguments_return_typed_refusals() -> Result<(), Box<dyn std::error::Error>> {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let root = std::env::temp_dir()
        .join(OsString::from_vec(b"nonunicode-\xff".to_vec()));
    let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-bridge-tls-host"))
        .arg("ensure-certificate")
        .arg("--state-root")
        .arg(root)
        .stdin(Stdio::null())
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let response: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(
        response.get("type").and_then(Value::as_str),
        Some("refusal")
    );
    assert_eq!(
        response.get("code").and_then(Value::as_str),
        Some("usage_invalid")
    );
    assert!(!String::from_utf8_lossy(&output.stderr).contains("panicked"));
    Ok(())
}
