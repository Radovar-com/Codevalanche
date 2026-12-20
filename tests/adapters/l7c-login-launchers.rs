// Replays tests/fixtures/fn7-l7c/login-launchers-node.json, which
// scripts/fn7/login-launchers-oracle.mts wrote by running Node's real Codex, Claude and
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
    fs::remove_file(&file).unwrap();
    log.split("--call ")
        .filter(|block| !block.is_empty())
        .map(|block| {
            let lines: Vec<&str> = block.lines().filter(|l| !l.is_empty()).collect();
            let mut env = serde_json::Map::new();
            let mut args = Vec::new();
            let mut cwd = String::new();
            for line in &lines[1..] {
                if let Some(v) = line.strip_prefix("cwd=") {
                    cwd = v.replace(root, "$R");
                } else if let Some(v) = line.strip_prefix("arg=") {
                    args.push(Value::String(v.replace(root, "$R")));
                } else if let Some(v) = line.strip_prefix("env=") {
                    let (k, value) = v.split_once('=').unwrap();
                    if !VOLATILE_ENV.contains(&k) && k != "FN2_CODEX_EXECUTABLE" {
                        env.insert(k.to_owned(), Value::String(value.replace(root, "$R")));
                    }
                }
            }
            json!({"cli": lines[0], "cwd": cwd, "args": args, "env": env})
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
