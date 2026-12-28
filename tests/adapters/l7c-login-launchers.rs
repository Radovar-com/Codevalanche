// Replays tests/fixtures/fn7-l7c/login-launchers-node.json, which
// the retired login-launchers oracle wrote by running Node's real Codex, Claude and
// Kimi sign-in launches over a temporary profile with fake CLIs. Each case starts the
// same fake with the same environment, and must report what Node reported, start the CLI
// with the same arguments, working directory and environment, and answer a stop as Node
// did. The fakes log and follow a mode file; no real CLI, home or credential is involved.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::Arc,
};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/login-launchers-node.json"));
const SH: &str = r#"#!/bin/sh
d="$(dirname "$0")"
n="$(basename "$0")"
{
  echo "--call $n"
  echo "cwd=$PWD"
  for a in "$@"; do echo "arg=$a"; done
  env | LC_ALL=C sort | sed 's/^/env=/'
} >> "$d/calls.log"
if [ -f "$d/mode-$n" ]; then
  mode="$(head -n 1 "$d/mode-$n")"
  tail -n +2 "$d/mode-$n"
  case "$mode" in
    stay) exec sleep 60 ;;
    exit1) exit 1 ;;
    *) exit 0 ;;
  esac
fi
"#;
/// Set by the npm launcher the Node script is run through, which the native launch does not use.
const LAUNCHER_ONLY: [&str; 2] = ["CODEX_MANAGED_PACKAGE_ROOT", "ELECTRON_RUN_AS_NODE"];
const VOLATILE_ENV: [&str; 4] = ["PWD", "OLDPWD", "SHLVL", "_"];

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("encryption_unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("encryption_unavailable".into())
    }
}

fn calls(tools: &Path, root: &str) -> Vec<Value> {
    let file = tools.join("calls.log");
    let Ok(log) = fs::read_to_string(&file) else { return Vec::new() };
    log.split("--call ")
        .filter(|block| !block.is_empty())
        .map(|block| {
            let lines: Vec<&str> = block.lines().filter(|l| !l.is_empty()).collect();
            let mut env = serde_json::Map::new();
            let mut args = Vec::new();
            let mut cwd = String::new();
            for line in lines.iter().skip(1) {
                if let Some(v) = line.strip_prefix("cwd=") {
                    cwd = v.replace(root, "$R");
                } else if let Some(v) = line.strip_prefix("arg=") {
                    args.push(Value::String(v.replace(root, "$R")));
                } else if let Some(v) = line.strip_prefix("env=") {
                    let (k, value) = v.split_once('=').unwrap_or((v, ""));
                    if !VOLATILE_ENV.contains(&k) && k != "FN2_CODEX_EXECUTABLE" {
                        env.insert(k.to_owned(), Value::String(value.replace(root, "$R")));
                    }
                }
            }
            json!({"cli": lines.first(), "cwd": cwd, "args": args, "env": env})
        })
        .collect()
}

fn closed_json(control: &OwnedLoginControl, within: Duration) -> Value {
    control.wait_owned_closed(within);
    match control.closed() {
        Some(code) => json!({"exitCode": code}),
        None => Value::Null,
    }
}

include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

/// What the fakes were asked. A CLI that stays writes its line while the launch already
/// answers, so this waits (bounded) for the line instead of for a fixed time.
fn asked(tools: &Path, root: &str, frozen: &Value) -> Value {
    let started = Instant::now();
    loop {
        let native = Value::Array(calls(tools, root));
        if native == *frozen || started.elapsed() > Duration::from_secs(10) {
            return native;
        }
        std::thread::park_timeout(Duration::from_millis(5));
    }
}

#[test]
fn every_frozen_launch_starts_answers_and_stops_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut wrong = Vec::new();
    for (step, result) in fixture["steps"].as_array().unwrap().iter().zip(fixture["results"].as_array().unwrap()) {
        let folder = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
        let root = app_folder(folder.path());
        let (user, home, tools) = (root.join("user"), root.join("home"), root.join("tools"));
        for dir in [&user, &home, &tools, &user.join("codex-account-profiles/acct_0000000a"), &user.join("claude-account-profiles/acct_0000000b"), &user.join("claude-account-profiles/acct_0000000c")] {
            fs::create_dir_all(dir).unwrap();
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        for cli in ["codex", "claude", "kimi-bin.sh"] {
            fs::write(tools.join(cli), SH).unwrap();
            fs::set_permissions(tools.join(cli), fs::Permissions::from_mode(0o755)).unwrap();
            if let Some(mode) = step["mode"].as_str() {
                fs::write(tools.join(format!("mode-{cli}")), mode).unwrap();
            }
        }
        let show = |path: &Path| path.display().to_string();
        let here = |text: &str| text.replace("$U", &show(&user)).replace("$HOME", &show(&home));
        let mut env: BTreeMap<String, String> = [
            ("HOME", show(&home)),
            ("PATH", "/usr/bin:/bin".into()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", show(&user)),
            ("CODEVALANCHE_CLAUDE_CLI_PATH", show(&tools.join("claude"))),
            ("FN2_CODEX_EXECUTABLE", show(&tools.join("codex"))),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect();
        for (name, value) in step["env"].as_object().unwrap() {
            env.insert(name.clone(), here(value.as_str().unwrap()));
        }
        let ctx = Context::new(user.clone(), env, 1_700_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();

        let refused = step["hook"] == "throw";
        let mut seen: Option<OwnedLoginControl> = None;
        let mut hook = |control: &OwnedLoginControl| {
            seen = Some(control.clone());
            if refused { Err(()) } else { Ok(()) }
        };
        let program = step["command"].as_str().map(|command| PathBuf::from(here(command)));
        let kind = step["kind"].as_str().unwrap();
        let mut launch = |hook: Hook<'_>| -> Value {
            let started = match kind {
                "codex" => {
                    let answer = codex(&ctx, Path::new(&here(step["cwd"].as_str().unwrap())), hook);
                    return json!({"ok": answer.ok, "launched": answer.launched, "authUrl": answer.auth_url, "failed": answer.error.is_some(), "error": answer.error});
                }
                "claude" => claude(&ctx, &program.clone().unwrap_or(tools.join("claude")), false, hook),
                _ => kimi_from(&ctx, &program.clone().unwrap_or("/bin/sh".into()), &[show(&tools.join("kimi-bin.sh"))], &["login".into(), "--synthetic".into()], &user, hook),
            };
            match started {
                Ok(_) if kind == "claude" => json!({"resolved": true, "hasTerminate": true}),
                Ok(_) => json!({"resolved": true}),
                Err(error) => json!({"rejected": error}),
            }
        };
        let mut answer = launch(&mut hook);
        // Node named no reason for these failures; the native launch gives each its own code.
        if result["result"]["error"].is_null() && answer["error"].is_string() {
            answer["error"] = Value::Null;
        }
        if result["result"]["rejected"] == "failed" && answer["rejected"].is_string() {
            answer["rejected"] = json!("failed");
        }
        let mut after = serde_json::Map::new();
        if step["again"] == true {
            let first = seen.clone().unwrap();
            // The second login ends the first at once: let its line be written before that.
            asked(&tools, &show(&root), &json!([result["calls"][0]]));
            answer = launch(&mut |control: &OwnedLoginControl| {
                seen = Some(control.clone());
                Ok(())
            });
            assert!(first.wait_owned_closed(Duration::from_secs(10)), "{}: the first login is still running", step["id"]);
            after.insert("firstEndedByTheSecond".into(), json!(first.closed().flatten()));
        }
        let frozen_calls: Value = {
            let mut frozen = result["calls"].clone();
            for call in frozen.as_array_mut().into_iter().flatten() {
                for name in LAUNCHER_ONLY {
                    call["env"].as_object_mut().unwrap().remove(name);
                }
            }
            frozen
        };
        let native_calls = if frozen_calls.is_null() { Value::Null } else { asked(&tools, &show(&root), &frozen_calls) };
        if let Some(control) = seen.filter(|_| !refused) {
            let stays = result["after"]["closedByItself"].is_null();
            after.insert("closedByItself".into(), closed_json(&control, if stays { Duration::ZERO } else { Duration::from_secs(10) }));
            match step["stop"].as_str() {
                Some("control") => {
                    after.insert("stopOwned".into(), json!(control.stop_owned(owned_login::CLOSE_TIMEOUT)));
                }
                Some("registry") => {
                    let source = if kind == "codex" { Source::Codex } else { Source::Kimi };
                    let env = serde_json::from_value(native_calls[0]["env"].clone()).unwrap_or_default();
                    let env = env_at(env, &show(&root));
                    let stopped = owned_login::stop_writers(source, &env);
                    after.insert("registryStop".into(), json!(stopped && owned_login::wait_writers(source, &env)));
                }
                _ => {}
            }
            if step["stop"].is_string() {
                control.wait_owned_closed(Duration::from_secs(10));
                after.insert("exitCode".into(), json!(control.closed().flatten()));
            }
        }
        let native = json!({"result": answer, "after": after, "calls": native_calls});
        let frozen = json!({"result": result["result"], "after": result["after"], "calls": frozen_calls});
        if native != frozen {
            wrong.push(format!("{}\n  frozen {frozen}\n  native {native}", step["id"]));
        }
    }
    assert!(wrong.is_empty(), "{} launches differ:\n{}", wrong.len(), wrong.join("\n"));
}
fn env_at(env: BTreeMap<String, String>, root: &str) -> BTreeMap<String, String> {
    env.into_iter().map(|(name, value)| (name, value.replace("$R", root))).collect()
}
