use super::*;
use std::fs;

const DRIVER: &str = "anthropic-cli";
fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf, BTreeMap<String, String>) {
    let temp = tempfile::tempdir().unwrap();
    let data = fsx::realpath(temp.path()).unwrap();
    let package = data.join("npm/node_modules/@anthropic-ai/claude-code");
    let binary = package.join("node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe");
    let launcher = package.join("bin/claude.exe");
    let home = data.join("home");
    for dir in [binary.parent().unwrap(), launcher.parent().unwrap(), &home] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(&binary, b"synthetic executable identity").unwrap();
    let env = BTreeMap::from([("APPDATA".into(), data.display().to_string())]);
    (temp, home, binary, launcher, env)
}

#[test]
fn automatic_recognizes_the_npm_claude_binary_pair() {
    let (_temp, home, binary, launcher, env) = fixture();
    let single = configuration_fingerprint(DRIVER, &home, &binary, &env, None).unwrap();
    fs::hard_link(&binary, &launcher).unwrap();
    let pair = configuration_fingerprint(DRIVER, &home, &binary, &env, None).unwrap();
    assert_ne!(pair, single);
    assert_eq!(configuration_fingerprint(DRIVER, &home, &binary, &env, None), Ok(pair));
    assert!(configuration_fingerprint(DRIVER, &home, &launcher, &env, None).is_ok());
    let settings = home.join("settings.json");
    fs::write(&settings, "{}").unwrap();
    fs::hard_link(&settings, home.join("other.json")).unwrap();
    assert_eq!(configuration_fingerprint(DRIVER, &home, &binary, &env, None), Err(CLAUDE_SETTINGS_LINKED));
}

#[test]
fn automatic_rejects_unrelated_binary_links() {
    let (_temp, home, binary, launcher, env) = fixture();
    fs::hard_link(&binary, &launcher).unwrap();
    assert_eq!(configuration_fingerprint("codex", &home, &binary, &env, None), Err(UNAVAILABLE));
    assert_eq!(configuration_fingerprint(DRIVER, &home, &binary, &BTreeMap::new(), None), Err(UNAVAILABLE));
    fs::hard_link(&binary, home.join("third.exe")).unwrap();
    assert_eq!(configuration_fingerprint(DRIVER, &home, &binary, &env, None), Err(UNAVAILABLE));
    let (_second, home, binary, launcher, env) = fixture();
    fs::hard_link(&binary, home.join("moved.exe")).unwrap();
    fs::write(&launcher, b"synthetic executable identity").unwrap();
    fs::hard_link(&launcher, home.join("other.exe")).unwrap();
    assert_eq!(configuration_fingerprint(DRIVER, &home, &binary, &env, None), Err(UNAVAILABLE));
}
