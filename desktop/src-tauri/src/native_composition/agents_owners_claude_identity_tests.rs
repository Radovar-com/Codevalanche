//! The Claude subscription binding: signed in or not, from the CLI's own
//! `auth status`. The CLI is a fake `claude` whose `auth status --json` answer
//! the test writes; its home holds a synthetic credential, never a real login.
use super::*;
use codevalanche_agent_runtime::runtime::plan_stores::codex_threads::connection_id;
use codevalanche_ai_connections::{transport::NativeTransport, SecretCustody};
use std::sync::Arc;

const FAKE_CLAUDE: &str = r#"#!/bin/sh
dir=${0%/*}
case "$1" in --version|-v) echo "2.1.200 (Claude Code)"; exit 0 ;; esac
if [ "$1" = auth ]; then cat "$dir/status.json"; exit 0; fi
exit 1
"#;
pub(crate) const SIGNED_IN: &str =
    r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":" Person@Example.com ","subscriptionType":"max"}"#;

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err(String::new())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err(String::new())
    }
}

/// One machine: a home with a synthetic credential, a fake CLI answering
/// `status`, and an environment naming both (as the reservation's launch
/// environment does).
pub(crate) struct Machine {
    _temp: tempfile::TempDir,
    pub(crate) root: PathBuf,
    pub(crate) env: BTreeMap<String, String>,
}
impl Machine {
    #[cfg(unix)]
    pub(crate) fn new(status: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let claude = root.join("home/.claude");
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::create_dir_all(root.join("profile")).unwrap();
        let credential = claude.join(".credentials.json");
        std::fs::write(&credential, r#"{"claudeAiOauth":{"accessToken":"fixture-not-a-token"}}"#).unwrap();
        std::fs::set_permissions(&credential, std::fs::Permissions::from_mode(0o600)).unwrap();
        let cli = root.join("cli");
        std::fs::create_dir_all(&cli).unwrap();
        std::fs::write(cli.join("claude"), FAKE_CLAUDE).unwrap();
        std::fs::set_permissions(cli.join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(cli.join("status.json"), status).unwrap();
        let text = |p: PathBuf| p.to_string_lossy().into_owned();
        let env = BTreeMap::from([
            ("HOME".to_owned(), text(root.join("home"))),
            ("CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(), text(cli.join("claude"))),
            ("CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH".to_owned(), text(root.join("marker.json"))),
            ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
        ]);
        Self { _temp: temp, root, env }
    }
    pub(crate) fn status(&self, status: &str) {
        std::fs::write(self.root.join("cli/status.json"), status).unwrap();
    }
    pub(crate) fn credential(&self) -> PathBuf {
        self.root.join("home/.claude/.credentials.json")
    }
    /// The verification record is a per-machine fact both readers write; each
    /// answer starts from none.
    fn forget(&self) {
        let _ = std::fs::remove_file(self.root.join("marker.json"));
    }
    fn context(&self) -> Context {
        let transport = NativeTransport::from_environment(&BTreeMap::new()).unwrap();
        Context::new(self.root.join("profile"), BTreeMap::new(), now(), Arc::new(transport), Arc::new(NoCustody)).unwrap()
    }
    fn bind(&self) -> serde_json::Value {
        self.forget();
        match bind(self.context(), self.env.clone()) {
            Ok(account) => serde_json::json!({
                "credentialFingerprint": account.credential_fingerprint,
                "accountScope": account.account_scope.map(|s| serde_json::json!({"accountRef": s.account_ref, "configDir": s.config_dir})),
            }),
            Err(error) => serde_json::json!({"error": error.code}),
        }
    }
}
fn now() -> i64 {
    crate::native_composition::agents_owners_codex_identity::now_ms()
}
pub(crate) fn person() -> String {
    connection_id("anthropic-cli", Some("person@example.com"))
}

#[cfg(unix)]
#[test]
fn a_signed_in_cli_binds_its_account_whoever_it_is() {
    let machine = Machine::new(SIGNED_IN);
    let bound = machine.bind();
    assert_eq!(bound["credentialFingerprint"], claude::fingerprint(&machine.credential()).unwrap().as_str());
    assert_eq!(bound["accountScope"]["accountRef"], "person@example.com");
    assert_eq!(bound["accountScope"]["configDir"], machine.root.join("home/.claude").to_str().unwrap());
    // The account the CLI reports is the account: no stored connection has to equal it.
    machine.status(r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"other@example.com"}"#);
    assert_eq!(machine.bind()["accountScope"]["accountRef"], "other@example.com");
    machine.status(r#"{"loggedIn":false}"#);
    assert_eq!(machine.bind()["error"], "claude_cli_not_signed_in");
    machine.status(r#"{"loggedIn":true,"authMethod":"console","apiProvider":"firstParty","email":"person@example.com"}"#);
    assert_eq!(machine.bind()["error"], "claude_cli_not_signed_in");
    std::fs::remove_file(machine.credential()).unwrap();
    assert_eq!(machine.bind()["error"], "claude_cli_not_signed_in");
}

/// The launch environment names the account's home and nothing else: which CLI
/// the run starts is the owner's choice, from its setting or an official place.
#[cfg(unix)]
#[test]
fn the_cli_asked_is_the_one_the_owner_chose_for_the_run() {
    let machine = Machine::new(SIGNED_IN);
    let mut launch = machine.env.clone();
    let configured = launch.remove("CODEVALANCHE_CLAUDE_CLI_PATH").unwrap();
    launch.insert("CLAUDE_CONFIG_DIR".into(), machine.root.join("home/.claude").to_string_lossy().into_owned());
    launch.insert("HOME".into(), machine.root.join("elsewhere").to_string_lossy().into_owned());
    let asked = |owner: BTreeMap<String, String>| {
        machine.forget();
        let mut context = machine.context();
        context.env = owner;
        bind(context, launch.clone()).map(|account| account.account_scope.unwrap().account_ref).map_err(|error| error.code)
    };
    assert_eq!(asked(BTreeMap::from([("CODEVALANCHE_CLAUDE_CLI_PATH".into(), configured)])).unwrap(), "person@example.com");
    let owner_home = machine.root.join("owner");
    let official = owner_home.join(".local/bin");
    std::fs::create_dir_all(&official).unwrap();
    for file in ["claude", "status.json"] {
        std::fs::copy(machine.root.join("cli").join(file), official.join(file)).unwrap();
    }
    assert_eq!(asked(BTreeMap::from([("HOME".into(), owner_home.to_string_lossy().into_owned())])).unwrap(), "person@example.com");
}

#[cfg(unix)]
#[test]
fn a_refreshed_login_is_recorded_under_what_it_is_now() {
    let machine = Machine::new(SIGNED_IN);
    machine.forget();
    let account = bind(machine.context(), machine.env.clone()).unwrap();
    assert_eq!(account.publication_fingerprint().unwrap(), account.credential_fingerprint);
    // The CLI refreshed its login: a new file, a new fingerprint. No second `auth status` is asked.
    std::thread::sleep(std::time::Duration::from_millis(20));
    let replaced = machine.root.join("home/.claude/replaced");
    std::fs::write(&replaced, r#"{"claudeAiOauth":{"accessToken":"fixture-refreshed"}}"#).unwrap();
    std::fs::rename(&replaced, machine.credential()).unwrap();
    let refreshed = claude::fingerprint(&machine.credential()).unwrap();
    assert_ne!(refreshed, account.credential_fingerprint);
    machine.status(r#"{"loggedIn":false}"#);
    assert_eq!(account.publication_fingerprint().unwrap(), refreshed, "the finished turn is not failed by a status read");
    // The credential file gone: the run keeps the fingerprint it started with.
    std::fs::remove_file(machine.credential()).unwrap();
    assert_eq!(account.publication_fingerprint().unwrap(), account.credential_fingerprint);
}

#[test]
fn the_config_dir_is_nodes() {
    let env = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> { pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect() };
    #[cfg(unix)]
    {
        assert_eq!(config_dir(&env(&[("CLAUDE_CONFIG_DIR", " /p/claude/ "), ("HOME", "/h")])).as_deref(), Some("/p/claude"));
        assert_eq!(config_dir(&env(&[("CLAUDE_CONFIG_DIR", "  "), ("HOME", "/h/")])).as_deref(), Some("/h/.claude"));
        assert_eq!(config_dir(&env(&[("USERPROFILE", "/u")])).as_deref(), Some("/u/.claude"));
    }
    let _ = env(&[]);
}

#[cfg(windows)]
fn verify_lab_cli(path: &std::path::Path) -> std::io::Result<()> {
    use sha2::{Digest, Sha256};
    use std::io::{BufRead, BufReader, Error, ErrorKind};

    // Even direct cargo test --ignored runs must use the official native
    // package. A missing credential alone cannot identify the CLI.
    let manifest: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/local-models/harness-manifest-rev3.json"
    )).unwrap();
    let pin = manifest["npmPins"]["packages"].as_array().unwrap().iter()
        .map(|p| &p["nativePackage"])
        .find(|p| p["packageName"] == "@anthropic-ai/claude-code-win32-x64" && p["version"] == "2.1.282")
        .expect("pinned Windows Claude package");
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() != pin["executableSize"].as_u64().unwrap() {
        return Err(Error::new(ErrorKind::InvalidData, "Claude executable size mismatch"));
    }
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut hash = Sha256::new();
    loop {
        let bytes = reader.fill_buf()?;
        if bytes.is_empty() {
            break;
        }
        let count = bytes.len();
        hash.update(bytes);
        reader.consume(count);
    }
    if format!("{:x}", hash.finalize()) != pin["executableSha256"].as_str().unwrap() {
        return Err(Error::new(ErrorKind::InvalidData, "Claude executable SHA-256 mismatch"));
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_claude_lab_rejects_missing_or_substituted_binary() {
    // Test only the admission check. Nothing under this temporary path runs.
    let folder = tempfile::tempdir().unwrap();
    let candidate = folder.path().join("not-the-vendor-binary");
    assert_eq!(verify_lab_cli(&candidate).unwrap_err().kind(), std::io::ErrorKind::NotFound);
    std::fs::write(&candidate, b"wrong artifact").unwrap();
    assert_eq!(verify_lab_cli(&candidate).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
}

#[cfg(windows)]
#[test]
#[ignore = "requires the pinned official Claude CLI and a Windows laboratory on E:"]
fn sterile_windows_profile_refuses_the_official_claude_at_the_native_owner() {
    let exe = PathBuf::from(std::env::var_os("CODEVALANCHE_A3_TEST_CLAUDE").expect("pinned Claude executable"));
    let proof_base = PathBuf::from(std::env::var_os("CODEVALANCHE_A3_TEST_ROOT").expect("lab test directory"));
    let exe = dunce::canonicalize(exe).unwrap();
    let proof_base = dunce::canonicalize(proof_base).unwrap();
    let on_lab_disk = |path: &std::path::Path| path.starts_with("E:/work/build");
    assert!(on_lab_disk(&exe) && on_lab_disk(&proof_base));
    verify_lab_cli(&exe).expect("official pinned Claude binary");
    let temp = tempfile::tempdir_in(proof_base).unwrap();
    let root = temp.path().to_path_buf();
    let home = root.join("home");
    let config = home.join(".claude");
    let env = BTreeMap::from([
        ("CLAUDE_CONFIG_DIR".into(), config.to_string_lossy().into_owned()),
        ("HOME".into(), home.to_string_lossy().into_owned()),
        ("USERPROFILE".into(), home.to_string_lossy().into_owned()),
        ("CODEVALANCHE_CLAUDE_CLI_PATH".into(), exe.to_string_lossy().into_owned()),
    ]);
    std::fs::create_dir_all(config).unwrap();
    std::fs::create_dir_all(root.join("profile")).unwrap();
    let machine = Machine { _temp: temp, root, env };

    assert!(!machine.credential().exists());
    assert_eq!(machine.bind()["error"], "claude_cli_not_signed_in");
    assert!(!machine.credential().exists());
    println!("windows_native_owner=claude_cli_not_signed_in credentials_present=false");
}
