use super::*;
#[cfg(windows)]
fn command_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix("\\\\?\\").unwrap_or(&raw).into()
}
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, UNIX_EPOCH},
};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
mod original {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-usage-history-oracle-data.rs"
    ));
}
fn oracle() -> Value {
    serde_json::from_str(original::ORIGINAL_HISTORY_JSON).unwrap()
}
struct LocalOnly;
impl HttpTransport for LocalOnly {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("history cannot make outbound requests")
    }
}
impl SecretCustody for LocalOnly {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("history cannot encrypt/authenticate")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("history cannot open credentials")
    }
}
fn profile() -> (tempfile::TempDir, Context) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp");
    std::fs::create_dir_all(&base).unwrap();
    let root = tempfile::tempdir_in(app_folder(base)).unwrap();
    std::fs::create_dir(root.path().join("profile")).unwrap();
    std::fs::create_dir(root.path().join("home")).unwrap();
    let env = BTreeMap::from([
        (
            "USERPROFILE".into(),
            root.path().join("home").to_string_lossy().into_owned(),
        ),
        (
            "HOME".into(),
            root.path().join("home").to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.path().join("profile").to_string_lossy().into_owned(),
        ),
    ]);
    let context = Context::new(
        root.path().join("profile"),
        env,
        1_800_000_000_000,
        Arc::new(LocalOnly),
        Arc::new(LocalOnly),
    )
    .unwrap();
    (root, context)
}
fn write(root: &Path, file: &Value) {
    use std::io::{Seek, Write};
    let target = root.join(file["path"].as_str().unwrap());
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let mut handle = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&target)
        .unwrap();
    if let Some(prefix) = file["prefixBytes"].as_u64() {
        handle.set_len(prefix).unwrap();
        handle.seek(std::io::SeekFrom::Start(prefix)).unwrap();
    }
    handle
        .write_all(file["text"].as_str().unwrap().as_bytes())
        .unwrap();
    let at = UNIX_EPOCH + Duration::from_millis(file["mtime"].as_u64().unwrap());
    handle
        .set_times(std::fs::FileTimes::new().set_accessed(at).set_modified(at))
        .unwrap();
}

#[test]
fn usage_history_does_not_fall_back_to_real_user_homes() {
    let (_root, mut ctx) = profile();
    ctx.env.clear();
    let history = History::new();
    assert_eq!(history.claude_totals(&ctx), None);
    assert_eq!(history.codex_windows(&ctx), json!([]));
}

#[test]
fn usage_history_never_reads_a_hardlinked_transcript_or_rollout() {
    let (root, mut ctx) = profile();
    let o = oracle();
    let original = root.path().join("private.jsonl");
    std::fs::write(&original, o["claude"]["text"].as_str().unwrap()).unwrap();
    let now = UNIX_EPOCH + Duration::from_millis(ctx.now_ms as u64);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&original)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(now))
        .unwrap();
    let directory = root.path().join("home/.claude/projects");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::hard_link(&original, directory.join("linked.jsonl")).unwrap();
    let history = History::new();
    assert!(history
        .claude_totals(&ctx)
        .is_none_or(|v| v["month"]["inputTokens"] == 0));
    let sessions = root.path().join("codex/sessions/2027/01/15");
    std::fs::create_dir_all(&sessions).unwrap();
    let rollout = root.path().join("private-rollout.jsonl");
    std::fs::write(&rollout, o["codex"][0]["text"].as_str().unwrap()).unwrap();
    std::fs::hard_link(&rollout, sessions.join("rollout-linked.jsonl")).unwrap();
    ctx.env.insert(
        "CODEX_HOME".into(),
        root.path().join("codex").to_string_lossy().into(),
    );
    assert_eq!(history.codex_windows(&ctx), json!([]));
}

#[test]
fn usage_history_merge_compares_json_numbers_as_provider_numbers() {
    let stored =
        json!([{"windowName":"primary","windowMinutes":300.0,"observedAt":1,"usedPercent":1}]);
    let current =
        json!([{"windowName":"renamed","windowMinutes":300,"observedAt":2,"usedPercent":2}]);
    assert_eq!(merge_windows(&stored, &current), current);
}

#[test]
fn usage_history_recomputes_after_clock_moves_backwards() {
    let (root, mut ctx) = profile();
    let relative = "home/.claude/projects/clock.jsonl";
    let at = ctx.now_ms;
    let line = |value| {
        json!({"type":"assistant","timestamp":"2027-01-15T07:00:00.000Z","message":{"usage":{"input_tokens":value}}}).to_string()
    };
    write(
        root.path(),
        &json!({"path":relative,"text":line(5),"mtime":at}),
    );
    let history = History::new();
    assert_eq!(
        history.claude_totals(&ctx).unwrap()["day"]["inputTokens"],
        5
    );
    write(
        root.path(),
        &json!({"path":relative,"text":line(7),"mtime":at+1}),
    );
    ctx.now_ms -= 1;
    let result = history.claude_totals(&ctx).unwrap();
    assert_eq!(result["day"]["inputTokens"], 7);
    assert_eq!(result["computedAt"], ctx.now_ms);
}

#[cfg(windows)]
fn create_junction(link: &Path, target: &Path) {
    use std::{process::Command, sync::atomic::AtomicBool};
    let executable = PathBuf::from(std::env::var("SystemRoot").unwrap())
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = Command::new(executable);
    command.args(["-NoLogo","-NoProfile","-NonInteractive","-Command","$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:FN2_LINK -Target $env:FN2_TARGET | Out-Null"]).env("FN2_LINK",command_path(link)).env("FN2_TARGET",command_path(target));
    let output = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut command,
        &[],
        Duration::from_secs(10),
        8192,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        output.success,
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn usage_history_never_traverses_directory_links() {
    let (root, mut ctx) = profile();
    let target = root.path().join("other");
    std::fs::create_dir_all(&target).unwrap();
    let file = json!({"path":"other/transcript.jsonl","text":oracle()["claude"]["text"],"mtime":ctx.now_ms});
    write(root.path(), &file);
    let projects = root.path().join("home/.claude/projects");
    std::fs::create_dir_all(&projects).unwrap();
    let link = projects.join("linked");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &link).unwrap();
    #[cfg(windows)]
    create_junction(&link, &target);
    assert!(History::new()
        .claude_totals(&ctx)
        .is_none_or(|value| value["month"]["inputTokens"] == 0));
    let codex = root.path().join("codex");
    let sessions = codex.join("sessions");
    std::fs::create_dir_all(&sessions).unwrap();
    let session_link = sessions.join("2027");
    let session_target = root.path().join("other/year");
    write(
        root.path(),
        &json!({"path":"other/year/01/15/rollout-injected.jsonl","text":oracle()["codex"][0]["text"],"mtime":ctx.now_ms}),
    );
    #[cfg(unix)]
    std::os::unix::fs::symlink(&session_target, &session_link).unwrap();
    #[cfg(windows)]
    create_junction(&session_link, &session_target);
    ctx.env
        .insert("CODEX_HOME".into(), codex.to_string_lossy().into());
    assert_eq!(History::new().codex_windows(&ctx), json!([]));
    #[cfg(windows)]
    {
        std::fs::remove_dir(&link).unwrap();
        std::fs::remove_dir(&session_link).unwrap();
    }
}
/// Codex's own card adds Codex's history only: with 4,001 Claude transcripts on
/// disk not one of them is read for it, and the page that shows both still is.
#[test]
fn codex_card_never_reads_or_waits_for_claude_transcripts() {
    let (root, mut ctx) = profile();
    ctx.env.insert("CLAUDE_CONFIG_DIR".into(), root.path().join("many-claude").to_string_lossy().into_owned());
    let project = claude_root(&ctx).unwrap().join("p");
    std::fs::create_dir_all(&project).unwrap();
    let row = json!({"type":"assistant","timestamp":chrono::DateTime::from_timestamp_millis(ctx.now_ms).unwrap().to_rfc3339(),
        "requestId":"r","message":{"id":"m","model":"m","usage":{"input_tokens":1,"output_tokens":1}}}).to_string();
    for index in 0..4001 {
        std::fs::write(project.join(format!("{index}.jsonl")), &row).unwrap();
    }
    let sessions = root.path().join("codex/sessions/2027/01/15");
    std::fs::create_dir_all(&sessions).unwrap();
    std::fs::write(sessions.join("rollout-a.jsonl"), oracle()["codex"][0]["text"].as_str().unwrap()).unwrap();
    ctx.env.insert("CODEX_HOME".into(), root.path().join("codex").to_string_lossy().into_owned());
    // The rollout must belong to a real fixture account in both named homes.
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let claims = json!({"exp":4_000_000_000_i64,"https://api.openai.com/auth":{
        "chatgpt_account_id":"fixture","chatgpt_user_id":"fixture-user"}});
    let token = format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()));
    let login = json!({"auth_mode":"chatgpt","tokens":{"id_token":token,"access_token":token,
        "refresh_token":"fixture","account_id":"fixture"}}).to_string();
    for path in ["profile/providers/codex-subscription/auth.json", "codex/auth.json"] {
        write(root.path(), &json!({"path":path,"text":login,"mtime":1_799_000_000_000_i64}));
    }
    for key in ["FN2_CODEX_EXECUTABLE", "CODEVALANCHE_CLAUDE_CLI_PATH"] {
        ctx.env.insert(key.into(), root.path().join("unavailable").to_string_lossy().into_owned());
    }
    let service = super::super::UsageService::new();
    assert_ne!(service.history.codex_windows(&ctx), json!([]), "Codex's own history has limits to show");
    let read = |local: &str| {
        let mut request = crate::Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null);
        request.query.insert("local".into(), local.into());
        let started = std::time::Instant::now();
        let response = service.handle(&ctx, &request).unwrap();
        assert_eq!(response.status, 200);
        eprintln!("local={local}: {:?}", started.elapsed());
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    let transcripts_read = || service.history.claude.lock().unwrap().files.len();
    let codex = read("codex");
    assert_eq!(transcripts_read(), 0, "Codex's card read Claude's transcripts");
    assert_eq!(codex["local"]["anthropic-cli"], Value::Null);
    let both = read("1");
    assert_eq!(transcripts_read(), 4001, "none is left out");
    assert_eq!(both["local"]["anthropic-cli"]["partial"], false);
    assert_eq!(both["local"]["anthropic-cli"]["day"]["inputTokens"], 1);
    assert!(codex["local"]["codex"]["rateLimitWindows"].as_array().is_some_and(|windows| !windows.is_empty()), "{codex}");
    assert_eq!(codex["local"]["codex"], both["local"]["codex"]);
}

#[test]
fn unattributed_codex_rollouts_do_not_read_claude_history_or_supply_limits() {
    let (root, mut ctx) = profile();
    ctx.env.insert("CLAUDE_CONFIG_DIR".into(), root.path().join("many-claude").to_string_lossy().into_owned());
    let project = claude_root(&ctx).unwrap().join("p");
    std::fs::create_dir_all(&project).unwrap();
    let row = json!({"type":"assistant","timestamp":chrono::DateTime::from_timestamp_millis(ctx.now_ms).unwrap().to_rfc3339(),
        "requestId":"r","message":{"id":"m","model":"m","usage":{"input_tokens":1,"output_tokens":1}}}).to_string();
    for index in 0..4001 {
        std::fs::write(project.join(format!("{index}.jsonl")), &row).unwrap();
    }
    let sessions = root.path().join("codex/sessions/2027/01/15");
    std::fs::create_dir_all(&sessions).unwrap();
    std::fs::write(sessions.join("rollout-a.jsonl"), oracle()["codex"][0]["text"].as_str().unwrap()).unwrap();
    ctx.env.insert("CODEX_HOME".into(), root.path().join("codex").to_string_lossy().into_owned());
    let service = super::super::UsageService::new();
    let mut request = crate::Request::new("GET", "/api/codevalanche-desktop/usage", Value::Null);
    request.query.insert("local".into(), "codex".into());
    let response = service.handle(&ctx, &request).unwrap();
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert!(body["local"].is_object());
    assert_eq!(service.history.claude.lock().unwrap().files.len(), 0);
    assert!(body["local"]["anthropic-cli"].is_null());
    assert!(body["local"]["codex"].is_null());
}
