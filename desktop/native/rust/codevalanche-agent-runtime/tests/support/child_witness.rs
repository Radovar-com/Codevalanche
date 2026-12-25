//! V16 (23 Dec 2026): what a child really holds. The app's own environment
//! with a marker behind every name it keeps for itself, and a witness started
//! as every agent is (`LaunchMaterial::into_launch`, the process helper). The
//! witness writes variable names only, never a value.
use codevalanche_agent_process::{AgentProcess, ProcessEvent};
use codevalanche_agent_runtime::ports::LaunchMaterial;
use codevalanche_ai_connections::native_custody::secrets_store::PROVIDER_ENV_VARS;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    time::Duration,
};

const OWN: [&str; 8] = [
    "CODEVALANCHE_SESSION_SECRET",
    "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN",
    "CODEVALANCHE_DESKTOP_ADMISSION_SECRET",
    "CODEVALANCHE_PERMISSION_TOKEN",
    "CODEVALANCHE_NEW_SECRET_NOBODY_LISTED",
    "AI_USAGE_DIGEST_SECRET",
    "CREATOR_SESSION_SECRET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
];

/// The app's environment over `person`: its own secrets, and every key its
/// store can load, declared as the shell declares them.
#[allow(dead_code)]
pub fn inside_the_app(person: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = person.clone();
    let keys: Vec<&str> = PROVIDER_ENV_VARS.iter().map(|(_, name)| *name).collect();
    for name in OWN.iter().chain(&keys) {
        env.insert((*name).into(), "synthetic-app-marker".into());
    }
    env.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), serde_json::json!({"v": 1, "added": keys, "original": {}}).to_string());
    env.insert("V16_PERSONS_OWN".into(), "kept".into());
    env
}

/// The app's names among those the child started with `environment` holds.
#[allow(dead_code)]
pub fn reached(environment: &BTreeMap<String, String>, args: &[&str]) -> Vec<String> {
    let helper = std::env::var_os("FN3_AGENT_HELPER").expect("build and set FN3_AGENT_HELPER");
    let cwd = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
    let mut arguments = vec!["-c".to_owned(), "/usr/bin/env -0 | /usr/bin/tr '\\n\\0' ' \\n' | /usr/bin/sed 's/=.*//'".to_owned()];
    arguments.extend(args.iter().map(|arg| (*arg).to_owned()));
    let material = LaunchMaterial { executable: Path::new("/bin/sh").into(), args: arguments, cwd: cwd.path().into(), environment: environment.clone() };
    let mut child = AgentProcess::spawn(material.into_launch(helper.into())).unwrap();
    let mut out = Vec::new();
    loop {
        match child.recv_timeout(Duration::from_secs(20)).unwrap() {
            ProcessEvent::Stdout(bytes) => out.extend(bytes),
            ProcessEvent::Stderr(_) => {}
            ProcessEvent::Exit(code) => {
                assert_eq!(code, 0);
                break;
            }
        }
    }
    let names: BTreeSet<String> = String::from_utf8_lossy(&out).lines().map(str::to_owned).collect();
    assert!(names.contains("PATH"), "the witness ran");
    let app = |name: &str| OWN.contains(&name) || PROVIDER_ENV_VARS.iter().any(|(_, key)| *key == name) || ["CODEVALANCHE_", "CREATOR_"].iter().any(|own| name.starts_with(own));
    names.into_iter().filter(|name| app(name)).collect()
}
