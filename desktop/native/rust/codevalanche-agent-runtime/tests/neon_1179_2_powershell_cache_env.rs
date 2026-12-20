use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use codevalanche_agent_runtime::ports::LaunchMaterial;

fn env_ci<'a>(env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

#[test]
fn agent_launch_sets_localappdata_and_prevents_powershell_cache_in_project_dir() {
    let temp = tempfile::tempdir().expect("tempdir");
    let project_dir = temp.path().join("project");
    let agent_home = temp.path().join("agent-home");
    std::fs::create_dir_all(&project_dir).expect("create project_dir");
    std::fs::create_dir_all(&agent_home).expect("create agent_home");

    // Simulate an isolated agent environment (like E-PROBA.md) where HOME/USERPROFILE
    // point to agent-home and LOCALAPPDATA was omitted.
    let mut env = BTreeMap::new();
    for key in ["SystemRoot", "SYSTEMROOT", "WINDIR", "PATH", "Path", "TEMP", "TMP", "ComSpec", "PATHEXT"] {
        if let Ok(value) = std::env::var(key) {
            env.insert(key.to_owned(), value);
        }
    }
    env.insert("HOME".into(), agent_home.to_string_lossy().into_owned());
    env.insert("USERPROFILE".into(), agent_home.to_string_lossy().into_owned());

    let launch = LaunchMaterial {
        executable: PathBuf::from("agent"),
        args: vec![],
        cwd: project_dir.clone(),
        environment: env,
    }
    .into_launch(temp.path().join("codevalanche-agent-process-host"));

    let local_app_data = env_ci(&launch.env, "LOCALAPPDATA")
        .expect("agent launch must set LOCALAPPDATA so PowerShell does not fall back to cwd");
    assert!(
        Path::new(local_app_data).is_absolute(),
        "LOCALAPPDATA must be absolute, got: {local_app_data}"
    );
    assert!(
        !Path::new(local_app_data).starts_with(&project_dir),
        "LOCALAPPDATA must not point inside project_dir: {local_app_data}"
    );

    let ps_cache = env_ci(&launch.env, "PSModuleAnalysisCachePath")
        .expect("agent launch must set PSModuleAnalysisCachePath outside project_dir");
    assert!(
        Path::new(ps_cache).is_absolute(),
        "PSModuleAnalysisCachePath must be absolute, got: {ps_cache}"
    );
    assert!(
        !Path::new(ps_cache).starts_with(&project_dir),
        "PSModuleAnalysisCachePath must not point inside project_dir: {ps_cache}"
    );

    #[cfg(windows)]
    {
        let output = Command::new("powershell")
            .args(["-NoProfile", "-Command", "Get-Command Write-Output | Out-Null"])
            .current_dir(&project_dir)
            .env_clear()
            .envs(&launch.env)
            .output()
            .expect("spawn powershell");
        assert!(
            output.status.success(),
            "powershell failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let created: Vec<PathBuf> = std::fs::read_dir(&project_dir)
            .expect("read project_dir")
            .filter_map(|e| e.ok().map(|entry| entry.path()))
            .collect();
        assert!(
            created.is_empty(),
            "PowerShell must not create Microsoft\\Windows\\PowerShell\\ModuleAnalysisCache or any other file in project_dir, found: {created:?}"
        );
    }
}
