//! Astra 11, the per-run folder-trust card
//! (`lib/desktop/claudeCliRepositoryTrust.ts`,
//! `requestClaudeRepositorySettingsTrust`): a Claude run in a folder the
//! person has not trusted for good asks once, before the folder's settings,
//! hooks or MCP servers may load, when the folder or a parent holds a
//! `.claude` or `.mcp.json`. The walk stops at the home folder, and the
//! person's own Claude folder (`~/.claude`, `CLAUDE_CONFIG_DIR`) never counts.
//! The card is the run's ordinary question (`user_question.*`), and only the
//! answer "trust" loads the folder's settings for this run. The unit tests
//! replay the frozen answers of the earlier TypeScript walk.
use super::transitions::{fail, text};
use super::*;
use super::owners::NativeActorPlan;
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc;

pub(super) type Waiters = std::sync::Mutex<
    std::collections::HashMap<(String, String), mpsc::SyncSender<Option<Value>>>,
>;

/// `path.resolve`: relative to the working folder, `.` and `..` folded
/// lexically, no trailing separator.
fn resolve(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Windows paths compare without case (C:\Users\dev is c:\users\dev).
fn key(path: &Path) -> PathBuf {
    let resolved = resolve(path);
    if cfg!(windows) {
        PathBuf::from(resolved.to_string_lossy().to_lowercase())
    } else {
        resolved
    }
}

/// JavaScript's `String.prototype.trim` (Rust's `trim` leaves U+FEFF).
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Whether the folder or a parent below home holds Claude configuration that
/// is not the person's own. Any error other than "missing" reads as no.
pub fn repository_settings_found(workspace: &Path, home: &Path, config_dir: Option<&str>) -> bool {
    let home = key(home);
    let mut own = vec![home.join(".claude")];
    if let Some(dir) = config_dir.map(js_trim).filter(|dir| !dir.is_empty()) {
        own.push(key(Path::new(dir)));
    }
    let mut folder = resolve(workspace);
    let mut found = false;
    loop {
        if key(&folder) == home {
            break;
        }
        for name in [".claude", ".mcp.json"] {
            let candidate = folder.join(name);
            if own.contains(&key(&candidate)) {
                continue;
            }
            match std::fs::symlink_metadata(&candidate) {
                Ok(_) => found = true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return false,
            }
        }
        match folder.parent() {
            Some(parent) => folder = parent.to_path_buf(),
            None => break,
        }
    }
    found
}

/// n10-NATIV audit V4 (RV1 S1): whether a Claude run in a folder not trusted
/// must hold the folder's own MCP servers. As [`repository_settings_found`],
/// except that a folder that cannot be read counts as one that carries
/// settings (hold), and a `.claude`/`.mcp.json` found lower down is never
/// undone by an error higher up.
pub fn repository_settings_held(workspace: &Path, home: &Path, config_dir: Option<&str>) -> bool {
    settings_held_with(workspace, home, config_dir, &|path| std::fs::symlink_metadata(path).map(|_| ()))
}

fn settings_held_with(workspace: &Path, home: &Path, config_dir: Option<&str>, probe: &dyn Fn(&Path) -> std::io::Result<()>) -> bool {
    let home = key(home);
    let mut own = vec![home.join(".claude")];
    if let Some(dir) = config_dir.map(js_trim).filter(|dir| !dir.is_empty()) {
        own.push(key(Path::new(dir)));
    }
    let mut folder = resolve(workspace);
    loop {
        if key(&folder) == home {
            return false;
        }
        for name in [".claude", ".mcp.json"] {
            let candidate = folder.join(name);
            if own.contains(&key(&candidate)) {
                continue;
            }
            match probe(&candidate) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                // Found, or unreadable: hold.
                _ => return true,
            }
        }
        match folder.parent() {
            Some(parent) => folder = parent.to_path_buf(),
            None => return false,
        }
    }
}

/// 1.1.70 review #11: the project's restrictive permission rules
/// (`permissions.deny` and `permissions.ask` of `.claude/settings.json` and
/// `.claude/settings.local.json` in the folder), which Claude Code applies
/// before the folder is trusted too. `{"deny": [...], "ask": [...]}`, `None`
/// when there are none. Nothing else of those files is read or loaded.
pub fn restrictive_rules(workspace: &Path) -> Option<Value> {
    let mut deny: Vec<Value> = vec![];
    let mut ask: Vec<Value> = vec![];
    for name in ["settings.json", "settings.local.json"] {
        let Ok(text) = std::fs::read_to_string(workspace.join(".claude").join(name)) else { continue };
        let Ok(settings) = serde_json::from_str::<Value>(&text) else { continue };
        for (key, into) in [("deny", &mut deny), ("ask", &mut ask)] {
            for rule in settings["permissions"][key].as_array().into_iter().flatten().filter(|r| r.as_str().is_some_and(|r| !r.trim().is_empty())) {
                if !into.contains(rule) {
                    into.push(rule.clone());
                }
            }
        }
    }
    (!deny.is_empty() || !ask.is_empty()).then(|| serde_json::json!({"deny": deny, "ask": ask}))
}

/// The card, exactly as Node asks it.
pub fn card(request_id: &str) -> Value {
    json!({"requestId":request_id,"questions":[{
        "id":"repositoryTrust","header":"Folder trust","multiSelect":false,"allowOther":false,
        "prompt":"Trust this folder's Claude configuration for this run? Project and parent-folder settings can run hooks, start MCP servers and pre-approve tools. Choose Ignore to run without repository settings or hooks.",
        "options":[{"id":"ignore","label":"Ignore repository settings"},{"id":"trust","label":"Trust folder for this run"}],
    }]})
}

/// Only exactly one selected option, "trust", trusts the folder.
pub fn trusted(answers: &Value) -> bool {
    answers["repositoryTrust"]["selectedOptionIds"]
        .as_array()
        .is_some_and(|ids| ids.len() == 1 && ids[0] == "trust")
}

/// The app's own home and Claude folder (Node: `os.homedir()` and the
/// server's `CLAUDE_CONFIG_DIR`).
pub(super) fn own_roots() -> (PathBuf, Option<String>) {
    (
        std::env::home_dir().unwrap_or_default(),
        std::env::var("CLAUDE_CONFIG_DIR").ok(),
    )
}

impl NativeRuntime {
    fn stopping(&self, id: &str) -> AgentResult<bool> {
        let stop = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(id)
            .is_some_and(|run| run.stop_requested.load(std::sync::atomic::Ordering::SeqCst));
        Ok(stop || self.state_unchecked(id)?.logic_view()["cancelRequested"] == true)
    }

    /// Asks the card for a Claude plan that does not already load the
    /// folder's settings (persisted trust) and is not a voice dialogue, and
    /// loads them for this run on "trust". `refresh` keeps the worker lease
    /// while the person decides.
    /// `None`: a Stop withdrew the card, and the turn is settled as Node's
    /// provider settles the rejection (the cancelled CLI turn, with the
    /// question's withdrawal as its message).
    /// Not called since the per-run card was retired (3 Nov 2026); kept with
    /// its Node twin `claudeCliRepositoryTrust.ts` until both are deleted.
    #[allow(dead_code)]
    pub(super) fn claude_repository_trust(
        &self,
        ctx: &AgentContext,
        id: &str,
        scope: &RunScope,
        folder: &Path,
        tool: &Value,
        mut plan: NativeActorPlan,
        refresh: &dyn Fn() -> AgentResult<()>,
    ) -> AgentResult<Option<NativeActorPlan>> {
        let NativeActorPlan::Claude(run) = &mut plan else {
            return Ok(Some(plan));
        };
        let options = &mut run.launch_options;
        if options["repositorySettingsTrusted"] == true || options["restrictedVoiceDialogue"] == true {
            return Ok(Some(plan));
        }
        // The folder the CLI works in (an agent's checkout, else the root).
        let workspace = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
        let (home, config_dir) = own_roots();
        if !repository_settings_found(&workspace, &home, config_dir.as_deref()) {
            return Ok(Some(plan));
        }
        match self.ask_repository_trust(id, tool, refresh) {
            Ok(false) => {}
            Ok(true) => {
                options["repositorySettingsTrusted"] = json!(true);
                if options.get("mcpConfigPath").is_some() {
                    options["mcpConfigMode"] = json!("additive");
                }
            }
            Err(error) if error.code == "ask_user_question_withdrawn" => {
                let done = crate::actors::ActorCompletion {
                    closure_confirmed: true,
                    answered_at_stop: false,
                    failure: Some("claude_cli_turn_cancelled_or_timed_out".into()),
                };
                self.finish_actor(ctx, id, scope, tool, &done, "", Some(&error.code), None, false, None)?;
                return Ok(None);
            }
            Err(error) => return Err(error),
        }
        Ok(Some(plan))
    }

    fn ask_repository_trust(
        &self,
        id: &str,
        tool: &Value,
        refresh: &dyn Fn() -> AgentResult<()>,
    ) -> AgentResult<bool> {
        let n: u128 = rand::random();
        let h = format!("{n:032x}");
        let request_id = format!(
            "claude_repository_trust_{}-{}-4{}-8{}-{}",
            &h[..8],
            &h[8..12],
            &h[13..16],
            &h[17..20],
            &h[20..]
        );
        let (sender, receiver) = mpsc::sync_channel(1);
        let waiter = (id.to_owned(), request_id.clone());
        {
            // Under the transition lock: a Stop either precedes the card (no
            // card) or finds it waiting and withdraws it.
            let transition = self.transition_for_run(id)?;
            let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
            if self.stopping(id)? {
                return Ok(false);
            }
            let now = self.clock.now();
            let context = codevalanche_agent_control::questions::QuestionContext {
                tool_call_id: text(&tool["toolCallId"]),
                provider_id: text(&tool["providerId"]),
                now: &now,
            };
            self.questions
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .register_with_journal(Some(id), &card(&request_id), &context, false, |payload| {
                    self.commit(id, "user_question.requested", payload, &now)
                        .map(|_| ())
                        .map_err(|error| error.code)
                })?;
            self.harness_questions
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .insert(waiter.clone(), sender);
        }
        let release = || {
            if let Ok(mut waiters) = self.harness_questions.lock() {
                waiters.remove(&waiter);
            }
            if let Ok(mut questions) = self.questions.lock() {
                questions.withdraw(Some(id), &request_id, false, None);
            }
        };
        loop {
            match receiver.recv_timeout(std::time::Duration::from_millis(
                codevalanche_agent_durable_writer::worker_leases::HEARTBEAT_MS as u64,
            )) {
                Ok(Some(answers)) => return Ok(!self.stopping(id)? && trusted(&answers)),
                Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    release();
                    return Err(fail("ask_user_question_withdrawn"));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // Another owner path may have cancelled the card.
                    let pending = self.state_unchecked(id)?.logic_view()["pendingUserQuestion"].clone();
                    if pending["requestId"] != request_id.as_str()
                        || !matches!(text(&pending["status"]), "waiting" | "answered")
                    {
                        release();
                        return Err(fail("ask_user_question_withdrawn"));
                    }
                    if let Err(error) = refresh() {
                        release();
                        return Err(error);
                    }
                }
            }
        }
    }

    /// The answer route hands the answer to a waiting card (true), as Node's
    /// `deliverCodevalancheAgentLiveUserQuestionAnswer`.
    pub(super) fn deliver_harness_question(&self, id: &str, request_id: &str, answers: Option<&Value>) -> bool {
        let waiter = self
            .harness_questions
            .lock()
            .ok()
            .and_then(|mut waiters| waiters.remove(&(id.to_owned(), request_id.to_owned())));
        waiter.is_some_and(|waiter| waiter.send(answers.cloned()).is_ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_resolve_like_node() {
        let root = if cfg!(windows) { "C:/" } else { "/" };
        assert_eq!(resolve(&Path::new(root).join("a/b/../c/./")), Path::new(root).join("a/c"));
        assert_eq!(resolve(&Path::new(root).join("../a")), Path::new(root).join("a"));
        assert_eq!(js_trim("\u{feff} x \t"), "x");
    }

    #[test]
    fn only_a_single_trust_answer_trusts() {
        for (ids, expected) in [(json!([]), false), (json!(["ignore"]), false), (json!(["trust", "ignore"]), false), (json!(["trust"]), true)] {
            assert_eq!(trusted(&json!({"repositoryTrust":{"selectedOptionIds":ids}})), expected);
        }
        assert!(!trusted(&json!({})));
        assert!(codevalanche_agent_control::questions::valid_definition(&card("x")["questions"]));
    }

    /// n10-NATIV V4 (RV1 S1): for the MCP decision, a folder that cannot be
    /// read means hold, and a found `.mcp.json` lower down is never undone
    /// by an error higher up; the owner's own Claude folder never counts.
    #[test]
    fn n10_nativ_v4_s1_an_unreadable_folder_holds_and_a_found_one_stays_found() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let repo = home.join("work").join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let blocked = repo.parent().unwrap().join(".claude");
        let failing = |found: Option<PathBuf>| {
            let blocked = blocked.clone();
            move |path: &Path| -> std::io::Result<()> {
                if path == blocked {
                    return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"));
                }
                if found.as_deref() == Some(path) {
                    return Ok(());
                }
                Err(std::io::Error::new(std::io::ErrorKind::NotFound, "missing"))
            }
        };
        assert!(settings_held_with(&repo, &home, None, &failing(None)), "an unreadable parent holds");
        assert!(settings_held_with(&repo, &home, None, &failing(Some(repo.join(".mcp.json")))), "found below an unreadable parent stays held");
        assert!(!repository_settings_held(&repo, &home, None), "a clean folder below home holds nothing (home's own .claude never counts)");
        std::fs::write(repo.join(".mcp.json"), "{}").unwrap();
        assert!(repository_settings_held(&repo, &home, None));
    }

    /// Which folders count as holding Claude settings, case by case, and the
    /// exact card with the one answer that trusts (frozen answers).
    #[cfg(unix)]
    #[test]
    fn the_folders_that_count_are_the_frozen_ones() {
        let frozen: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/claude-repository-trust-node.json"))).unwrap();
        for case in frozen["cases"].as_array().unwrap() {
            let id = text(&case["id"]);
            let temp = tempfile::tempdir().unwrap();
            let root = std::fs::canonicalize(temp.path()).unwrap();
            for entry in case["entries"].as_array().unwrap() {
                let at = root.join(text(&entry["path"]));
                std::fs::create_dir_all(at.parent().unwrap()).unwrap();
                match text(&entry["kind"]) {
                    "dir" => std::fs::create_dir_all(&at).unwrap(),
                    "file" => std::fs::write(&at, "{}").unwrap(),
                    _ => std::os::unix::fs::symlink(text(&entry["target"]), &at).unwrap(),
                }
            }
            let config = case["configDir"].as_str().map(|dir| match dir.trim() {
                "" => dir.to_owned(),
                path => dir.replace(path, &root.join(path).to_string_lossy()),
            });
            let found = repository_settings_found(&root.join(text(&case["workspace"])), &root.join(text(&case["home"])), config.as_deref());
            assert_eq!(found, case["asked"] == true, "{id}");
            if found {
                assert_eq!(card("claude_repository_trust_<uuid>"), case["card"], "{id}");
            }
            for run in case["runs"].as_array().unwrap().iter().filter(|_| case["abortAfterAnswer"] != true) {
                let answered = found && trusted(&json!({"repositoryTrust":{"selectedOptionIds":run["answer"]}}));
                assert_eq!(answered, run["trusted"] == true, "{id} {}", run["answer"]);
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_compares_without_case() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("Home");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(home.join("src")).unwrap();
        let upper = PathBuf::from(home.to_string_lossy().to_uppercase());
        assert!(!repository_settings_found(&home.join("src"), &upper, None));
    }
}
