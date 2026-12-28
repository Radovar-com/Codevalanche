//! Manual runs of existing Coordinator checks. No agent, evidence or delivery.
use crate::{check_runner, repo_roots::{canonical, git}, Lifecycle, Missions, MissionsError, MissionsResult, Project};
use serde_json::{json, Value};
use std::{collections::HashMap, path::{Component, Path, PathBuf}, sync::{Arc, atomic::{AtomicBool, Ordering}}, time::Duration};

type GitHeads = HashMap<PathBuf, (Option<String>, Option<String>)>;

pub(crate) struct ManualCheck {
    last: Arc<std::sync::Mutex<Value>>,
    stop: Arc<AtomicBool>,
}

impl ManualCheck {
    fn receipt(&self) -> Value {
        self.last.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

fn settle(receipt: &mut Value, ran: &check_runner::CheckRun) {
    // A late Stop during output collection cannot change the observed outcome.
    receipt["status"] = json!(if ran.stopped { "stopped" }
        else if !ran.timed_out && ran.exit_code == Some(0) && ran.error.is_none() { "done" } else { "failed" });
    receipt["stoppedBeforeStart"] = json!(ran.stopped && ran.shell.is_empty());
    receipt["timedOut"] = json!(ran.timed_out);
    receipt["endedAtMs"] = json!(ran.ended_at_ms);
    receipt["exitCode"] = json!(ran.exit_code);
}

fn refused() -> MissionsError {
    MissionsError::conflict("project_command_changed", "Review the current project command.")
}

fn run_scope(p: &Project) -> String {
    json!([p.tenant_id, p.owner_id, p.workspace_id, p.created_at_ms]).to_string()
}

fn visible(text: &str) -> bool {
    !text.trim().is_empty() && !text.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

impl Missions {
    fn command_target(&self, project: &Project, entry: &Value, heads: &mut GitHeads) -> Option<Value> {
        if project.lifecycle != Lifecycle::Active || project.settings.unreadable || !project.settings.local_access ||
            !entry["kind"].is_null() || !visible(entry["id"].as_str()?) || !visible(entry["command"].as_str()?) ||
            !matches!(entry["approvedBy"].as_str(), Some("owner" | "mode")) {
            return None;
        }
        let folder = self.ports.project_folder(project)?;
        let root = canonical(Path::new(&folder))?;
        let sub = if entry["cwd"].is_null() { "" } else { entry["cwd"].as_str()? };
        if !Path::new(sub).components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)) {
            return None;
        }
        let cwd = canonical(&root.join(sub))?;
        if !cwd.is_dir() || !cwd.starts_with(&root) || !visible(cwd.to_str()?) { return None; }
        let timeout = entry["timeoutSec"].as_u64().unwrap_or(check_runner::DEFAULT_TIMEOUT_SEC);
        if !(1..=86400).contains(&timeout) { return None; }
        // Resolve Git in the actual subfolder, which can have its own repository.
        let (branch, commit) = heads.entry(cwd.clone()).or_insert_with(|| (
            git(&cwd, &["symbolic-ref", "--short", "-q", "HEAD"]),
            git(&cwd, &["rev-parse", "--verify", "HEAD"]),
        ));
        if branch.as_deref().is_some_and(|s| !visible(s)) { return None; }
        Some(json!({
            "workspace":project.workspace_id, "root":root, "cwd":cwd,
            "branch":branch, "commit":commit, "id":entry["id"], "command":entry["command"],
            "approvedBy":entry["approvedBy"], "timeoutSec":timeout,
            "revision":crate::engine::hex(&format!("{folder}\0{}\0{}\0{entry}", project.created_at_ms, project.settings_revision), 32)
        }))
    }

    pub fn project_commands(&self, ws: &str, tenant: &str, owner: &str, status_only: bool) -> MissionsResult<Value> {
        let Some(p) = self.store.project(ws)? else { return Ok(json!({"commands":[],"last":null})) };
        if p.tenant_id != tenant || p.owner_id != owner { return Err(refused()); }
        let last = self.manual_checks.lock().map_err(|_| refused())?.get(&run_scope(&p))
            .map(|run| run.receipt()).unwrap_or_default();
        let mut commands = vec![];
        if !status_only && last["status"] != "running" {
            let mut heads = GitHeads::new();
            for entry in &p.settings.checks {
                // The same saved command twice is one command.
                if let Some(target) = self.command_target(&p, entry, &mut heads).filter(|t| !commands.contains(t)) { commands.push(target); }
            }
        }
        Ok(json!({"commands":commands,"last":last}))
    }

    pub fn manual_check(&self, ws: &str, tenant: &str, owner: &str, body: &Value) -> MissionsResult<Value> {
        let p = self.project_of(ws)?;
        if p.tenant_id != tenant || p.owner_id != owner || body["confirmed"] != true { return Err(refused()); }
        let scope = run_scope(&p);
        if body["action"] == "stop_project_command" {
            let runs = self.manual_checks.lock().map_err(|_| refused())?;
            let run = runs.get(&scope).ok_or_else(refused)?;
            let receipt = run.receipt();
            if receipt["id"] != body["runId"] || receipt["status"] != "running" { return Err(refused()); }
            run.stop.store(true, Ordering::Release);
            return Ok(receipt);
        }
        if body["action"] != "run_project_command" || self.store.restore_pending()? { return Err(refused()); }
        // Never accept shell text or a working directory from the request as input.
        let expected = &body["expected"];
        // An older version can have saved two commands under one id: the whole reviewed target tells which one.
        let mut heads = GitHeads::new();
        let target = p.settings.checks.iter().filter(|c| c["id"] == expected["id"])
            .find_map(|c| self.command_target(&p, c, &mut heads).filter(|t| t == expected)).ok_or_else(refused)?;
        let now = self.ports.now_ms();
        let spec = check_runner::CheckSpec {
            command: target["command"].as_str().ok_or_else(refused)?.to_owned(),
            cwd: target["cwd"].as_str().ok_or_else(refused)?.into(),
            timeout: Duration::from_secs(target["timeoutSec"].as_u64().ok_or_else(refused)?),
            env: self.ports.check_environment(&p),
            output_path: check_runner::output_file(&self.ports.check_output_dir(&p), ws, "manual", now),
        };
        let mut runs = self.manual_checks.lock().map_err(|_| refused())?;
        let previous = runs.get(&scope).map(ManualCheck::receipt).unwrap_or_default();
        if previous["status"] == "running" || previous["id"] != body["previousId"] { return Err(refused()); }
        let id = crate::engine::hex(&spec.output_path.to_string_lossy(), 32);
        let last = json!({"id":id,"target":target,"status":"running","startedAtMs":now});
        let stop = Arc::new(AtomicBool::new(false));
        let cancel = stop.clone();
        let state = Arc::new(std::sync::Mutex::new(last.clone()));
        let result = state.clone();
        std::thread::Builder::new().name("project-command".into()).spawn(move || {
            let ran = check_runner::run_until(&spec, || cancel.load(Ordering::Acquire));
            let mut receipt = result.lock().unwrap_or_else(|e| e.into_inner());
            settle(&mut receipt, &ran);
        }).map_err(|_| refused())?;
        runs.insert(scope, ManualCheck { last: state, stop });
        Ok(last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine_tests::{setup, WS};
    use std::{fs, time::Instant};

    fn save(m: &Missions, command: &str) {
        let command = command.to_owned();
        m.store.update_project(WS, move |p| {
            p.settings.checks = vec![
                json!({"id":"one","approvedBy":"owner","command":command,"cwd":"web"}),
                json!({"id":"setup","approvedBy":"owner","command":"echo setup","kind":"setup"}),
                json!({"id":"outside","approvedBy":"mode","command":"echo outside","cwd":".."}),
                json!({"id":"hidden","approvedBy":"mode","command":"echo hello\r\necho other"}),
                json!({"id":"unknown","command":"echo unknown"}),
            ];
            Ok(())
        }).unwrap();
    }

    fn review(m: &Missions) -> Value {
        let view = m.project_commands(WS,"t","o",false).unwrap();
        assert_eq!(view["commands"].as_array().unwrap().len(), 1);
        json!({"action":"run_project_command","confirmed":true,"expected":view["commands"][0],"previousId":view["last"]["id"]})
    }

    fn wait(m: &Missions, status: &str) {
        let start = Instant::now();
        loop {
            let view = m.project_commands(WS,"t","o",true).unwrap();
            if view["last"]["status"] != "running" {
                assert_eq!(view["last"]["status"],status, "{view}");
                return;
            }
            assert!(start.elapsed() < Duration::from_secs(12));
            std::thread::sleep(Duration::from_millis(40));
        }
    }

    #[test]
    fn refuses_stale_project_folder_branch_command_and_missing_consent() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let a = dir.path().join("one/Alpha");
        let b = dir.path().join("two/Alpha");
        for folder in [&a,&b] { fs::create_dir_all(folder.join("web")).unwrap(); }
        fake.w().folder = Some(a.display().to_string());
        save(&m, "echo hello > marker.txt");
        let body = review(&m);
        assert!(m.project_commands(WS,"t","other",false).is_err());
        for (key,value) in [("workspace","other"),("command","echo substitute"),("branch","other"),("cwd","..")] {
            let mut changed = body.clone();
            changed["expected"][key] = json!(value);
            assert!(m.manual_check(WS,"t","o",&changed).is_err());
        }
        let mut no = body.clone();
        no["confirmed"] = json!(false);
        assert!(m.manual_check(WS,"t","o",&no).is_err());
        assert!(m.manual_check(WS,"t","other",&body).is_err());
        fake.w().folder = Some(b.display().to_string());
        assert!(m.manual_check(WS,"t","o",&body).is_err());
        let next = review(&m);
        save(&m, "echo changed > marker.txt");
        assert!(m.manual_check(WS,"t","o",&next).is_err());
        assert!(!a.join("web/marker.txt").exists() && !b.join("web/marker.txt").exists());
        let accepted = review(&m);
        m.manual_check(WS,"t","o",&accepted).unwrap();
        wait(&m,"done");
        assert_eq!(m.project_commands(WS,"t","o",false).unwrap()["last"]["exitCode"], 0);
        assert!(fs::read_to_string(b.join("web/marker.txt")).unwrap().contains("changed"));
        assert!(!a.join("web/marker.txt").exists());
        assert!(m.manual_check(WS,"t","o",&accepted).is_err());
        assert!(m.store.agents(WS).unwrap().is_empty());
    }

    #[test]
    fn two_saved_commands_with_one_id_are_both_offered_and_each_runs_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        fake.w().folder = Some(dir.path().display().to_string());
        let entry = |file: &str| json!({"id":"one","approvedBy":"owner","command":format!("echo hello > {file}")});
        m.store.update_project(WS, move |p| {
            p.settings.checks = vec![entry("first.txt"), entry("second.txt"), entry("first.txt")];
            Ok(())
        }).unwrap();
        let view = m.project_commands(WS,"t","o",false).unwrap();
        let commands = view["commands"].as_array().unwrap();
        assert_eq!(commands.len(), 2);
        assert_ne!(commands[0]["revision"], commands[1]["revision"]);
        m.manual_check(WS,"t","o",&json!({"action":"run_project_command","confirmed":true,"expected":commands[1]})).unwrap();
        wait(&m,"done");
        assert!(dir.path().join("second.txt").exists() && !dir.path().join("first.txt").exists());
    }

    #[test]
    fn rechecks_actual_nested_branch_and_local_access() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let repo = dir.path().join("web/.git");
        fs::create_dir_all(repo.join("objects")).unwrap();
        fs::create_dir_all(repo.join("refs/heads")).unwrap();
        fs::write(repo.join("HEAD"), "ref: refs/heads/red\n").unwrap();
        fake.w().folder = Some(dir.path().display().to_string());
        save(&m, "echo hello");
        let red = review(&m);
        assert_eq!(red["expected"]["branch"], "red");
        fs::write(repo.join("HEAD"), "ref: refs/heads/blue\n").unwrap();
        assert!(m.manual_check(WS,"t","o",&red).is_err());
        let blue = review(&m);
        assert_eq!(blue["expected"]["branch"], "blue");
        m.store.update_project(WS, |p| { p.settings.local_access = false; Ok(()) }).unwrap();
        assert!(m.manual_check(WS,"t","o",&blue).is_err());
        assert_eq!(m.project_commands(WS,"t","o",false).unwrap()["commands"], json!([]));
    }

    #[test]
    fn stop_before_spawn_never_runs_and_is_distinct_from_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let spec = check_runner::CheckSpec {
            cwd: dir.path().to_owned(), command: "echo unexpected > marker.txt".into(),
            timeout: Duration::from_secs(5), env: None, output_path: dir.path().join("out.log"),
        };
        let mut receipt = json!({});
        // Stop arrives while preparing the shell, after the initial check.
        let ready = AtomicBool::new(false);
        let cancelled = check_runner::run_until(&spec, || ready.swap(true, Ordering::SeqCst));
        settle(&mut receipt, &cancelled);
        assert_eq!(receipt["status"], "stopped");
        assert_eq!(receipt["stoppedBeforeStart"], true);
        assert_eq!(receipt["timedOut"], false);
        assert!(receipt["exitCode"].is_null());
        assert!(!dir.path().join("marker.txt").exists() && !spec.output_path.exists());

        let slow = check_runner::CheckSpec {
            command: if cfg!(windows) { "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep 5" } else { "sleep 5" }.into(),
            timeout: Duration::ZERO, ..spec
        };
        let timed = check_runner::run(&slow);
        settle(&mut receipt, &timed);
        assert_eq!(receipt["status"], "failed");
        assert_eq!(receipt["timedOut"], true);
        assert_eq!(receipt["stoppedBeforeStart"], false);
    }

    #[test]
    fn stop_only_the_selected_run_and_report_failure() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        fs::create_dir(dir.path().join("web")).unwrap();
        fake.w().folder = Some(dir.path().display().to_string());
        save(&m, "exit 7");
        m.manual_check(WS,"t","o",&review(&m)).unwrap();
        wait(&m,"failed");
        let reopened = m.project_commands(WS,"t","o",false).unwrap();
        assert_eq!(reopened["last"]["exitCode"], 7);
        assert_eq!(reopened["last"]["status"], "failed");
        save(&m, if cfg!(windows) { "powershell.exe -NoProfile -NonInteractive -Command Start-Sleep 20" } else { "sleep 20" });
        let body = review(&m);
        let run = m.manual_check(WS,"t","o",&body).unwrap();
        assert!(m.manual_check(WS,"t","o",&body).is_err());
        let mut stop = json!({"action":"stop_project_command","runId":"other","confirmed":true});
        assert!(m.manual_check(WS,"t","o",&stop).is_err());
        stop["runId"] = run["id"].clone();
        m.manual_check(WS,"t","o",&stop).unwrap();
        wait(&m,"stopped");
        assert!(m.manual_check(WS,"t","o",&stop).is_err());
    }
}
