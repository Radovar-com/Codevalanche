//! G4: optional fetch and observations. No pull, local branch update, push,
//! permission card, or automatic CI polling. Publication is the native agent's.
use serde_json::{json, Value};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::model::COORDINATOR;
use crate::store::insert_event_row;
use crate::{Missions, MissionsError, MissionsResult, Project};

pub const FETCH_TIMEOUT: Duration = Duration::from_secs(60);

fn command(root: &Path, program: &str, args: &[&str]) -> Command {
    let mut cmd = Command::new(program);
    if program == "git" {
        cmd.args(["--no-optional-locks", "-c", "core.fsmonitor=false"]);
    }
    cmd.args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    noninteractive(&mut cmd);
    cmd
}

pub(crate) fn noninteractive(cmd: &mut Command) {
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GH_PROMPT_DISABLED", "1");
    cmd.env("SSH_ASKPASS_REQUIRE", "never");
    // An explicit inert helper takes precedence over core.askPass. These
    // overrides apply only to app-owned observations/fetch, never agent CLIs.
    let inert = codevalanche_platform::NULL_DEVICE;
    cmd.env("GIT_ASKPASS", inert).env("SSH_ASKPASS", inert);
    codevalanche_platform::launch::prepare_background_group(cmd);
}

fn run(root: &Path, program: &str, args: &[&str], limit: Duration) -> Result<Vec<u8>, String> {
    run_command(command(root, program, args), limit)
}

fn run_command(mut cmd: Command, limit: Duration) -> Result<Vec<u8>, String> {
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stdout = crate::merge::drain(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = crate::merge::drain(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let until = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let end = Instant::now() + Duration::from_millis(200);
                let out = stdout.wait(Some(end));
                let error = stderr.wait(Some(end));
                return if status.success() {
                    Ok(out)
                } else {
                    Err(String::from_utf8_lossy(&error).chars().take(2000).collect())
                };
            }
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(15)),
            other => {
                crate::merge::stop_tree(&mut child);
                let end = Instant::now() + Duration::from_millis(200);
                let _ = stdout.wait(Some(end));
                let _ = stderr.wait(Some(end));
                return Err(match other {
                    Err(e) => e.to_string(),
                    _ => "timeout".into(),
                });
            }
        }
    }
}

/// What is on this computer already. A partial clone would get a missing
/// commit with a program that the project may name.
pub(crate) fn reading(root: &Path, args: &[&str]) -> Command {
    let mut cmd = command(root, "git", args);
    cmd.env("GIT_NO_LAZY_FETCH", "1").env("GIT_ALLOW_PROTOCOL", "none");
    cmd
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    run_command(reading(root, args), Duration::from_secs(5))
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .map(|s| s.trim().to_owned())
}

/// The Coordinator's notes about one agent, by kind (`note_agent` reads the agent).
pub const REMOTE_KIND_PREFIX: &str = "remote:";
pub const PR_DECIDE_KIND_PREFIX: &str = "decide:pr:";

/// Counts are against the configured upstream ref, never guessed as zero.
pub fn snapshot(root: &Path) -> Value {
    let branch = git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]);
    let local = git(root, &["rev-parse", "--verify", "HEAD^{commit}"]);
    let configured_remote = branch
        .as_ref()
        .and_then(|b| git(root, &["config", "--get", &format!("branch.{b}.remote")]));
    let merge_ref = branch
        .as_ref()
        .and_then(|b| git(root, &["config", "--get", &format!("branch.{b}.merge")]));
    let upstream = configured_remote
        .as_ref()
        .zip(merge_ref.as_ref())
        .and_then(|(r, m)| {
            if r == "." {
                Some(m.clone())
            } else {
                m.strip_prefix("refs/heads/")
                    .map(|b| format!("refs/remotes/{r}/{b}"))
            }
        });
    let remote_sha = upstream
        .as_ref()
        .and_then(|u| git(root, &["rev-parse", "--verify", &format!("{u}^{{commit}}")]));
    let remote = configured_remote
        .filter(|r| r != "." && !r.is_empty())
        .or_else(|| git(root, &["remote", "get-url", "origin"]).map(|_| "origin".into()));
    let counts = local
        .as_ref()
        .zip(remote_sha.as_ref())
        .and_then(|(l, r)| {
            git(
                root,
                &["rev-list", "--left-right", "--count", &format!("{l}...{r}")],
            )
        })
        .and_then(|s| {
            let mut n = s.split_whitespace();
            Some((
                n.next()?.parse::<u64>().ok()?,
                n.next()?.parse::<u64>().ok()?,
            ))
        });
    json!({"branch":branch,"localSha":local,"upstream":upstream,"remoteSha":remote_sha,"remote":remote,
        "ahead":counts.map(|c| c.0),"behind":counts.map(|c| c.1),"fetch":"disabled"})
}

/// Only remote-tracking branches may be updated, even when remote.*.fetch
/// in the owner's config maps to local heads. No tags/pruning/submodule fetch.
pub fn prepare(root: &Path, fetch: bool) -> Value {
    prepare_with_timeout(root, fetch, FETCH_TIMEOUT)
}

pub(crate) fn prepare_with_timeout(root: &Path, fetch: bool, timeout: Duration) -> Value {
    let lock = crate::merge::repo_lock(root);
    let _guard = fetch.then(|| lock.lock().unwrap_or_else(|e| e.into_inner()));
    let before = snapshot(root);
    if !fetch {
        return before;
    }
    let Some(remote) = before["remote"].as_str() else {
        let mut status = before;
        status["fetch"] = json!("unavailable");
        return status;
    };
    let destination = format!("refs/remotes/{remote}/placeholder");
    let valid =
        !remote.starts_with('-') && git(root, &["check-ref-format", &destination]).is_some();
    // Either way it runs none of the project's hooks or programs and starts no
    // automatic gc or maintenance in the owner's repository (RV4 G4-a).
    let fetched = valid
        && if only_usual_settings(root) {
            run_command(owners_fetch(root, remote), timeout).is_ok()
        } else {
            codevalanche_projects::git::fetch_branches(root, remote, timeout).is_ok()
        };
    let mut status = snapshot(root);
    // Raw Git diagnostics may contain credential-bearing remote URLs.
    status["fetch"] = json!(if fetched { "succeeded" } else { "failed" });
    status
}

/// Whether the project's own settings are only ones that a fetch takes no
/// program, no other address and no connection from. Any other one, also one
/// nobody knows yet, or settings that cannot be read, answer no.
pub(crate) fn only_usual_settings(root: &Path) -> bool {
    const CORE: [&str; 13] = [
        "repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks",
        "autocrlf", "eol", "safecrlf", "longpaths", "hookspath", "fsmonitor",
    ];
    let limit = Duration::from_secs(5);
    let Some(raw) = run_command(reading(root, &["config", "--null", "--show-scope", "--list"]), limit).ok().and_then(|b| String::from_utf8(b).ok()) else {
        return false;
    };
    let mut fields = raw.split_terminator('\0');
    while let Some(scope) = fields.next() {
        let Some(entry) = fields.next() else { return false };
        if matches!(scope, "system" | "global" | "command") {
            continue; // the person's, and ours
        }
        let key = entry.split_once('\n').map_or(entry, |(key, _)| key);
        let (section, rest) = key.split_once('.').unwrap_or((key, ""));
        let name = rest.rsplit_once('.').map_or(rest, |(_, name)| name);
        let usual = match section {
            "core" => CORE.contains(&rest),
            "remote" => ["url", "pushurl", "fetch", "tagopt", "prune", "gh-resolved"].contains(&name),
            // Read by commands that write files or commits, not by a fetch.
            "branch" | "user" | "pull" | "commit" | "filter" | "lfs" | "submodule" => true,
            _ => false,
        };
        if !usual {
            return false;
        }
    }
    true
}

/// The fetch with the person's own Git settings: their logins, proxy and
/// addresses. Only for a project with nothing but the usual settings.
pub(crate) fn owners_fetch(root: &Path, remote: &str) -> Command {
    let no_hooks = format!("core.hooksPath={}", codevalanche_platform::NULL_DEVICE);
    let refspec = format!("+refs/heads/*:refs/remotes/{remote}/*");
    let mut cmd = command(
        root,
        "git",
        &["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", &no_hooks, "fetch", "--refmap=", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", remote, &refspec],
    );
    cmd.env("GIT_ALLOW_PROTOCOL", "file:http:https:ssh:git");
    cmd
}

/// Read only and called only by missions_pr_status. Never called by tick.
pub fn publication_branch(agent: &str) -> String {
    format!("cv/{}", crate::engine::hex(agent, 12))
}

pub fn repository_for_push(root: &Path, remote: &str) -> Option<String> {
    if remote.is_empty() || remote.starts_with('-') {
        return None;
    }
    repository_from_url(&git(root, &["remote", "get-url", "--push", "--", remote])?)
}

/// Keep a gh repository identity, never a credential-bearing URL or local path.
pub(crate) fn repository_from_url(url: &str) -> Option<String> {
    let (host, path) = if let Some((scheme, rest)) = url.split_once("://") {
        if !matches!(scheme, "https" | "http" | "ssh" | "git") {
            return None;
        }
        let (authority, path) = rest.split_once('/')?;
        (authority.rsplit('@').next()?, path)
    } else {
        let (authority, path) = url.split_once(':')?;
        if !authority.contains('@') {
            return None;
        }
        (authority.rsplit('@').next()?, path)
    };
    let path = path.split(['?', '#']).next()?.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-:".contains(&b))
    {
        return None;
    }
    let parts: Vec<_> = path.split('/').collect();
    if parts.len() != 2
        || parts.iter().any(|p| {
            p.is_empty()
                || *p == "."
                || *p == ".."
                || !p
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return None;
    }
    Some(format!("{host}/{path}"))
}

pub fn pr_status(root: &Path, repository: &str, branch: &str) -> Value {
    match run_command(
        pr_command(root, repository, branch),
        Duration::from_secs(30),
    ) {
        Ok(raw) => serde_json::from_slice::<Value>(&raw)
            .map(classify_pr)
            .unwrap_or_else(|_| json!({"available":false})),
        Err(_) => json!({"available":false}),
    }
}

pub(crate) fn pr_command(root: &Path, repository: &str, branch: &str) -> Command {
    command(
        root,
        "gh",
        &[
            "pr",
            "view",
            branch,
            "--repo",
            repository,
            "--json",
            "number,url,isDraft,state,statusCheckRollup,headRefOid",
        ],
    )
}

pub(crate) fn classify_pr(mut pr: Value) -> Value {
    if !pr.is_object() {
        return json!({"available":false});
    }
    let failed = pr["statusCheckRollup"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|c| {
            matches!(
                c["conclusion"].as_str(),
                Some(
                    "FAILURE"
                        | "TIMED_OUT"
                        | "CANCELLED"
                        | "ACTION_REQUIRED"
                        | "STARTUP_FAILURE"
                        | "STALE"
                )
            ) || matches!(c["state"].as_str(), Some("FAILURE" | "ERROR"))
        });
    pr["available"] = json!(true);
    pr["decision"] = json!(failed);
    pr
}

impl Missions {
    /// One optional fetch per batch, before taking the global engine mutex.
    /// Revalidate settings, lifecycle and the chosen repository after the wait.
    pub(crate) fn prepare_remotes_before_start(
        &self,
        workspace: &str,
        call: &str,
        count: usize,
    ) -> MissionsResult<()> {
        let project = self.project_of(workspace)?;
        if project.settings.unreadable
            || !project.settings.local_access
            || !project.settings.fetch_before_start
            || project.lifecycle != crate::Lifecycle::Active
        {
            return Ok(());
        }
        let mut ids = Vec::new();
        for index in 0..count {
            let id = crate::models::agent_id_of(workspace, call, index);
            if project.settings.isolated_agents.contains(&id) && self.store.agent(&id)?.is_none() {
                ids.push(id);
            }
        }
        if ids.is_empty() {
            return Ok(());
        }
        let crate::repo_roots::RepoChoice::Repo { root, .. } = self.ports.repo_choice(&project)
        else {
            return Ok(());
        };
        let mut status = prepare(&root, true);
        status["root"] = json!(root);
        status["atMs"] = json!(self.ports.now_ms());
        let _guard = self.serial(workspace);
        let current = self.project_of(workspace)?;
        if current.settings.unreadable
            || !current.settings.local_access
            || !current.settings.fetch_before_start
            || current.lifecycle != crate::Lifecycle::Active
        {
            return Ok(());
        }
        if !matches!(self.ports.repo_choice(&current), crate::repo_roots::RepoChoice::Repo { root: now, .. } if now == root)
        {
            return Ok(());
        }
        let unborn: Vec<_> = ids
            .into_iter()
            .filter(|id| matches!(self.store.agent(id), Ok(None)))
            .collect();
        self.store.update_project(workspace, move |p| {
            for id in unborn {
                p.settings
                    .agent_merges
                    .entry(id)
                    .or_insert_with(|| json!({}))["remote"] = status.clone();
            }
            Ok(())
        })?;
        Ok(())
    }

    /// Saved beside merge state, whose transitions retain `remote`.
    pub(crate) fn remote_before_checkout(
        &self,
        project: &Project,
        agent: &str,
        root: &Path,
    ) -> MissionsResult<()> {
        // Local observation only: the optional network call ran outside serial.
        let mut status = snapshot(root);
        let saved = project
            .settings
            .agent_merges
            .get(agent)
            .and_then(|m| m.get("remote"));
        status["fetch"] = if !project.settings.fetch_before_start {
            json!("disabled")
        } else if let Some(old) =
            saved.filter(|s| s["root"] == json!(root) && s["remote"] == status["remote"])
        {
            old["fetch"].clone()
        } else {
            json!("unavailable")
        };
        status["root"] = json!(root);
        status["atMs"] = json!(self.ports.now_ms());
        let id = agent.to_owned();
        let saved = status.clone();
        self.store.update_project(&project.workspace_id, move |p| {
            let entry = p
                .settings
                .agent_merges
                .entry(id)
                .or_insert_with(|| json!({}));
            entry["remote"] = saved;
            Ok(())
        })?;
        Ok(())
    }

    /// Announce only after the agent row exists; no approval/attention card.
    pub(crate) fn remote_notice(
        &self,
        project: &Project,
        agent: &crate::Agent,
    ) -> MissionsResult<()> {
        let Some(status) = project
            .settings
            .agent_merges
            .get(&agent.agent_id)
            .and_then(|m| m.get("remote"))
        else {
            return Ok(());
        };
        if status["ahead"].as_u64().unwrap_or(0) == 0
            && status["behind"].as_u64().unwrap_or(0) == 0
            && status["fetch"] != "failed"
        {
            return Ok(());
        }
        let key = format!(
            "remote:{}:{}:{}:{}",
            agent.agent_id, status["localSha"], status["remoteSha"], status["fetch"]
        );
        if project.settings.repo_said.contains(&key) {
            return Ok(());
        }
        let message = format!(
            "agent-coordination:missions:remote:{}",
            crate::engine::hex(&key, 32)
        );
        let row = crate::text::row_body(
            agent,
            "",
            &format!("[codevalanche:missions.agentRemote] {status}"),
        );
        self.ports.post(project, &message, &row)?;
        let (kind, note) = (format!("{REMOTE_KIND_PREFIX}{}", agent.agent_id),
            format!("Git base of agent {} (facts at checkout, not a gate): {status}. The agent starts on the local base; no pull, rebase or reset was done.", agent.title));
        self.store.update_project_with(&project.workspace_id, move |p, conn, now| {
            if p.settings.repo_said.insert(key) {
                insert_event_row(conn, &p.workspace_id, COORDINATOR, &kind, &note, None, now)?;
            }
            Ok(())
        })?;
        Ok(())
    }

    /// The request goes to the same native agent message path as any other
    /// instruction. The app does not run a push or gh create on its behalf.
    pub fn request_pr(
        &self,
        workspace: &str,
        reference: &str,
        title: &str,
        body: &str,
    ) -> MissionsResult<Value> {
        if title.trim().is_empty()
            || title.chars().count() > 200
            || body.chars().count() > 8000
            || title.contains('\0')
            || body.contains('\0')
        {
            return Err(MissionsError::invalid(
                "missions_pr_invalid",
                "Give a title of 1–200 characters and a body of at most 8000 characters.",
            ));
        }
        let agent = self.resolve(workspace, reference)?;
        let project = self.project_of(workspace)?;
        let merge = project
            .settings
            .agent_merges
            .get(&agent.agent_id)
            .cloned()
            .unwrap_or(Value::Null);
        let commit = merge["candidate"]["commit"]
            .as_str()
            .or_else(|| merge["commit"].as_str())
            .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| {
                MissionsError::invalid(
                    "missions_pr_no_candidate",
                    "Prepare and verify this agent's candidate before asking it to publish.",
                )
            })?;
        let branch = publication_branch(&agent.agent_id);
        let remote = merge["remote"]["remote"].as_str().unwrap_or("origin");
        let repository = self
            .ports
            .publication_repository(&project, &agent, remote)?;
        let request = json!({"title":title,"body":body,"candidateCommit":commit,"branch":branch,"remote":remote,"repository":repository,"draft":true});
        let id = agent.agent_id.clone();
        let publication = json!({"repository":repository,"branch":branch,"remote":remote,"candidateCommit":commit,"atMs":self.ports.now_ms()});
        self.store.update_project(workspace, move |p| {
            p.settings
                .agent_merges
                .entry(id)
                .or_insert_with(|| json!({}))["publication"] = publication;
            Ok(())
        })?;
        let words = format!("Open a draft pull request for this exact recorded candidate, using your native CLI and its current permissions. Facts: {request}\nCheck that the candidate commit exists. Push it without force to the named branch of the configured remote. Never pull, rebase or reset the owner's folder. Use gh pr create --draft with --repo set to the recorded repository when available; do not use an unrelated gh default. If repository is unknown, resolve the actual push remote first and report its identity. Without gh, report the successful push and a PR creation link derived from the actual remote URL. Return actual results, never claim publication from this request alone.");
        let (_, delivery) = self.message_agent(workspace, &agent.agent_id, &words, false)?;
        if let crate::engine::Delivery::Failed(reason) = delivery {
            return Ok(json!({"ok":false,"requested":false,"delivery":"failed","reason":reason,"error":format!("Not delivered: {reason}.")}));
        }
        let unconfirmed = delivery == crate::engine::Delivery::Unconfirmed;
        Ok(
            json!({"ok":!unconfirmed,"requested":!unconfirmed,"deliveryUnconfirmed":unconfirmed,"executor":"native_agent","request":request}),
        )
    }

    /// Tells the Coordinator about red checks when they are news: once per pushed
    /// commit, and again only after they were green. It reads the checks
    /// itself, and a note at every read would wake it to read them again.
    fn tell_red_checks(&self, workspace: &str, agent: &crate::Agent, status: &Value) -> MissionsResult<()> {
        if status["available"] != true {
            return Ok(());
        }
        let agent_id = agent.agent_id.as_str();
        let red = status["decision"] == true;
        let told = if red { json!(status["headRefOid"].as_str().unwrap_or("unknown")) } else { Value::Null };
        let project = self.project_of(workspace)?;
        let before = project.settings.agent_merges.get(agent_id).map(|m| m["publication"]["redToldFor"].clone()).unwrap_or(Value::Null);
        if before == told {
            return Ok(());
        }
        let id = agent_id.to_owned();
        let note = format!("decide: the pull request checks for agent {} failed. Read the returned checks and ask what to do; do not retry or publish automatically.", agent.title);
        self.store.update_project_with(workspace, move |p, conn, now| {
            if red {
                insert_event_row(conn, &p.workspace_id, COORDINATOR, &format!("{PR_DECIDE_KIND_PREFIX}{id}"), &note, None, now)?;
            }
            if let Some(publication) = p.settings.agent_merges.get_mut(&id).and_then(|m| m.get_mut("publication")).filter(|v| v.is_object()) {
                publication["redToldFor"] = told;
            }
            Ok(())
        })?;
        Ok(())
    }

    pub fn read_pr_status(&self, workspace: &str, reference: &str) -> MissionsResult<Value> {
        let agent = self.resolve(workspace, reference)?;
        let project = self.project_of(workspace)?;
        let publication = project
            .settings
            .agent_merges
            .get(&agent.agent_id)
            .and_then(|m| m.get("publication"));
        let Some((repository, branch)) =
            publication.and_then(|v| Some((v["repository"].as_str()?, v["branch"].as_str()?)))
        else {
            return Ok(json!({"ok":true,"status":{"available":false}}));
        };
        let mut status = self.ports.pr_status(&project, &agent, repository, branch)?;
        status["repository"] = json!(repository);
        status["branch"] = json!(branch);
        if let Some(head) = status["headRefOid"].as_str() {
            let matches = publication
                .and_then(|p| p["candidateCommit"].as_str())
                .map(|c| c == head);
            status["candidateMatches"] = json!(matches);
        }
        self.tell_red_checks(workspace, &agent, &status)?;
        Ok(json!({"ok":true,"status":status}))
    }
}
