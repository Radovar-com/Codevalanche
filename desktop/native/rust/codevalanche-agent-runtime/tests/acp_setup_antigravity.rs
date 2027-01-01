//! Antigravity (`agy acp`) setup probe against the scripted ACP agent
//! (`examples/fn3_acp_agent_probe.rs`): the Google account already signed in on
//! the PC opens a session without a browser, a signed-out agent never blocks
//! setup, and an asked-for sign-in hands its Google link to the sign-in stream.
//! Needs FN3_ACTOR_FIXTURE (or FN3_ACP_FIXTURE) and FN3_TEST_ROOT.
use codevalanche_agent_runtime::acp_connections::policy;
use codevalanche_agent_runtime::acp_setup::kimi_login::OpenAuthenticationUrl;
use codevalanche_agent_runtime::acp_setup::probe::{antigravity_sign_in_link, probe, Input, SignInLines};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::BTreeMap, path::PathBuf, sync::atomic::AtomicBool, time::Instant};

const LINK: &str = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A51234%2Foauth2callback&state=s1";

fn agent() -> PathBuf {
    match std::env::var_os("FN3_ACP_FIXTURE") {
        Some(path) => path.into(),
        None => PathBuf::from(std::env::var_os("FN3_ACTOR_FIXTURE").expect("build and set FN3_ACTOR_FIXTURE"))
            .with_file_name(format!("fn3_acp_agent_probe{}", std::env::consts::EXE_SUFFIX)),
    }
}
struct Run {
    result: Result<Value, String>,
    frames: Vec<Value>,
    shown: Vec<String>,
}
/// A dedicated agent's environment is its owned profile: the fixture's settings come from the source.
fn run(settings: &[(&str, &str)], authentication: Option<(&str, &str)>, with_stream: bool) -> Run {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let log = temp.path().join("frames.log");
    let mut source: BTreeMap<String, String> = std::env::vars().filter(|(k, _)| k.eq_ignore_ascii_case("SystemRoot") || k.eq_ignore_ascii_case("PATH")).collect();
    source.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    source.insert("FN3_ACP_AUTH".into(), json!([{"id":"oauth-personal","name":"Log in with Google"},{"id":"gemini-api-key","name":"Gemini API key"}]).to_string());
    for (key, value) in settings {
        source.insert((*key).into(), (*value).into());
    }
    let launch = json!({"command":agent().to_string_lossy(),"args":[],"environment":{},"credentialConnectionId":null,"dedicatedAgent":"antigravity"});
    let cancelled = AtomicBool::new(false);
    let home = temp.path().join("home");
    let shown = RefCell::new(vec![]);
    let show = |url: &str, _: Option<&str>, _: bool| -> Result<(), String> {
        shown.borrow_mut().push(url.to_owned());
        Ok(())
    };
    let stream: OpenAuthenticationUrl = &show;
    let result = probe(&launch, &Input { home: &home, source: &source, check_session: true, authentication, cancelled: &cancelled,
        open_authentication_url: with_stream.then_some(stream) });
    let frames = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    Run { result, frames, shown: shown.into_inner() }
}
fn methods(run: &Run) -> Vec<String> {
    run.frames.iter().filter_map(|f| f["method"].as_str().map(str::to_owned)).collect()
}

#[test]
fn the_google_account_signed_in_on_this_pc_opens_a_session_without_a_click() {
    let seen = run(&[], None, false);
    assert_eq!(methods(&seen), ["initialize", "authenticate", "session/new"]);
    assert_eq!(seen.frames[1]["params"]["methodId"], "oauth-personal");
    let record = seen.result.unwrap();
    assert_eq!(record["sessionCreated"], true);
    assert_eq!(record["authenticatedMethodId"], "oauth-personal");
    assert!(seen.shown.is_empty());
}

#[test]
fn a_signed_out_agent_never_blocks_setup_or_opens_a_browser_by_itself() {
    let started = Instant::now();
    let seen = run(&[("FN3_ACP_SIGN_IN_LINK", LINK)], None, true);
    assert!(started.elapsed().as_secs() < 30, "the sign-in link ends the silent check at once");
    assert_eq!(methods(&seen), ["initialize", "authenticate"]);
    let record = seen.result.unwrap();
    assert_eq!(record["sessionCreated"], false);
    assert!(record.get("authenticatedMethodId").is_none());
    assert!(seen.shown.is_empty(), "an unrequested sign-in is not shown");
}

#[test]
fn an_asked_for_sign_in_shows_the_google_link_and_waits_for_it() {
    let seen = run(&[("FN3_ACP_SIGN_IN_LINK", LINK), ("FN3_ACP_SIGN_IN_COMPLETES", "1")], Some(("dedicated:antigravity", "oauth-personal")), true);
    assert_eq!(methods(&seen), ["initialize", "authenticate", "session/new"]);
    assert_eq!(seen.shown, [url::Url::parse(LINK).unwrap().to_string()]);
    let record = seen.result.unwrap();
    assert_eq!(record["sessionCreated"], true);
    assert_eq!(record["authenticatedMethodId"], "oauth-personal");
    // Only the Google sign-in is an Antigravity sign-in.
    let refused = run(&[], Some(("dedicated:antigravity", "gemini-api-key")), true);
    assert_eq!(refused.result.unwrap_err(), "acp_auth_method_forbidden");
}

#[test]
fn only_a_google_https_link_on_the_cli_line_is_a_sign_in_and_other_lines_pass_unchanged() {
    let line = format!("{}{LINK}\r\n", policy::ANTIGRAVITY_SIGN_IN_PREFIX);
    assert_eq!(antigravity_sign_in_link(line.as_bytes()).as_deref(), Some(url::Url::parse(LINK).unwrap().as_str()));
    for other in [
        format!("{}https://evil.example/o/oauth2?x=1\n", policy::ANTIGRAVITY_SIGN_IN_PREFIX),
        format!("{}http://accounts.google.com/o/oauth2\n", policy::ANTIGRAVITY_SIGN_IN_PREFIX),
        format!("{}https://u:p@accounts.google.com/o\n", policy::ANTIGRAVITY_SIGN_IN_PREFIX),
        format!("Note: {}{LINK}\n", policy::ANTIGRAVITY_SIGN_IN_PREFIX),
    ] {
        assert_eq!(antigravity_sign_in_link(other.as_bytes()), None, "{other}");
    }
    let mut lines = SignInLines::new();
    let frame = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n";
    let (passed, found) = lines.push(format!("{frame}{}{LINK}\n{{\"jsonrpc\"", policy::ANTIGRAVITY_SIGN_IN_PREFIX).as_bytes());
    assert_eq!(String::from_utf8(passed).unwrap(), frame);
    assert_eq!(found.len(), 1);
    let (passed, found) = lines.push(b":\"2.0\"}\n");
    assert_eq!(String::from_utf8(passed).unwrap(), "{\"jsonrpc\":\"2.0\"}\n");
    assert!(found.is_empty());
    assert_eq!(lines.finish(), (vec![], vec![]));
}

#[test]
fn the_policy_names_only_the_google_sign_in_and_the_official_pin() {
    let reported = policy::auth_methods(&[json!({"id":"oauth-personal"}), json!({"id":"gemini-api-key"})]);
    assert_eq!(policy::allowed_authentication_methods("dedicated:antigravity", Some(&reported)), ["oauth-personal"]);
    assert!(policy::allowed_authentication_methods("dedicated:antigravity", Some(&policy::auth_methods(&[json!({"id":"gemini-api-key"})]))).is_empty());
    assert!(policy::authentication_permitted("dedicated:antigravity", &reported, Some("oauth-personal"), None));
    assert!(!policy::authentication_permitted("dedicated:antigravity", &reported, None, None));
    let pin = policy::PINS.iter().find(|p| p.agent_id == "antigravity").unwrap();
    assert_eq!((pin.format, pin.command, pin.args, pin.algorithm), ("file", "agy.exe", &["acp"][..], "sha512"));
    assert!(pin.source.starts_with("https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.13-"));
    let installation = json!({"agentId":"antigravity","version":pin.version,"source":pin.source,"publisherManifest":pin.publisher_manifest,
        "integrity":"verified_publisher_checksum","checksum":{"algorithm":"sha512","hex":pin.hex}});
    assert!(policy::dedicated_artifact_allowed("dedicated:antigravity", Some(&installation)));
}

mod own_install {
    //! The person's own `agy` (Google's installer) is used as it is:
    //! nothing is downloaded, and its own updates keep working.
    use codevalanche_agent_runtime::acp_connections::{policy, verify};
    use codevalanche_agent_runtime::acp_setup::user_antigravity::{self, UserAntigravity};
    use serde_json::json;
    use std::collections::BTreeMap;

    fn root() -> tempfile::TempDir {
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap()
    }
    fn program() -> &'static str {
        if cfg!(windows) { "agy.exe" } else { "agy" }
    }

    #[test]
    fn the_agy_on_path_or_in_googles_standard_folder_is_found_and_nothing_else() {
        let temp = root();
        let on_path = temp.path().join("tools");
        let standard = temp.path().join("local").join("agy").join("bin");
        std::fs::create_dir_all(&on_path).unwrap();
        std::fs::create_dir_all(&standard).unwrap();
        let env = |path: &std::path::Path| BTreeMap::from([("PATH".to_owned(), path.to_string_lossy().into_owned()), ("LOCALAPPDATA".to_owned(), temp.path().join("local").to_string_lossy().into_owned())]);
        assert_eq!(user_antigravity::locate_command(&env(&on_path)), None, "no agy anywhere: the pinned build is downloaded");
        std::fs::write(standard.join(program()), b"x").unwrap();
        assert_eq!(user_antigravity::locate_command(&env(&on_path)), Some(standard.join(program())));
        std::fs::write(on_path.join(program()), b"x").unwrap();
        // Outside Windows PATH holds only what may be run.
        #[cfg(unix)]
        std::fs::set_permissions(on_path.join(program()), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        assert_eq!(user_antigravity::locate_command(&env(&on_path)), Some(on_path.join(program())), "PATH first, like the shell");
        std::fs::remove_file(on_path.join(program())).unwrap();
        std::fs::create_dir(on_path.join(program())).unwrap();
        assert_eq!(user_antigravity::locate_command(&env(&on_path)), Some(standard.join(program())), "a folder named agy is not a program");
    }

    #[test]
    fn only_a_plain_version_line_is_an_antigravity_cli() {
        assert_eq!(user_antigravity::parse_version("1.5.13\r\n").as_deref(), Some("1.5.13"));
        assert_eq!(user_antigravity::parse_version("\n 2.0.1 \n").as_deref(), Some("2.0.1"));
        for other in ["", "agy 1.5.13", "1.5", "1.5.13-beta", "v1.5.13", "1..3"] {
            assert_eq!(user_antigravity::parse_version(other), None, "{other}");
        }
    }

    #[test]
    fn the_own_install_record_is_allowed_and_launches_only_the_same_plain_file_with_acp() {
        let temp = root();
        let command = temp.path().join(program());
        std::fs::write(&command, b"x").unwrap();
        let record = user_antigravity::installation(&UserAntigravity { command: command.clone(), version: "1.5.13".into() });
        assert_eq!((&record["distribution"], &record["integrity"], &record["args"]), (&json!("user"), &json!("user_install"), &json!(["acp"])));
        assert!(policy::dedicated_artifact_allowed("dedicated:antigravity", Some(&record)));
        assert!(!policy::dedicated_artifact_allowed("dedicated:kimi-code", Some(&record)), "only Antigravity runs the person's own agy");
        for (key, value) in [("args", json!(["acp", "--yolo"])), ("command", json!("/elsewhere/other.exe")), ("version", json!("latest")), ("integrity", json!("none"))] {
            let mut changed = record.clone();
            changed[key] = value;
            assert!(!policy::dedicated_artifact_allowed("dedicated:antigravity", Some(&changed)), "{key}");
        }
        let launch = command.to_string_lossy().into_owned();
        let acp = vec!["acp".to_owned()];
        assert_eq!(verify::assert_executable(temp.path(), &launch, &acp, Some(&record)), Ok(()));
        // agy updates itself: new bytes in the same file still launch.
        std::fs::write(&command, b"updated").unwrap();
        assert_eq!(verify::assert_executable(temp.path(), &launch, &acp, Some(&record)), Ok(()));
        assert!(verify::assert_executable(temp.path(), &launch, &["acp".to_owned(), "--x".to_owned()], Some(&record)).is_err());
        let other = temp.path().join("sub").join(program());
        assert!(verify::assert_executable(temp.path(), &other.to_string_lossy(), &acp, Some(&record)).is_err(), "a different path than the stored one");
        std::fs::remove_file(&command).unwrap();
        assert!(verify::assert_executable(temp.path(), &launch, &acp, Some(&record)).is_err(), "a removed agy does not launch");
    }

    /// On a PC with Antigravity installed (Maintainer's), the real `agy` is found with its version.
    #[test]
    fn the_real_agy_on_this_pc_is_used_when_present() {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let Some(command) = user_antigravity::locate_command(&env) else { return };
        let found = user_antigravity::locate(&env).expect("an installed agy answers --version");
        assert_eq!(found.command, command);
        assert!(user_antigravity::parse_version(&found.version).is_some());
        assert!(policy::dedicated_artifact_allowed("dedicated:antigravity", Some(&user_antigravity::installation(&found))));
    }
}
