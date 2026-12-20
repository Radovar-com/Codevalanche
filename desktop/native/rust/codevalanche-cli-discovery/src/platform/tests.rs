use crate::*;
use std::os::unix::fs::PermissionsExt;

struct Fixture(std::path::PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "astra122-cli-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
    fn file(&self, name: &str, contents: &str, mode: u32) -> String {
        let target = self.0.join(name);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, contents).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(mode)).unwrap();
        target.to_str().unwrap().into()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn request() -> QualificationInput {
    serde_json::from_value(serde_json::json!({
        "platform":"darwin", "env":{}, "processExecPath":"/usr/bin/node", "searchedAt":"fixture", "nowMs":0,
        "spec":{"cliId":"codex", "configuredPathEnvVars":[], "pathCommand":"cli", "officialLocations":[], "npmGlobalBinName":null, "bundledRuntime":null, "loginShellProbe":false,
            "runtimeAuthority":{"executablePath":"cli", "detail":"fixture", "resolveOnPath":true}, "signInCommand":null, "versionProbe":true},
        "codexVendoredPinnedVersion":null,"codexVendoredBinary":false
    })).unwrap()
}

#[test]
fn a_non_executable_path_candidate_cannot_shadow_a_later_executable() {
    let fixture = Fixture::new();
    fixture.file("bad/cli", "not executable", 0o600);
    let good = fixture.file("good/cli", "#!/bin/sh\nprintf 'codex-cli 0.145.0'\n", 0o700);
    for platform in ["darwin", "linux"] {
        let mut input = request();
        input.platform = platform.into();
        input.env.insert(
            "PATH".into(),
            format!(
                "{}:{}",
                fixture.0.join("bad").display(),
                fixture.0.join("good").display()
            ),
        );
        let result = qualify_with(input, &mut StdRuntime);
        assert_eq!(
            result.discovery.executable_path.as_deref(),
            Some(good.as_str())
        );
        assert_eq!(result.detected_version.as_deref(), Some("0.145.0"));
    }
}

#[test]
fn an_absolute_non_executable_runtime_is_unavailable_before_a_probe() {
    let fixture = Fixture::new();
    let target = fixture.file("cli", "not executable", 0o600);
    let mut input = request();
    input.spec.runtime_authority.executable_path = Some(target);
    input.spec.runtime_authority.resolve_on_path = false;
    assert!(qualify_with(input, &mut StdRuntime)
        .discovery
        .executable_path
        .is_none());
}

#[test]
fn the_real_login_shell_probe_observes_path_without_selecting_a_provider_runtime() {
    let fixture = Fixture::new();
    let cli = fixture.file("login-bin/cli", "#!/bin/sh\nexit 0\n", 0o700);
    let shell = fixture.file(
        "login-shell",
        &format!(
            "#!/bin/sh\n[ \"$1\" = '-l' ] && [ \"$2\" = '-c' ] || exit 9\nprintf '%s' '{}'\n",
            fixture.0.join("login-bin").display()
        ),
        0o700,
    );
    let mut input = request();
    input.spec.runtime_authority.executable_path = None;
    input.spec.login_shell_probe = true;
    input.env = BTreeMap::from([
        ("SHELL".into(), shell),
        ("PATH".into(), "/usr/bin:/bin".into()),
    ]);
    let result = qualify_with(input, &mut StdRuntime);
    assert!(result
        .discovery
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::LoginShellPath
            && entry.path == cli
            && entry.exists));
    assert!(result.discovery.executable_path.is_none());
}

#[test]
fn an_explicit_non_executable_shell_falls_back_to_a_real_account_or_default_shell() {
    let fixture = Fixture::new();
    let shell = fixture.file("shell", "not executable", 0o600);
    let mut input = request();
    input.platform = if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
    .into();
    input.env.insert("SHELL".into(), shell.clone());
    let selected =
        super::login_shell(&input, &mut StdRuntime).expect("an executable account/default shell");
    assert_ne!(selected, shell);
    assert!(StdRuntime.is_executable(&selected));
}

#[test]
fn login_path_reads_the_exported_environment_without_shell_specific_path_expansion() {
    let fixture = Fixture::new();
    let cli = fixture.file("login-bin/cli", "#!/bin/sh\nexit 0\n", 0o700);
    let shell = fixture.file("account-shell", &format!("#!/bin/sh\n[ \"$3\" = '/usr/bin/printenv PATH' ] || exit 9\nPATH='{}'\nexport PATH\nexec /usr/bin/printenv PATH\n", fixture.0.join("login-bin").display()), 0o700);
    let mut input = request();
    input.spec.runtime_authority.executable_path = None;
    input.spec.login_shell_probe = true;
    input.env = BTreeMap::from([("SHELL".into(), shell)]);
    let result = qualify_with(input, &mut StdRuntime);
    assert!(
        result
            .discovery
            .trail
            .iter()
            .any(|entry| entry.source == DiscoverySource::LoginShellPath
                && entry.path == cli
                && entry.exists),
        "{result:?}"
    );
}
