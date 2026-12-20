use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn secrets_do_not_reach_real_stderr_or_any_retained_file() {
    let dir = tempfile::tempdir().unwrap();
    let secrets = [
        "sk-proj-Fake54abcdefghijklmnop123456",
        "ghp_Fake54abcdefghijklmnop123456",
        "xoxb-1234567890-Fake54abcdefghijklmnop",
        "ya29.Fake54abcdefghijklmnop123456",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFNTQifQ.Fake54abcdefghijklmnop",
        "-----BEGIN PRIVATE KEY-----\nFake54PemBodyabcdefghijk\n-----END PRIVATE KEY-----",
        "https://user:urlPassword54@example.org/path?refresh_token=opaque-oauth-54",
        "fake54@example.org",
        "C:\\Users\\Maria O'Ștefănescu\\app\\state.json",
    ];
    let fixture = serde_json::json!({"messages": secrets, "details": {
        "prompt":"private conversation 54", "fileContents":"private file bytes 54",
        "refreshToken":"opaque-oauth-54", "nested":{"conversationContent":"private conversation 54"}
    }});
    let mut child = Command::new(env!("CARGO_BIN_EXE_diagnostic-log-probe"))
        .arg(dir.path())
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(fixture.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let mut outputs = vec![
        String::from_utf8(output.stderr).unwrap(),
        String::from_utf8(output.stdout).unwrap(),
    ];
    let files: Vec<_> = std::fs::read_dir(dir.path().join("logs"))
        .unwrap()
        .collect();
    assert!(!files.is_empty());
    for file in files {
        outputs.push(std::fs::read_to_string(file.unwrap().path()).unwrap());
    }
    assert!(outputs[0].contains("[error]"));
    for output in outputs {
        for secret in secrets.iter().chain(
            [
                "Fake54PemBodyabcdefghijk",
                "urlPassword54",
                "opaque-oauth-54",
                "Ștefănescu",
                "private conversation 54",
                "private file bytes 54",
            ]
            .iter(),
        ) {
            assert!(!output.contains(secret), "secret survived a real sink");
        }
    }
}
