//! Delivering an agent's verified work into the owner's branch (n10-S1,
//! MANDAT-FINAL v2.1, K5). Only when the project folder is a git repository
//! and the agent worked in its own checkout (a worktree on its own branch).
//!
//! F = the project folder, W = the agent's checkout, X = the tip of the base
//! branch in F (the branch W was made from, kept when W was made, K5.1).
//!
//! 1. `prepare` (K5.2), after a passed check: first, with git commands that
//!    can run no hook and no configured program (step 0), it lists what the
//!    agent changed (its commits, its final state, what it left uncommitted)
//!    and holds what the merge never takes without the owner: git hooks and
//!    the settings that start programs, secrets by name and by content, files
//!    over 5 MiB, new build output (`data/held_paths.json`, K0.3). Then it
//!    commits the leftovers in W with the hooks on, brings X in when the base
//!    branch moved on, and squashes everything into ONE candidate commit C
//!    on top of X: none of the agent's own history reaches the owner's branch.
//! 2. A passed check delivers C by itself (n10-NATIV). A candidate made again
//!    on a retry waits as `ready` for the owner's "Merge"; one remade twice
//!    because the base branch kept moving waits as `ready` until the
//!    Coordinator checks it again (D1), and a passed check delivers it by
//!    itself (or the owner's "Merge", or `auto_deliver`). `deliver` (K5.4)
//!    then checks the agent is idle, the base branch and its tip, and every
//!    file of the owner C would overwrite, and only then runs
//!    `git merge --ff-only --no-overwrite-ignore C` in F.
//! 3. "Undo merge" (K5.6, rule 5 of the Coordinator like threads) is a
//!    commit that reverses C (`git revert`), never a reset: offered while F
//!    is on the base branch with C in it, nothing is staged, none of C's
//!    files changed after it and C was not pushed. Another branch, staged
//!    changes or a later edit of C's files only make it wait.
//!
//! Never in F: `merge --abort`, `reset --hard`, `checkout -f`, `clean`,
//! `stash`, `add -A`, `commit --no-verify` (K5.5). The identity is git's own
//! (K5.7). The state lives in the project's settings (`agent_merges`): old
//! fields stay readable and older builds ignore the new ones.
//!
//! Hotfix 1.1.69.2 is the floor (H0): every rule it held is still held, and
//! a held file stops the merge before anything is committed, as it did.
//!
//! What starts programs (RV2-H0, rounds 2-3): the settings that start
//! programs, the `include` entries and `info/attributes` of the repository,
//! and the files of every hooks folder are kept ONCE per project, with the
//! first agent checkout (`merge_reference`), plus the hooks folder inside
//! each checkout. Any change holds the merge (`hooks`; `outside` when only
//! the owner's own git settings changed; `nobase` for an agent with nothing
//! kept), is compared again at delivery and before "Undo merge", and only the
//! owner's "Merge with them" makes the state as it is now the reference.
//!
//! Limit said plainly (K5.13): hooks are the project's own code. Step 0 makes
//! sure the hook files and their settings are the ones from the base, but an
//! unchanged hook can still start code the agent wrote (`npm test`), with the
//! owner's rights, outside the agent's sandbox.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::engine::{hex, Missions};
use crate::error::{MissionsError, MissionsResult};
use crate::model::EventKind;
use crate::model::{Agent, AgentState, Lifecycle, Project};
use crate::text;

// Parts of the merge by step; each keeps its items, reached here as before.
pub(crate) mod team;
pub use team::applied_team_checkout;
mod candidate_paths;
mod checkout;
pub use checkout::{changed_in_checkout, checkout_at};
#[cfg(test)]
mod checkout_tests;
mod git_process;
mod step0;
mod undo;
pub(crate) use git_process::*;
pub(crate) use step0::*;
pub use undo::*;

/// Quiet notes to the coordinator about merges: they wait for its next wake.
pub const KIND_PREFIX: &str = "merge:";
/// How often a waiting delivery is tried again (K5.10).
pub const RETRY_MS: i64 = 30_000;
/// A delivery waiting on the owner's uncommitted files this long gets one card (K5.10).
pub const STUCK_MS: i64 = 10 * 60_000;
/// A commit the app makes with the hooks on is stopped after this (K5.2 a, K14).
pub const HOOK_TIMEOUT: Duration = Duration::from_secs(600);
/// File names shown on a row; the stored `held` list is whole.
const FILES_MAX: usize = 8;

/// How many files of a hooks folder are kept and compared.
const HOOK_FILES_MAX: usize = 2000;

/// The agent's answer when the owner lets the coordinator resolve a conflict.
pub fn resolve_message(target: &str, files: &[String]) -> String {
    format!(
        "Your branch conflicts with \"{target}\" in: {}. Merge \"{target}\" into your branch here, resolve the conflicts so both changes keep working, commit, run the tests, then answer with what you changed. The coordinator checks it again and then merges it.",
        if files.is_empty() { "some files".to_owned() } else { files.join(", ") }
    )
}

/// A file over this size is never committed by the merge without the owner
/// (the same value as `sizeBytes` in `data/held_paths.json`).
pub const HELD_SIZE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitMerge {
    /// Not a git project, no own checkout, or the agent worked in F itself.
    NotApplicable,
    /// Nothing to deliver: the agent's work is already in the base branch.
    AlreadyIn { branch: String, target: String },
    /// The candidate C is made, ready to deliver.
    Ready { branch: String, target: String, candidate: Value },
    /// `reason`: `identity`, `base_moved`, `conflict` (in W), `dirty`,
    /// `untracked_collision`, `ignored_collision`, `target_advanced`.
    Waiting { branch: String, target: String, reason: &'static str, files: Vec<String> },
    /// Files the merge never takes without the owner; nothing was committed.
    /// `reason`: `hooks`, `files` (left uncommitted) or `committed` (in a
    /// commit of the branch, even one a later commit deleted). `held` is
    /// each file with why: `hooks`, `name`, `content`, `size`, `build`;
    /// `hash` names exactly this list for the owner's choice. `changed`:
    /// how many files the agent changed in all (the held ones among them),
    /// when it was read; the "Merge?" card counts these, not the held list.
    Held { branch: String, target: String, reason: &'static str, files: Vec<String>, held: Vec<(String, &'static str)>, hash: String, changed: Option<usize> },
    Conflict { branch: String, target: String, files: Vec<String>, diffs: Vec<Value> },
    /// `before`: X; `commit`: C, now F's HEAD.
    Merged { branch: String, target: String, before: String, commit: String },
    /// `reason`: `hook` (a hook refused), `hook_timeout`, `git`.
    Failed { branch: String, target: String, message: String, reason: &'static str },
    /// The candidate is no longer what was checked (W moved on): check again.
    Stale { branch: String, target: String },
}

// ------------------------------------------------------------- the rules

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rules {
    hooks: HookRules,
    secret_names: NameRules,
    secret_content: ContentRules,
    size_bytes: u64,
    build_output: BuildRules,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HookRules {
    dir_prefixes: Vec<String>,
    names: Vec<String>,
    package_json: KeyFile,
    attributes: KeyFile,
    exec_config_keys: ExecKeys,
}

#[derive(Deserialize)]
struct KeyFile {
    name: String,
    keys: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecKeys {
    exact: Vec<String>,
    prefix_suffix: Vec<(String, String)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NameRules {
    env_names: Vec<String>,
    env_example_suffixes: Vec<String>,
    names: Vec<String>,
    except_names: Vec<String>,
    path_suffixes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContentRules {
    private_key_block: (String, String),
    tokens: Vec<Token>,
    scan_bytes: u64,
}

#[derive(Deserialize)]
struct Token {
    prefix: String,
    min: usize,
    chars: String,
}

#[derive(Deserialize)]
struct BuildRules {
    dirs: Vec<String>,
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| serde_json::from_str(include_str!("data/held_paths.json")).expect("data/held_paths.json is valid"))
}

/// `*` matches any run of characters; nothing else is special.
fn glob(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti, mut star, mut mark) = (0, 0, None, 0);
    while ti < t.len() {
        if pi < p.len() && p[pi] != '*' && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|c| *c == '*')
}

fn file_name(lower: &str) -> &str {
    lower.rsplit('/').next().unwrap_or(lower)
}

/// A file the merge never commits on its own: keys, certificates, `.env`
/// files and credentials, by name, wherever they are.
pub fn secret_like(path: &str) -> bool {
    let rules = &rules().secret_names;
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    let name = file_name(&lower);
    let example = rules.env_example_suffixes.iter().any(|s| name.ends_with(s.as_str()));
    (rules.env_names.iter().any(|p| glob(p, name)) && !example)
        || (rules.names.iter().any(|p| glob(p, name)) && !rules.except_names.iter().any(|e| e == name))
        || rules.path_suffixes.iter().any(|s| lower.ends_with(s.as_str()))
}

/// Content that is a key or token whatever the file is called.
pub fn secret_content(bytes: &[u8]) -> bool {
    let rules = &rules().secret_content;
    let text = String::from_utf8_lossy(bytes);
    if text.contains(rules.private_key_block.0.as_str()) && text.contains(rules.private_key_block.1.as_str()) {
        return true;
    }
    rules.tokens.iter().any(|token| {
        let ok = |c: char| match token.chars.as_str() {
            "upperDigit" => c.is_ascii_uppercase() || c.is_ascii_digit(),
            _ => c.is_ascii_alphanumeric() || c == '_' || c == '-',
        };
        text.match_indices(token.prefix.as_str()).any(|(at, _)| {
            let before = text[..at].chars().next_back();
            before.map_or(true, |c| !c.is_ascii_alphanumeric()) && text[at + token.prefix.len()..].chars().take_while(|c| ok(*c)).count() >= token.min
        })
    })
}

/// Git hooks and their configuration: a file the agent changes here runs
/// with the owner's rights, outside the agent's sandbox.
pub fn hook_config(path: &str, hooks_path: Option<&str>) -> bool {
    let rules = &rules().hooks;
    let path = path.replace('\\', "/");
    let lower = path.to_ascii_lowercase();
    let name = file_name(&lower);
    rules.dir_prefixes.iter().any(|d| lower.starts_with(d.as_str()))
        || rules.names.iter().any(|p| glob(p, name))
        || hooks_path.map(normal_dir).filter(|h| !h.is_empty()).is_some_and(|h| lower.starts_with(&format!("{h}/")))
}

/// A folder path as git takes it, compared without regard to case: `\` as
/// `/`, no leading `./`, no trailing `/` (RV2 C2: `./tools/hooks`).
fn normal_dir(dir: &str) -> String {
    let mut dir = dir.replace('\\', "/").to_ascii_lowercase();
    while let Some(rest) = dir.strip_prefix("./") {
        dir = rest.to_owned();
    }
    dir.trim_end_matches('/').to_owned()
}

/// A new file under a build or dependency folder: output, not work.
fn build_output(path: &str) -> bool {
    path.split(['/', '\\']).rev().skip(1).any(|dir| rules().build_output.dirs.iter().any(|d| d.eq_ignore_ascii_case(dir)))
}

/// A git setting that starts a program (K5.2 step 0, integrator R13).
fn exec_key(key: &str) -> bool {
    let rules = &rules().hooks.exec_config_keys;
    rules.exact.iter().any(|k| k == key) || rules.prefix_suffix.iter().any(|(p, s)| key.starts_with(p.as_str()) && key.ends_with(s.as_str()) && key.len() > p.len() + s.len())
}

// ------------------------------------------------------------- the base

/// Whether `dir` is inside the agent's checkout `w` (its own hooks folder).
fn inside(dir: &Path, w: &Path) -> bool {
    let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    real(dir).starts_with(real(w))
}

/// What starts programs in the repository of the project folder `main` and,
/// with `w`, as the agent's checkout sees it, now: `(shared, own)` (RV2
/// round 3, H1). Shared: the settings that start programs as git reads them
/// in F and in W, the `include` entries of the repository's config, its
/// `info/attributes`, and the files of every hooks folder outside W. Own: the
/// files of the hooks folder inside W (`core.hooksPath` such as `.husky/_`).
/// Only `git config`, `git rev-parse` and file reads.
fn programs_snapshot(main: &Path, w: Option<&Path>) -> Result<(Value, Value), String> {
    let common = common_dir(main).ok_or("The repository's git folder could not be read.")?;
    let includes: Vec<String> = config_list(main, &["--local"])?.into_iter()
        .filter(|(key, _)| key.starts_with("include.") || key.starts_with("includeif."))
        .map(|(key, value)| format!("{key} = {value}")).collect();
    let attributes = match std::fs::read(common.join("info").join("attributes")) {
        Ok(bytes) => format!("{:x}", Sha256::digest(&bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.to_string()),
    };
    let (mut shared_dirs, mut own_dirs) = (serde_json::Map::new(), serde_json::Map::new());
    let main_hooks = hooks_dir(main)?;
    shared_dirs.insert(main_hooks.display().to_string(), json!(hook_files(&main_hooks)));
    let mut shared = json!({"execF": exec_snapshot(main)?, "includes": includes, "attributes": attributes});
    if let Some(w) = w {
        let dir = hooks_dir(w)?;
        let files = json!(hook_files(&dir));
        if inside(&dir, w) { own_dirs.insert(dir.display().to_string(), files); } else { shared_dirs.insert(dir.display().to_string(), files); }
        shared["execW"] = json!(exec_snapshot(w)?);
    }
    shared["hookDirs"] = Value::Object(shared_dirs);
    Ok((shared, json!({"hookDirs": own_dirs})))
}

fn seen_hash(shared: &Value, own: &Value) -> String {
    format!("{:x}", Sha256::digest(json!([shared, own["hookDirs"]]).to_string().as_bytes()))[..32].to_owned()
}

/// A hash of what starts programs in W and F now: what the owner reads on a
/// held list is what "Merge with them" accepts, nothing added since.
pub fn programs_seen(worktree: &str) -> Option<String> {
    let w = Path::new(worktree);
    let (shared, own) = programs_snapshot(&main_folder(w)?, Some(w)).ok()?;
    Some(seen_hash(&shared, &own))
}

/// What the app keeps when it makes an agent's checkout (K5.1): the branch
/// it was made from, its commit, the hooks path, the files of its own hooks
/// folder, and the project's `reference` (taken now when the project has
/// none yet, RV2 round 3 H1). `None` when `worktree` is not a git checkout
/// or cannot be read: the agent then has no base, and its merge is held (H6).
pub fn worktree_base(worktree: &str, reference: Option<&Value>) -> Option<Value> {
    let w = Path::new(worktree);
    let main = main_folder(w)?;
    let branch = current_branch(&main)?;
    let sha = rev(w, "HEAD")?;
    let hooks_path = git(w, &["config", "core.hooksPath"], Run::Plain).ok().filter(|h| !h.is_empty());
    let (shared, own) = programs_snapshot(&main, Some(w)).ok()?;
    Some(json!({"branch": branch, "sha": sha, "hooksPath": hooks_path, "hookDirs": own["hookDirs"], "worktree": w.display().to_string(),
        "reference": reference.cloned().unwrap_or(shared)}))
}

// ------------------------------------------------------------- prepare

fn failed(branch: &str, target: &str, (code, message): (i32, String)) -> GitMerge {
    let reason = if code == TIMED_OUT { "hook_timeout" } else { "hook" };
    GitMerge::Failed { branch: branch.into(), target: target.into(), message, reason }
}

fn git_failed(branch: &str, target: &str, message: String) -> GitMerge {
    GitMerge::Failed { branch: branch.into(), target: target.into(), message, reason: "git" }
}

/// Conflict files are read in W before abort; links and oversized/binary
/// content get an honest unavailable preview rather than following outside W.
pub(crate) fn conflict_diffs(worktree: &Path, files: &[String]) -> Vec<Value> {
    use std::io::Read;
    files.iter().map(|path| {
        let file = worktree.join(path);
        let read = || -> Option<String> {
            let root = worktree.canonicalize().ok()?;
            if !file.canonicalize().ok()?.starts_with(&root) { return None; }
            let meta = std::fs::symlink_metadata(&file).ok()?;
            if !meta.file_type().is_file() || meta.len() > HELD_SIZE_BYTES { return None; }
            let mut bytes = Vec::new();
            std::fs::File::open(file).ok()?.take(HELD_SIZE_BYTES + 1).read_to_end(&mut bytes).ok()?;
            if bytes.len() as u64 > HELD_SIZE_BYTES || bytes.contains(&0) { return None; }
            String::from_utf8(bytes).ok()
        };
        match read() {
            Some(text) => {
                let total = text.lines().count();
                json!({"path":path,"text":text.lines().take(200).collect::<Vec<_>>().join("\n"),"remaining":total.saturating_sub(200),"unavailable":false})
            }
            None => json!({"path":path,"text":"","remaining":0,"unavailable":true}),
        }
    }).collect()
}

/// Makes the candidate (K5.2). `base`: what was kept when W was made (K5.1);
/// `choices`: the owner's choices on held lists, `{hash: "without"|"with"}`.
pub fn prepare(worktree: &str, title: &str, base: Option<&Value>, choices: &Value) -> GitMerge {
    prepare_after(worktree, title, base, choices, None)
}

/// [`prepare`], after an "Undo merge" that made the reverse commit
/// `reverted` (rule 5, probe A4): when it comes into W with the base branch
/// (step c), it is reversed there too, so "Merge again" brings the work back
/// instead of finding it already undone.
pub fn prepare_after(worktree: &str, title: &str, base: Option<&Value>, choices: &Value, reverted: Option<&str>) -> GitMerge {
    let w = Path::new(worktree);
    if !w.is_dir() {
        return GitMerge::NotApplicable;
    }
    let Ok(top) = read(w, &["rev-parse", "--show-toplevel"]) else { return GitMerge::NotApplicable };
    let Some(main) = main_folder(w) else { return GitMerge::NotApplicable };
    if same_folder(Path::new(&top), &main) {
        return GitMerge::NotApplicable;
    }
    let Some(branch) = current_branch(w) else { return GitMerge::NotApplicable };
    let lock = repo_lock(&main);
    let _repo = lock.lock().unwrap_or_else(|p| p.into_inner());
    prepare_locked(w, &main, &branch, title, base, choices, 0, reverted)
}

#[allow(clippy::too_many_arguments)]
fn prepare_locked(w: &Path, main: &Path, branch: &str, title: &str, base: Option<&Value>, choices: &Value, depth: u8, reverted: Option<&str>) -> GitMerge {
    // Without a kept base (an agent made before this version), the branch F
    // is on now; the hooks settings are then compared as the hotfix did.
    let target = base.and_then(|b| b["branch"].as_str()).map(str::to_owned).or_else(|| current_branch(main));
    let Some(target) = target else {
        return GitMerge::Waiting { branch: branch.into(), target: String::new(), reason: "base_moved", files: vec![] };
    };
    if target == branch {
        return GitMerge::NotApplicable;
    }
    let Some(x) = rev(main, &format!("refs/heads/{target}^{{commit}}")) else {
        return git_failed(branch, &target, format!("The branch \"{target}\" is not in the project folder any more."));
    };
    let Some(head) = rev(w, "HEAD") else { return git_failed(branch, &target, "The agent's checkout has no commit.".into()) };
    let mb = match read(w, &["merge-base", &x, &head]) {
        Ok(mb) if !mb.is_empty() => mb,
        _ => return git_failed(branch, &target, format!("The agent's branch shares no history with \"{target}\".")),
    };

    // Step 0: nothing here runs a hook or a configured program. What starts
    // programs is compared first, with `git config` and file reads alone
    // (RV2 C1/C2, round 3 H1): when it changed, W's files are not read
    // through git until the owner chose. An agent with nothing kept is held
    // (H3/H4); what cannot be read is held (H6).
    let (programs_reason, config) = program_rows(Some(w), main, base);
    if programs_reason == "nobase" {
        let hash = list_hash(w, &config);
        return held(branch, &target, "nobase", config, hash, None);
    }
    // Changed hook files alone change nothing `git status` runs (its hooks
    // path is the app's empty folder): only settings and attributes do.
    let settings_changed = config.iter().any(|(p, _)| config_row_key(p).is_some() || p == ".git/info/attributes" || p.starts_with(UNREADABLE_ROW));
    let mut list = match changes(w, &mb, !settings_changed) {
        Ok(list) => list,
        Err(message) => return git_failed(branch, &target, message),
    };
    let mut with: BTreeSet<String> = BTreeSet::new();
    let mut hooks = hook_rows(w, &mb, &list, base, &config);
    for round in 0..2 {
        if hooks.is_empty() {
            break;
        }
        let hash = list_hash(w, &hooks);
        match choices[&hash].as_str() {
            // What starts programs is accepted only by changing the project's
            // reference ("Merge with them", round 3 H1), never by a choice.
            Some("with") if !hooks.iter().any(|(_, why)| *why == PROGRAMS) => with.extend(hooks.iter().map(|(p, _)| p.clone())),
            Some("without") if depth == 0 => {
                if let Err(message) = put_hooks_back(w, &x, &mb, &hooks, base, &hash) {
                    return git_failed(branch, &target, message);
                }
                return prepare_locked(w, main, branch, title, base, choices, 1, reverted);
            }
            _ => {
                let reason = if hooks.iter().all(|(_, why)| *why == PROGRAMS) { programs_reason } else { "hooks" };
                return held(branch, &target, reason, hooks, hash, Some(list.len()));
            }
        }
        if round == 1 || !settings_changed {
            break;
        }
        // The owner took the changed settings: what the agent left
        // uncommitted is read now, and a hook file among it is one more
        // choice, on its own list.
        list = match changes(w, &mb, true) {
            Ok(list) => list,
            Err(message) => return git_failed(branch, &target, message),
        };
        hooks = hook_rows(w, &mb, &list, base, &config).into_iter().filter(|(p, _)| !with.contains(p)).collect();
    }
    let mut secrets = match held_files(w, &list) {
        Ok(found) => found,
        Err(message) => return git_failed(branch, &target, message),
    };
    match held_in_history(w, &mb) {
        Ok(found) => {
            for (path, why) in found {
                if !secrets.iter().any(|(p, _)| *p == path) {
                    secrets.push((path, why));
                }
            }
        }
        Err(message) => return git_failed(branch, &target, message),
    }
    let mut without: BTreeSet<String> = BTreeSet::new();
    if !secrets.is_empty() {
        let hash = list_hash(w, &secrets);
        match choices[&hash].as_str() {
            Some("with") => with.extend(secrets.iter().map(|(p, _)| p.clone())),
            Some("without") => without.extend(secrets.iter().map(|(p, _)| p.clone())),
            _ => {
                let in_history = secrets.iter().any(|(p, _)| list.iter().any(|c| c.path == *p && !c.leftover));
                return held(branch, &target, if in_history { "committed" } else { "files" }, secrets, hash, Some(list.len()));
            }
        }
    }

    // Step b, before anything is committed: F is still on the base branch.
    if current_branch(main).as_deref() != Some(target.as_str()) {
        return GitMerge::Waiting { branch: branch.into(), target, reason: "base_moved", files: vec![] };
    }
    let leftovers: Vec<String> = list.into_iter().filter(|c| c.leftover && !without.contains(&c.path)).map(|c| c.path).collect();
    let needs_commit = !leftovers.is_empty() || head != x;
    if needs_commit && !has_identity(w) {
        return GitMerge::Waiting { branch: branch.into(), target, reason: "identity", files: vec![] };
    }
    let message = text::row_title(title);

    // Step a: what the agent left uncommitted, file by file, hooks on.
    if !leftovers.is_empty() {
        if let Err(error) = with_paths(w, &["add"], &leftovers) {
            let _ = read(w, &["reset", "-q"]);
            return git_failed(branch, &target, error.1);
        }
        if read(w, &["diff", "--cached", "--quiet"]).is_err() {
            if let Err(error) = git(w, &["commit", "-q", "-m", &format!("{message} (agent's work)")], Run::Hooks) {
                let _ = read(w, &["reset", "-q"]);
                return failed(branch, &target, error);
            }
        }
    }
    let orig = rev(w, "HEAD").unwrap_or(head);
    // Only a reverse commit W does not have yet: once in W it was reversed
    // there, and is never reversed twice.
    let reverted = reverted.filter(|r| !r.is_empty() && !is_ancestor(w, r, &orig));

    // Step c: the base branch moved on: bring it in, in W.
    if !is_ancestor(w, &x, "HEAD") {
        if let Err(error) = git(w, &["merge", "--no-edit", "-q", &x], Run::Hooks) {
            let files: Vec<String> = read(w, &["diff", "--name-only", "--diff-filter=U", "-z"]).unwrap_or_default().split('\0').filter(|s| !s.is_empty()).map(str::to_owned).collect();
            let diffs = conflict_diffs(w, &files);
            let merging = git(w, &["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"], Run::Plain).ok().is_some_and(|p| Path::new(&p).exists());
            if merging {
                let _ = read(w, &["merge", "--abort"]); // W is the app's copy
            }
            if error.0 != TIMED_OUT && (!files.is_empty() || error.1.contains("CONFLICT")) {
                return GitMerge::Conflict { branch: branch.into(), target, files, diffs };
            }
            return failed(branch, &target, error);
        }
    }
    // Step c': "Merge again" after an Undo (rule 5): the owner's reverse
    // commit came in with the base branch; reversing it in W (the app's copy,
    // hooks on as for any commit here) brings the agent's work back. Refused,
    // W is put back as it was before step c, so it is tried again whole.
    if let Some(r) = reverted.filter(|r| is_ancestor(w, r, "HEAD")) {
        let parents = read(w, &["rev-list", "--parents", "-n", "1", r]).map(|l| l.split_whitespace().count().saturating_sub(1)).unwrap_or(1);
        let mut args = vec!["revert", "--no-edit"];
        if parents > 1 {
            args.extend(["-m", "1"]);
        }
        args.push(r);
        if let Err(error) = git(w, &args, Run::Hooks) {
            if read(w, &["rev-parse", "-q", "--verify", "REVERT_HEAD"]).is_ok() {
                let _ = read(w, &["revert", "--abort"]); // W is the app's copy
            }
            let _ = read(w, &["reset", "-q", "--keep", &orig]);
            return failed(branch, &target, error);
        }
    }

    // Step d: what reaches the owner's branch, checked again.
    let delivered = match git_run(w, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", &x, "HEAD"], None, Run::Read) {
        Ok(raw) => candidate_paths::delivered(name_status(&raw)),
        Err((_, message)) => return git_failed(branch, &target, message),
    };
    let mut late = hook_changes(w, &x, &delivered, None);
    match held_files(w, &delivered) {
        Ok(found) => late.extend(found),
        Err(message) => return git_failed(branch, &target, message),
    }
    late.retain(|(path, _)| !with.contains(path) && !without.contains(path));
    if !late.is_empty() {
        let hash = list_hash(w, &late);
        return held(branch, &target, "files", late, hash, Some(delivered.len()));
    }
    let Some(excluded) = candidate_paths::exclusions(delivered, &without) else {
        return GitMerge::AlreadyIn { branch: branch.into(), target };
    };

    // Step e: one commit on top of X, without the held files.
    if let Err(error) = read(w, &["reset", "-q", "--soft", &x]) {
        return git_failed(branch, &target, error.1);
    }
    if !excluded.is_empty() {
        if let Err(error) = with_paths(w, &["reset", "-q", &x], &excluded) {
            let _ = read(w, &["reset", "-q", "--soft", &orig]);
            return git_failed(branch, &target, error.1);
        }
    }
    if let Err(error) = git(w, &["commit", "-q", "-m", &message], Run::Hooks) {
        let _ = read(w, &["reset", "-q", "--soft", &orig]);
        return failed(branch, &target, error);
    }
    let (Some(commit), Some(tree)) = (rev(w, "HEAD"), rev(w, "HEAD^{tree}")) else {
        return git_failed(branch, &target, "The candidate commit could not be read.".into());
    };
    // Step f.
    // The files the candidate changes, for the "Merge?" card (U1a.2 j).
    let files: Vec<String> = read(w, &["diff", "--no-renames", "--name-only", "-z", &x, &commit])
        .map(|out| out.split('\0').filter(|p| !p.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    let mut candidate = json!({"commit": commit, "tree": tree, "target": x, "baseBranch": target, "heldExcluded": excluded, "files": files,
        "folder": main.display().to_string(), "worktree": w.display().to_string()});
    candidate.as_object_mut().map(|c| c.remove("programs"));
    GitMerge::Ready { branch: branch.into(), target, candidate }
}

fn held(branch: &str, target: &str, reason: &'static str, list: Vec<(String, &'static str)>, hash: String, changed: Option<usize>) -> GitMerge {
    GitMerge::Held {
        branch: branch.into(),
        target: target.into(),
        reason,
        // What starts programs is never cut (RV2 round 4, P1): the owner accepts only what they were shown.
        files: list.iter().map(|(p, _)| p.clone()).take(if list.iter().any(|(_, w)| *w == PROGRAMS) { usize::MAX } else { FILES_MAX }).collect(),
        held: list,
        hash,
        changed,
    }
}

// ------------------------------------------------------------- deliver

/// RV2 X1: the pushes kept with a delivered merge as over before it began.
/// A merge stored without the list (older) has none: nothing is "before".
fn pushes_over_of(merge: &Value) -> Vec<String> {
    merge["pushesOver"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

/// Only after program_rows: status can run the project's clean filters.
/// Keep both names of a rename, in the agent and owner checkouts alike.
fn tracked_status(dir: &Path) -> Result<Vec<u8>, (i32, String)> {
    git_run(dir, &["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"], None, Run::Read)
}

/// Delivers the candidate into F (K5.4 b-d); the caller checked the agent
/// is idle (K5.4 a, runtime part). `base`: what was kept when W was made.
pub fn deliver(candidate: &Value, branch: &str, base: Option<&Value>) -> GitMerge {
    let field = |key: &str| candidate[key].as_str().unwrap_or_default().to_owned();
    let (c, x, target, folder) = (field("commit"), field("target"), field("baseBranch"), field("folder"));
    let main = Path::new(&folder);
    if c.is_empty() || x.is_empty() || !main.is_dir() {
        return GitMerge::NotApplicable;
    }
    let lock = repo_lock(main);
    let _repo = lock.lock().unwrap_or_else(|p| p.into_inner());
    let w = PathBuf::from(field("worktree"));
    // n10 D1-5 (SOL-C 11): the checkout the candidate was made in is gone:
    // nothing proves it still holds what was checked, so nothing is delivered.
    if !w.as_os_str().is_empty() && !w.is_dir() {
        return GitMerge::Stale { branch: branch.into(), target };
    }
    // n10 D1-5 (SOL-C 01): the tree recorded with the candidate (what the
    // check ran on) is the tree of the commit that would be delivered.
    let tree = field("tree");
    if !tree.is_empty() && rev(main, &format!("{c}^{{tree}}")).as_deref() != Some(tree.as_str()) {
        return GitMerge::Stale { branch: branch.into(), target };
    }
    // Step 0 again, before any git command that reads file contents or runs
    // a hook (RV2 R1): hours can pass before "Merge", and other agents work
    // in the same repository. What the owner accepted is the project's
    // reference by now ("Merge with them", round 3 H1): any row is new.
    let (reason, rows) = program_rows(w.is_dir().then_some(w.as_path()), main, base);
    if !rows.is_empty() || reason == "nobase" {
        let hash = list_hash(if w.is_dir() { &w } else { main }, &rows);
        return held(branch, &target, reason, rows, hash, candidate["files"].as_array().map(Vec::len));
    }
    // a. W still holds exactly the candidate.
    if w.is_dir() {
        let tracked = match tracked_status(&w) {
            Ok(raw) => raw,
            Err((_, message)) => return git_failed(branch, &target, message),
        };
        let changed = candidate_paths::changed_outside(&tracked, &candidate["heldExcluded"]);
        if changed || rev(&w, "HEAD").as_deref() != Some(c.as_str()) {
            return GitMerge::Stale { branch: branch.into(), target };
        }
    }
    // b. F on the base branch, at X.
    if current_branch(main).as_deref() != Some(target.as_str()) {
        return GitMerge::Waiting { branch: branch.into(), target, reason: "base_moved", files: vec![] };
    }
    let now = rev(main, "HEAD");
    // 1.1.70 Astra #7: the fast-forward already happened (the app stopped
    // between it and recording the delivery): it is this merge, with Undo.
    if now.as_deref() == Some(c.as_str()) {
        return GitMerge::Merged { branch: branch.into(), target, before: x, commit: c };
    }
    if now.as_deref() != Some(x.as_str()) {
        return GitMerge::Waiting { branch: branch.into(), target, reason: "target_advanced", files: vec![] };
    }
    // c. Never over a file of the owner.
    let diff = match git_run(main, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", &x, &c], None, Run::Read) {
        Ok(raw) => name_status(&raw),
        Err((_, message)) => return git_failed(branch, &target, message),
    };
    let (mut ignored, mut untracked) = (Vec::new(), Vec::new());
    for (_, path) in diff.iter().filter(|(s, _)| *s == 'A') {
        if std::fs::symlink_metadata(main.join(path)).is_ok() {
            if git_run(main, &["check-ignore", "-q", "--no-index", "--", path], None, Run::Read).is_ok() { ignored.push(path.clone()) } else { untracked.push(path.clone()) }
        }
    }
    let local = match tracked_status(main) {
        Ok(raw) => raw,
        Err((_, message)) => return git_failed(branch, &target, message),
    };
    let local: BTreeSet<_> = candidate_paths::tracked_paths(&local).collect();
    let dirty = candidate_paths::dirty_paths(diff, &local);
    for (reason, files) in [("ignored_collision", ignored), ("untracked_collision", untracked), ("dirty", dirty)] {
        if !files.is_empty() {
            return GitMerge::Waiting { branch: branch.into(), target, reason, files };
        }
    }
    // d. Fast-forward only. Whatever git answers, a folder on C is delivered
    // (RV2 C8: a slow `post-merge` hook of the owner runs after the move).
    let result = git(main, &["merge", "--ff-only", "--no-overwrite-ignore", "-q", &c], Run::Hooks);
    if rev(main, "HEAD").as_deref() == Some(c.as_str()) {
        return GitMerge::Merged { branch: branch.into(), target, before: x, commit: c };
    }
    match result {
        Ok(_) => git_failed(branch, &target, "The merge did not move the branch to the candidate.".into()),
        Err((code, message)) if rev(main, "HEAD").as_deref() == Some(x.as_str()) && code != TIMED_OUT => {
            let files = local.into_iter().filter(|p| message.contains(p.as_ref())).map(|p| p.into_owned()).collect();
            let _ = message;
            GitMerge::Waiting { branch: branch.into(), target, reason: "dirty", files }
        }
        Err(error) => failed(branch, &target, error),
    }
}

/// `prepare`, then `deliver` at once (the owner's "Merge" is implied): the
/// whole merge in one call.
pub fn try_merge(worktree: &str, title: &str) -> GitMerge {
    match prepare(worktree, title, None, &Value::Null) {
        GitMerge::Ready { branch, candidate, .. } => deliver(&candidate, &branch, None),
        other => other,
    }
}

/// n10 D1 (K6.11): HEAD and its tree in a checkout.
pub fn head_and_tree(dir: &str) -> Option<(String, String)> {
    let d = Path::new(dir);
    Some((rev(d, "HEAD")?, rev(d, "HEAD^{tree}")?))
}

/// n10 D1 (K6.3 step 6, as a fact under T1): the files of `candidate`
/// (X..C) under `protected` (literal paths, or folders ending in `/`).
pub fn protected_touched(candidate: &Value, protected: &[String]) -> Vec<String> {
    let files = candidate["files"].as_array().into_iter().flatten().filter_map(Value::as_str);
    files.filter(|f| protected.iter().any(|p| if p.ends_with('/') { f.starts_with(p.as_str()) } else { f == p })).map(str::to_owned).collect()
}

// ------------------------------------------------------------- the engine side

/// The owner's actions on a merge card (U1a.2).
pub const OWNER_ACTIONS: [&str; 7] = ["merge_deliver", "merge_decline", "merge_without", "merge_with", "merge_retry", "merge_cancel", "merge_again"];

/// Fields a new merge state keeps from the one before.
/// `revert`: the reverse commit of the last "Undo merge" (rule 5), so a
/// "Merge again" retried later still reverses it in W (`prepare_after`).
const KEPT: [&str; 6] = ["team", "base", "choices", "remote", "publication", "revert"];

impl Missions {
    /// K5.1: what the app keeps about an agent's checkout when it makes it.
    /// Called each time a checkout is made, so each new checkout is a new
    /// base, even at the same folder (the shell names the folder after the
    /// branch, RV2 C7/R2), with no choice of the owner carried over.
    ///
    /// What every checkout shares is kept once per project, with the first
    /// checkout (RV2 round 3, H1): a later checkout never takes in what an
    /// agent left there. Nothing kept (an error) leaves the agent with no
    /// base, and its merge is held (H6).
    pub(crate) fn remember_merge_base(&self, workspace_id: &str, agent_id: &str, worktree: &str) {
        // RV1 F1: the new checkout is the app's; a pass follows it. 1.1.73.4
        // (Maintainer's probe, 22 Nov 2026): only an agent with a passed check has
        // one to follow. Reading every file of the project folder and of the new
        // copy for an agent without one cost ~90 s per agent on a large folder.
        let passed = self.project_of(workspace_id).ok().is_some_and(|p| p.settings.agent_checks.get(agent_id).is_some_and(|c| c["outcome"] == "passed"));
        if let Some(before) = self.project_of(workspace_id).ok().filter(|_| passed).and_then(|p| Some(self.files_now(&p, &self.store.agent(agent_id).ok()??))) {
            let _ = self.follow_the_apps_change(workspace_id, agent_id, before, crate::merge::work_fingerprint(Path::new(worktree)));
        }
        let reference = self.project_of(workspace_id).ok().and_then(|p| p.settings.merge_reference);
        let base = worktree_base(worktree, reference.as_ref());
        let id = agent_id.to_owned();
        let _ = self.store.update_project(workspace_id, move |p| {
            let entry = p.settings.agent_merges.entry(id).or_insert_with(|| json!({}));
            if let Some(entry) = entry.as_object_mut() {
                entry.remove("choices");
                entry.remove("base");
            }
            let Some(mut base) = base else { return Ok(()) };
            let taken = base.as_object_mut().and_then(|b| b.remove("reference"));
            if p.settings.merge_reference.is_none() {
                p.settings.merge_reference = taken;
            }
            entry["base"] = base;
            Ok(())
        });
    }

    /// The agent's kept base with the project's reference in it, as step 0
    /// compares against; `None` without either.
    fn kept_base(project: &Project, merge: Option<&Value>) -> Option<Value> {
        let mut base = merge.and_then(|m| m.get("base")).filter(|b| b.is_object()).cloned()?;
        base["reference"] = project.settings.merge_reference.clone()?;
        Some(base)
    }

    /// After a passed check (`missions_verify_agent`): makes the candidate
    /// and merges it (T1, as on 11 Nov; n10-NATIV: no owner's "Merge" card
    /// after a passed check). What starts programs is still held on the
    /// owner's card, and a wait (dirty, collision, conflict) waits.
    pub fn merge_after_check(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Option<Value>> {
        let project = self.project_of(workspace_id)?;
        let Some(agent) = self.store.agent(agent_id)? else { return Ok(None) };
        if !self.merge_may_run(&project, &agent) {
            return Ok(None);
        }
        let previous = project.settings.agent_merges.get(agent_id).cloned();
        if previous.as_ref().is_some_and(|p| p["team"].is_array()) {
            return Ok(previous);
        }
        // The owner's choice stands (K5.14): undone, declined, or a conflict
        // the owner resolves.
        if previous.as_ref().is_some_and(|p| matches!(p["state"].as_str(), Some("undone" | "declined" | "owner"))) {
            return Ok(None);
        }
        self.prepare_and_store(&project, &agent, previous, true)
    }

    /// n10-NATIV: delivers the stored "ready" candidate once, when the check
    /// still passes (a candidate an older version left waiting for the
    /// owner's "Merge", or one remade twice). Never prepares it again here;
    /// otherwise the stored state, or `None`.
    #[cfg(test)]
    pub(crate) fn auto_deliver(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Option<Value>> {
        self.deliver_ready(workspace_id, agent_id, false)
    }

    pub(crate) fn deliver_ready(&self, workspace_id: &str, agent_id: &str, checking: bool) -> MissionsResult<Option<Value>> {
        let project = self.project_of(workspace_id)?;
        let Some(agent) = self.store.agent(agent_id)? else { return Ok(None) };
        let previous = project.settings.agent_merges.get(agent_id).cloned();
        let Some(stored) = previous.clone() else { return Ok(None) };
        if stored["state"] != "ready" || !self.merge_may_run(&project, &agent) {
            return Ok(Some(stored));
        }
        let (Some(branch), candidate) = (stored["branch"].as_str().map(str::to_owned), stored["candidate"].clone()) else { return Ok(Some(stored)) };
        if !candidate.is_object() {
            return Ok(Some(stored));
        }
        self.attempt_delivery(&project, &agent, previous, candidate, branch, checking)
    }

    /// n10 D1 (T1): after a passed check, the candidate the check ran on when
    /// it is still stored "ready" (never made again: its commit is in the
    /// evidence); otherwise made as `merge_after_check` makes it.
    pub(crate) fn candidate_after_check(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Option<Value>> {
        let project = self.project_of(workspace_id)?;
        let Some(agent) = self.store.agent(agent_id)? else { return Ok(None) };
        if let Some(stored) = project.settings.agent_merges.get(agent_id).filter(|m| m["state"] == "ready") {
            return Ok(self.merge_may_run(&project, &agent).then(|| stored.clone()));
        }
        self.merge_after_check(workspace_id, agent_id)
    }

    fn merge_may_run(&self, project: &Project, agent: &Agent) -> bool {
        let passed = self.passed_now(project, &agent.agent_id);
        // n10 D2.4: a verifier delivers nothing.
        let verifier = crate::cross::verifier_of(project, &agent.agent_id).is_some();
        passed && !verifier && project.settings.local_access && agent.worktree_path.is_some() && matches!(agent.state, AgentState::Idle | AgentState::Done)
    }

    /// n10 D1: the candidate a check runs on, made and stored (never delivered).
    pub(crate) fn prepare_candidate(&self, project: &Project, agent: &Agent, previous: Option<Value>) -> MissionsResult<Option<Value>> {
        self.prepare_and_store(project, agent, previous, false)
    }

    /// Prepares the candidate and stores the outcome; `then_deliver` after a
    /// passed check, or when the owner already said "Merge" (a choice on a
    /// held list, "Merge again").
    fn prepare_and_store(&self, project: &Project, agent: &Agent, previous: Option<Value>, then_deliver: bool) -> MissionsResult<Option<Value>> {
        let Some(worktree) = agent.worktree_path.as_deref() else { return Ok(None) };
        // Preparing a replacement and applying the previous review must
        // not overlap. The command itself runs outside this guard.
        let batch = previous.as_ref().and_then(|m| m["team"][0].as_str()).map(team::batch_lock);
        let _batch_guard = batch.as_ref().map(|lock| lock.lock().unwrap_or_else(|e| e.into_inner()));
        if batch.is_some() && self.project_of(&project.workspace_id)?.settings.agent_merges.get(&agent.agent_id)
            != project.settings.agent_merges.get(&agent.agent_id) {
            return Err(team::changed());
        }
        let base = Self::kept_base(project, previous.as_ref());
        let choices = previous.as_ref().map(|p| p["choices"].clone()).unwrap_or(Value::Null);
        let seen = programs_seen(worktree);
        let reverted = previous.as_ref().and_then(|p| p["revert"].as_str()).map(str::to_owned);
        let outcome = self.following_the_apps_change(&project.workspace_id, &agent.agent_id, || Ok(prepare_after(worktree, &agent.title, base.as_ref(), &choices, reverted.as_deref())))?;
        let team = previous.as_ref().is_some_and(|p| p["team"].is_array());
        if let (true, GitMerge::Ready { branch, candidate, .. }) = (then_deliver && !team, &outcome) {
            let ready = self.state_of(&outcome, previous.as_ref(), "prepare");
            let stored = self.store_merge(project, agent, previous.as_ref(), ready, false)?;
            // n10 D1 (K5.4): the check did not run on this candidate (the
            // owner left held files out): it is checked again first.
            if self.evidence_is_for_other(&project.workspace_id, &agent.agent_id, candidate)? {
                return self.deliver_after_check(&project.workspace_id, &agent.agent_id, None);
            }
            return self.deliver_now(project, agent, Some(stored), candidate.clone(), branch.clone());
        }
        let mut state = self.state_of(&outcome, previous.as_ref(), "prepare");
        if state.is_null() {
            return Ok(None);
        }
        // What the owner reads on a held list of what starts programs is the
        // state "Merge with them" accepts: unchanged while the list was made.
        if state["state"] == "held" && state["whole"] == true && (state["held"].as_array().is_some_and(|h| h.iter().any(|r| r["programs"] == true)) || state["reason"] == "nobase") {
            if let Some(seen) = seen.filter(|seen| programs_seen(worktree).as_ref() == Some(seen)) {
                state["seen"] = json!(seen);
            }
        }
        // T1: "ready" is only a step on the way to the delivery, not news
        // (n10-NATIV B1-curat: the owner's "Merge?" card after a check is
        // deleted). A candidate remade a second time in a row waits for the
        // Coordinator's check again and says so (`remaking`, K5.4 b).
        let remade_again = previous.as_ref().is_some_and(|p| p["state"] == "remaking");
        let line = state["state"] != "ready" || remade_again;
        if team && state["state"] == "ready" {
            state["state"] = json!("part");
        }
        let stored = self.store_merge(project, agent, previous.as_ref(), state, line)?;
        // RV1 F1: the candidate remade a second time is not the one checked:
        // its pass goes stale (as in D1's `deliver_after_check`), so the
        // Coordinator's check again is taken and, passed, delivers it.
        if remade_again && stored["state"] == "ready" {
            self.mark_stale(&project.workspace_id, &agent.agent_id, "target_moved")?;
        }
        // G3b: merging keeps the checkout for its owner to review, even when
        // nothing was left to merge.
        Ok(Some(stored))
    }

    /// n10-NATIV B1-A1-revert (RV1 F1): what the app itself does to the files
    /// an agent works on is not the agent's change: the automatic merge's
    /// commits in its checkout (`prepare`), its checkout going away once all
    /// of it is delivered (`release_unchanged_checkout`), a new checkout made
    /// for its next start (`remember_merge_base`). A pass verified on the files
    /// as they were just before (`before`) follows them to `after`. A pass on
    /// other files (the agent changed them after the check) is left as it is,
    /// so the next turn end still finds the change; nothing known after: as
    /// before, the next turn end checks it again.
    pub(crate) fn follow_the_apps_change(&self, workspace_id: &str, agent_id: &str, before: Option<String>, after: Option<String>) -> MissionsResult<()> {
        let (Some(before), Some(after)) = (before, after) else { return Ok(()) };
        if before == after {
            return Ok(());
        }
        let verified = move |c: &Value| c["outcome"] == "passed" && c["work"].as_str() == Some(before.as_str());
        if !self.project_of(workspace_id)?.settings.agent_checks.get(agent_id).is_some_and(&verified) {
            return Ok(());
        }
        let id = agent_id.to_owned();
        self.store.update_project(workspace_id, move |p| {
            if let Some(check) = p.settings.agent_checks.get_mut(&id).filter(|c| verified(c)) {
                check["work"] = json!(after);
            }
            Ok(())
        })?;
        Ok(())
    }

    /// `follow_the_apps_change` around `change`, with the agent's files read
    /// again from the store before and after it.
    pub(crate) fn following_the_apps_change<T>(&self, workspace_id: &str, agent_id: &str, change: impl FnOnce() -> MissionsResult<T>) -> MissionsResult<T> {
        let files = |me: &Self| -> Option<String> {
            let project = me.project_of(workspace_id).ok()?;
            me.files_now(&project, &me.store.agent(agent_id).ok()??)
        };
        let before = files(self);
        let done = change()?;
        self.follow_the_apps_change(workspace_id, agent_id, before, files(self))?;
        Ok(done)
    }

    /// The stored form of an outcome; `Null` when there is nothing to store.
    fn state_of(&self, outcome: &GitMerge, previous: Option<&Value>, stage: &str) -> Value {
        let now = self.ports.now_ms();
        let since = |state: &str| previous.filter(|p| p["state"] == state).and_then(|p| p["atMs"].as_i64()).unwrap_or(now);
        let mut state = match outcome {
            GitMerge::NotApplicable => return Value::Null,
            GitMerge::AlreadyIn { branch, target } => json!({"state": "none", "branch": branch, "target": target, "atMs": now}),
            GitMerge::Ready { branch, target, candidate } => json!({"state": "ready", "branch": branch, "target": target, "candidate": candidate,
                "files": candidate["files"].clone(), "atMs": now}),
            GitMerge::Waiting { branch, target, reason, files } => json!({"state": "waiting", "reason": reason, "branch": branch, "target": target,
                "files": files, "stage": if *reason == "conflict" || *reason == "identity" { "prepare" } else { stage }, "atMs": since("waiting"), "triedMs": now}),
            GitMerge::Held { branch, target, reason, files, held, hash, changed } => json!({"state": "held", "reason": reason, "branch": branch, "target": target,
                "files": files, "held": held.iter().map(|(p, w)| if *w == PROGRAMS { json!({"path": p, "why": "hooks", "programs": true, "shared": shared_row(p)}) } else { json!({"path": p, "why": w}) }).collect::<Vec<_>>(), "heldHash": hash,
                // Only a list shown whole can be accepted (RV2 round 4).
                "whole": held.iter().all(|(p, w)| *w != PROGRAMS || shown_whole(p)),
                // How many files the agent changed, for the card's count (the held list is only part of them).
                "changed": changed,
                "atMs": since("held"), "triedMs": now}),
            GitMerge::Conflict { branch, target, files, diffs } => json!({"state": "waiting", "reason": "conflict", "branch": branch, "target": target, "files": files, "diffs": diffs, "stage": "prepare", "atMs": now, "triedMs": now}),
            GitMerge::Merged { branch, target, before, commit } => json!({"state": "delivered", "branch": branch, "target": target, "before": before, "commit": commit,
                "atMs": now, "undo": {"offered": true}}),
            GitMerge::Failed { branch, target, message, reason } => json!({"state": "failed", "reason": reason, "branch": branch, "target": target, "note": text::bound(message, 300), "atMs": now}),
            GitMerge::Stale { branch, target } => json!({"state": "none", "reason": "stale", "branch": branch, "target": target, "atMs": now}),
        };
        if let Some(previous) = previous {
            for key in KEPT {
                if let Some(value) = previous.get(key) {
                    state[key] = value.clone();
                }
            }
            // The stuck card is shown once per wait (K5.10).
            if state["state"] == "waiting" && previous["state"] == "waiting" && previous["reason"] == state["reason"] {
                if let Some(card) = previous.get("stuckCard") { state["stuckCard"] = card.clone(); }
            }
            for key in ["candidate", "folder"] {
                if state.get(key).is_none() {
                    if let Some(value) = previous.get(key) { state[key] = value.clone(); }
                }
            }
        }
        if let GitMerge::Merged { .. } = outcome {
            if let Some(folder) = state["candidate"]["folder"].as_str() { state["folder"] = json!(folder); }
        }
        // A candidate made again because the target moved on after the check.
        if state["state"] == "ready" && previous.is_some_and(|p| p["remade"] == true) {
            state["remade"] = json!(true);
        }
        state
    }

    /// Stores a merge state; a line in the coordinator chat when it changed.
    fn store_merge(&self, project: &Project, agent: &Agent, previous: Option<&Value>, state: Value, line: bool) -> MissionsResult<Value> {
        let kind = state["state"].as_str().unwrap_or_default().to_owned();
        let same = previous.is_some_and(|p| p["state"] == state["state"] && p["reason"] == state["reason"] && p["files"] == state["files"] && p["heldHash"] == state["heldHash"]);
        let (id, stored) = (agent.agent_id.clone(), state.clone());
        let previous = project.settings.agent_merges.get(&agent.agent_id).cloned();
        let project = self.store.update_project(&project.workspace_id, move |p| {
            if previous.as_ref().is_some_and(|m| m["team"].is_array()) && p.settings.agent_merges.get(&id) != previous.as_ref() {
                return Err(team::changed());
            }
            team::withdraw_review(p, &stored);
            p.settings.agent_merges.insert(id, stored);
            Ok(())
        })?;
        if line && !same && kind != "none" {
            self.merge_line(&project, agent, &kind, &state)?;
        }
        self.ports.changed(&project);
        Ok(state)
    }

    /// K5.4 a (runtime part) then `deliver`. Never without a passed check
    /// (K5.4, RV2 C3), whichever button led here.
    fn deliver_now(&self, project: &Project, agent: &Agent, previous: Option<Value>, candidate: Value, branch: String) -> MissionsResult<Option<Value>> {
        self.attempt_delivery(project, agent, previous, candidate, branch, false)
    }

    fn attempt_delivery(&self, project: &Project, agent: &Agent, previous: Option<Value>, candidate: Value, branch: String, checking: bool) -> MissionsResult<Option<Value>> {
        let project = &self.project_of(&project.workspace_id)?;
        if project.settings.agent_merges.get(&agent.agent_id).is_some_and(|m| m["team"].is_array()) {
            return Err(team::changed());
        }
        if !self.passed_now(project, &agent.agent_id) {
            return Err(MissionsError::conflict("projects_merge_check_not_passed",
                "This agent's work has no passed check now, so nothing was merged. Check it again first."));
        }
        let active = agent.run_id.as_deref().and_then(|run| self.ports.observe(run))
            .is_some_and(|run| matches!(run.phase, crate::engine::Phase::Running | crate::engine::Phase::Waiting | crate::engine::Phase::QuotaPaused));
        let admitted = match self.ports.conversation_admitted(project, &agent.conversation_id) {
            Some(admitted) => admitted,
            None => return Err(MissionsError::conflict("projects_merge_runtime_unknown",
                "The app cannot confirm the agent has no turn starting now, so nothing was merged. Try again in a moment.")),
        };
        if active || admitted || !matches!(agent.state, AgentState::Idle | AgentState::Done) {
            return self.merge_stale(project, agent, previous, &branch, "new_turn");
        }
        let base = Self::kept_base(project, previous.as_ref());
        // RV2 X1: which pushes were over BEFORE the delivery, read before it
        // starts (the branch moves before `deliver` returns). Unreadable:
        // none counts as over, so undo stays refused while one is unclear.
        let pushes_over = self.store.pushes_over(&project.workspace_id).ok();
        let outcome = deliver(&candidate, &branch, base.as_ref());
        // Something that starts programs changed since the candidate was
        // made: step 0 again, which holds it on the owner's card (RV2 R1).
        if let GitMerge::Held { .. } = outcome {
            if self.merge_may_run(project, agent) && agent.worktree_path.as_deref().is_some_and(|w| Path::new(w).is_dir()) {
                return self.prepare_and_store(project, agent, previous, false);
            }
        }
        if let GitMerge::Stale { .. } = outcome {
            return self.merge_stale(project, agent, previous, &branch, "candidate_changed");
        }
        // K5.4 b: the target moved on since the candidate was made (the owner
        // committed, RV2 C6): the candidate is made again on the new tip
        // (K5.2) and merged once more by itself. A second move-on in a row
        // leaves the remade candidate waiting for the Coordinator's check again.
        if let GitMerge::Waiting { reason: "target_advanced", .. } = outcome {
            if self.merge_may_run(project, agent) && agent.worktree_path.as_deref().is_some_and(|w| Path::new(w).is_dir()) {
                // The card says the branch moved on after the check (RV2, C6).
                let once = previous.as_ref().is_none_or(|p| p["remade"] != true);
                let mut again = previous.clone().unwrap_or_else(|| json!({}));
                again["remade"] = json!(true);
                // The active verifier owns the retry limit and the reply.
                // Return its new candidate without entering a nested delivery.
                if checking {
                    return self.prepare_and_store(project, agent, Some(again), false);
                }
                // Not the stored "ready" (stored with no line on the way to
                // delivery): a candidate that waits now gets its own line.
                again["state"] = json!("remaking");
                return self.prepare_and_store(project, agent, Some(again), once);
            }
        }
        let mut state = self.state_of(&outcome, previous.as_ref(), "deliver");
        if state.is_null() {
            return Ok(None);
        }
        if state["state"] == "waiting" {
            state["candidate"] = candidate.clone();
        }
        if state["state"] == "delivered" {
            state["candidate"] = candidate.clone();
            state["folder"] = candidate["folder"].clone();
            if let Some(over) = &pushes_over {
                state["pushesOver"] = json!(over);
            }
        }
        let stored = self.store_merge(project, agent, previous.as_ref(), state, true)?;
        if stored["state"] == "delivered" {
            // All it changed is in the project's branch now. G3b: its copy
            // stays; merging is not an explicit owner cleanup action.
        }
        Ok(Some(stored))
    }

    /// The candidate is no longer what was checked: the check goes stale (the
    /// passed check is removed, as a new turn does) and nothing is delivered.
    fn merge_stale(&self, project: &Project, agent: &Agent, previous: Option<Value>, branch: &str, reason: &str) -> MissionsResult<Option<Value>> {
        // n10 D1 (K6.9): the check row says it no longer counts, and why.
        self.mark_stale(&project.workspace_id, &agent.agent_id, reason)?;
        let id = agent.agent_id.clone();
        self.store.update_project(&project.workspace_id, move |p| {
            if p.settings.agent_checks.get(&id).is_some_and(|c| c["outcome"] == "passed") {
                p.settings.agent_checks.remove(&id);
            }
            Ok(())
        })?;
        let state = self.state_of(&GitMerge::Stale { branch: branch.into(), target: previous.as_ref().and_then(|p| p["target"].as_str()).unwrap_or_default().into() }, previous.as_ref(), "deliver");
        let stored = self.store_merge(project, agent, previous.as_ref(), state, false)?;
        self.merge_line(&self.project_of(&project.workspace_id)?, agent, "stale", &stored)?;
        Ok(Some(stored))
    }

    /// From `tick`, outside the engine's lock: pending deliveries of an agent
    /// whose check is no longer passed are dropped (K5.11); waiting and held
    /// ones are tried again (K5.10); one card for a long wait on the owner's
    /// files; the undo offer of delivered ones is kept current (K13.3).
    pub(crate) fn retry_merges(&self, project: &Project) -> MissionsResult<bool> {
        let now = self.ports.now_ms();
        let mut changed = false;
        for (id, merge) in project.settings.agent_merges.clone() {
            let state = merge["state"].as_str().unwrap_or_default();
            if matches!(state, "waiting" | "held") && merge["heldAfterRestore"] == true {
                continue;
            }
            let Some(agent) = self.store.agent(&id)? else { continue };
            let passed = self.passed_now(&project, &id);
            if merge["team"].is_array() && state != "delivered" { continue; }
            if matches!(state, "ready" | "held" | "waiting") && !passed {
                let mut next = merge.clone();
                next["state"] = json!("none");
                next["reason"] = json!("check_changed");
                next["atMs"] = json!(now);
                self.store_merge(project, &agent, Some(&merge), next, false)?;
                changed = true;
                continue;
            }
            let due = now - merge["triedMs"].as_i64().unwrap_or(0) >= RETRY_MS;
            match state {
                "waiting" if merge["reason"] == "dirty" && now - merge["atMs"].as_i64().unwrap_or(now) >= STUCK_MS && merge.get("stuckCard").is_none() => {
                    let mut next = merge.clone();
                    next["stuckCard"] = json!(now);
                    let project = self.project_of(&project.workspace_id)?;
                    self.store_merge(&project, &agent, Some(&merge), next.clone(), false)?;
                    self.merge_line(&self.project_of(&project.workspace_id)?, &agent, "stuck", &next)?;
                    changed = true;
                }
                "waiting" if due && merge["reason"] != "conflict" => {
                    let project = self.project_of(&project.workspace_id)?;
                    let before = merge.clone();
                    let after = if merge["stage"] == "deliver" {
                        let branch = merge["branch"].as_str().unwrap_or_default().to_owned();
                        self.deliver_now(&project, &agent, Some(merge.clone()), merge["candidate"].clone(), branch).unwrap_or(None)
                    } else if self.merge_may_run(&project, &agent) {
                        self.prepare_and_store(&project, &agent, Some(merge.clone()), false)?
                    } else {
                        None
                    };
                    changed |= after.is_some_and(|a| a["state"] != before["state"]);
                }
                "held" if due && self.merge_may_run(project, &agent) => {
                    let after = self.prepare_and_store(&self.project_of(&project.workspace_id)?, &agent, Some(merge.clone()), false)?;
                    changed |= after.is_some_and(|a| a["state"] != "held");
                }
                // Probe A4 (1.1.69.7): a reason that may pass (another branch,
                // staged changes) is computed again, so the offer comes back.
                "delivered" if due && (merge["undo"]["offered"] == true || merge["undo"]["reason"].as_str().is_some_and(undo_waits)) => {
                    // Z2: the app fell while git made the reverse commit of "Undo merge".
                    if self.undone_while_down(&project.workspace_id, &agent, &merge)? {
                        changed = true;
                        continue;
                    }
                    // RV1 r4-2: a journal that cannot be read (a database held
                    // before its migration) withdraws the offer for this merge
                    // and the rest of the list goes on.
                    let offer = match self.store.possibly_pushed_commits(&project.workspace_id, &pushes_over_of(&merge)) {
                        Ok(pushed) => undo_or_revert_offer(merge["folder"].as_str().unwrap_or_default(), merge["target"].as_str().unwrap_or_default(), merge["commit"].as_str().unwrap_or_default(), &pushed),
                        Err(_) => Err("journal_unreadable"),
                    };
                    let mut next = merge.clone();
                    next["undo"] = undo_value(&offer);
                    next["triedMs"] = json!(now);
                    changed |= merge["undo"] != next["undo"];
                    let id = id.clone();
                    self.store.update_project(&project.workspace_id, move |p| { p.settings.agent_merges.insert(id, next); Ok(()) })?;
                }
                _ => {}
            }
        }
        Ok(changed)
    }

    /// The owner's choice on a conflict: "mine" (they resolve it themselves) or
    /// "coordinator" (the agent merges the main branch into its own and resolves).
    pub fn merge_choice(&self, workspace_id: &str, agent: &Agent, choice: &str) -> MissionsResult<Agent> {
        let project = self.project_of(workspace_id)?;
        let conflict = |m: &&Value| m["state"] == "conflict" || (m["state"] == "waiting" && m["reason"] == "conflict");
        let Some(merge) = project.settings.agent_merges.get(&agent.agent_id).filter(conflict).cloned() else {
            return Err(MissionsError::conflict("projects_merge_not_in_conflict", "This agent's branch has no merge conflict now."));
        };
        let state = if choice == "mine" { "owner" } else { "resolving" };
        let mut next = merge.clone();
        next["state"] = json!(state);
        next["atMs"] = json!(self.ports.now_ms());
        let id = agent.agent_id.clone();
        let expected = merge.clone();
        let project = self.store.update_project(workspace_id, move |p| {
            if p.settings.agent_merges.get(&id) != Some(&expected) { return Err(team::changed()); }
            p.settings.agent_merges.insert(id, next.clone());
            Ok(())
        })?;
        self.merge_line(&project, agent, state, &merge)?;
        if choice == "mine" {
            self.ports.changed(&project);
            return Ok(self.store.agent(&agent.agent_id)?.unwrap_or_else(|| agent.clone()));
        }
        let files: Vec<String> = merge["files"].as_array().into_iter().flatten().filter_map(|f| f.as_str().map(str::to_owned)).collect();
        Ok(self.message_agent(workspace_id, &agent.agent_id, &resolve_message(merge["target"].as_str().unwrap_or("main"), &files), false)?.0)
    }

    /// The owner's actions on the merge cards (U1a.2 b, c, d, j).
    pub fn merge_owner(&self, workspace_id: &str, agent: &Agent, action: &str) -> MissionsResult<Agent> {
        let project = self.project_of(workspace_id)?;
        let merge = project.settings.agent_merges.get(&agent.agent_id).cloned().unwrap_or(Value::Null);
        let state = merge["state"].as_str().unwrap_or_default().to_owned();
        if merge["team"].is_array() && !(state == "held" && matches!(action, "merge_with" | "merge_without")) {
            return Err(team::changed());
        }
        let refuse = || Err(MissionsError::conflict("projects_merge_action_unavailable", "This merge is not waiting for that choice now."));
        let branch = merge["branch"].as_str().unwrap_or_default().to_owned();
        match action {
            "merge_deliver" if state == "ready" => { self.deliver_now(&project, agent, Some(merge.clone()), merge["candidate"].clone(), branch)?; }
            // A failed merge (a refusing hook, its time limit, git) is tried again from the start.
            "merge_retry" if state == "failed" => {
                if !self.merge_may_run(&project, agent) {
                    return refuse();
                }
                self.prepare_and_store(&project, agent, Some(merge.clone()), false)?;
            }
            "merge_retry" if state == "waiting" && merge["reason"] != "conflict" => {
                if merge["stage"] == "deliver" {
                    self.deliver_now(&project, agent, Some(merge.clone()), merge["candidate"].clone(), branch)?;
                } else {
                    self.prepare_and_store(&project, agent, Some(merge.clone()), false)?;
                }
            }
            "merge_without" if state == "held" && matches!(merge["reason"].as_str(), Some("outside" | "nobase")) => return refuse(),
            // What starts programs outside the agent's checkout may be the owner's own: never put back (RV2 round 6, V1).
            "merge_without" if state == "held" && merge["held"].as_array().is_some_and(|h| h.iter().any(|r| r["programs"] == true && (r["shared"] != false || r["path"].as_str().is_none_or(shared_row)))) => return refuse(),
            "merge_without" | "merge_with" if state == "held" => {
                let mut next = merge.clone();
                let hash = merge["heldHash"].as_str().unwrap_or_default().to_owned();
                if next["choices"].as_object().is_none() {
                    next["choices"] = json!({});
                }
                next["choices"][hash] = json!(if action == "merge_with" { "with" } else { "without" });
                if !self.merge_may_run(&project, agent) {
                    return refuse();
                }
                let programs = merge["held"].as_array().is_some_and(|h| h.iter().any(|r| r["programs"] == true)) || merge["reason"] == "nobase";
                if action == "merge_with" && programs {
                    // A list that could not be shown whole is never accepted (RV2 round 4).
                    if merge["whole"] != true {
                        return refuse();
                    }
                    let Some(rest) = self.accept_programs(&project, agent, &merge)? else {
                        return Err(MissionsError::conflict("projects_merge_changed",
                            "What can start programs changed since this list was made, so nothing was accepted or merged. Read the new list first."));
                    };
                    // The rest of the same list (files in the agent's work) is the owner's "with" too.
                    if let Some(rest) = rest {
                        next["choices"][rest] = json!("with");
                    }
                    next["base"] = self.project_of(&project.workspace_id)?.settings.agent_merges.get(&agent.agent_id).map(|m| m["base"].clone()).unwrap_or(Value::Null);
                }
                self.prepare_and_store(&self.project_of(&project.workspace_id)?, agent, Some(next), true)?;
            }
            "merge_decline" if matches!(state.as_str(), "ready" | "held" | "waiting" | "failed") => self.merge_settle(&project, agent, &merge, "declined")?,
            "merge_cancel" if state == "waiting" => self.merge_settle(&project, agent, &merge, "declined")?,
            "merge_again" if matches!(state.as_str(), "undone" | "declined") => {
                let mut next = merge.clone();
                next["state"] = json!("none");
                let worktree = agent.worktree_path.as_deref().is_some_and(|w| Path::new(w).is_dir());
                if worktree && self.merge_may_run(&project, agent) {
                    self.prepare_and_store(&project, agent, Some(next), true)?;
                } else if merge["candidate"]["commit"].is_string() {
                    self.deliver_now(&project, agent, Some(next), merge["candidate"].clone(), branch)?;
                } else {
                    return refuse();
                }
            }
            _ => return refuse(),
        }
        Ok(self.store.agent(&agent.agent_id)?.unwrap_or_else(|| agent.clone()))
    }

    /// "Merge with them" on a held list of what starts programs (RV2 round 3,
    /// H1/H3/H7): what is there now becomes the project's reference and this
    /// agent's own base, only while it is exactly what the list was made from
    /// (`seen`); otherwise a new list and `None`. The only way the reference
    /// changes. `Some(hash)`: the hash of the list's other rows.
    fn accept_programs(&self, project: &Project, agent: &Agent, merge: &Value) -> MissionsResult<Option<Option<String>>> {
        let Some(worktree) = agent.worktree_path.as_deref() else { return Ok(None) };
        let w = Path::new(worktree);
        let now = main_folder(w).and_then(|main| programs_snapshot(&main, Some(w)).ok().map(|now| (main, now)));
        let Some((main, (shared, own))) = now.filter(|(_, (shared, own))| merge["seen"].as_str() == Some(seen_hash(shared, own).as_str())) else {
            self.prepare_and_store(project, agent, Some(merge.clone()), false)?;
            return Ok(None);
        };
        let rest: Vec<(String, &'static str)> = merge["held"].as_array().into_iter().flatten().filter(|r| r["programs"] != true)
            .filter_map(|r| Some((r["path"].as_str()?.to_owned(), if r["why"] == "hooks" { "hooks" } else { return None })))
            .collect();
        let rest = (!rest.is_empty()).then(|| list_hash(w, &rest));
        // A base for an agent that had none: its branch and commit as now.
        let mut base = merge.get("base").filter(|b| b.is_object()).cloned().unwrap_or_else(|| json!({
            "branch": current_branch(&main), "sha": rev(w, "HEAD"), "hooksPath": git(w, &["config", "core.hooksPath"], Run::Plain).ok().filter(|h| !h.is_empty()),
            "worktree": worktree}));
        base["hookDirs"] = own["hookDirs"].clone();
        let id = agent.agent_id.clone();
        self.store.update_project(&project.workspace_id, move |p| {
            p.settings.merge_reference = Some(shared);
            p.settings.agent_merges.entry(id).or_insert_with(|| json!({}))["base"] = base;
            Ok(())
        })?;
        Ok(Some(rest))
    }

    fn merge_settle(&self, project: &Project, agent: &Agent, merge: &Value, state: &str) -> MissionsResult<()> {
        let mut next = merge.clone();
        next["state"] = json!(state);
        next["atMs"] = json!(self.ports.now_ms());
        self.store_merge(project, agent, Some(merge), next, true)?;
        Ok(())
    }

    /// The owner's "Undo merge" (K5.6): only while it is offered.
    pub fn merge_undo(&self, workspace_id: &str, agent: &Agent) -> MissionsResult<Agent> {
        let project = self.project_of(workspace_id)?;
        let Some(merge) = project.settings.agent_merges.get(&agent.agent_id).filter(|m| m["state"] == "delivered" || m["state"] == "merged").cloned() else {
            return Err(MissionsError::conflict("projects_merge_undo_unavailable", "This agent's work is not merged now."));
        };
        let field = |key: &str| merge[key].as_str().unwrap_or_default().to_owned();
        if self.undone_while_down(workspace_id, agent, &merge)? {
            return Ok(self.store.agent(&agent.agent_id)?.unwrap_or_else(|| agent.clone()));
        }
        // A merge made before this version has nothing kept to compare against (RV2 round 4, I5).
        let pushed = self.store.possibly_pushed_commits(workspace_id, &pushes_over_of(&merge));
        let undone = match (Self::kept_base(&project, Some(&merge)), pushed) {
            (_, Err(_)) => Undo::NotOffered("journal_unreadable"),
            (Some(base), Ok(pushed)) => undo_merge(&field("folder"), &field("target"), &field("before"), &field("commit"), Some(&base), &pushed),
            (None, Ok(_)) => Undo::NotOffered("older_version"),
        };
        let reverted = match undone {
            Undo::Reverted(revert) => revert,
            Undo::NotOffered(reason) => {
                let mut next = merge.clone();
                next["undo"] = json!({"offered": false, "reason": reason});
                let id = agent.agent_id.clone();
                let project = self.store.update_project(workspace_id, move |p| { p.settings.agent_merges.insert(id, next); Ok(()) })?;
                self.ports.changed(&project);
                let refused = MissionsError::conflict("projects_merge_undo_unavailable", undo_sentence(reason));
                // n10 S3 (test 22): the page reads why, without parsing the sentence.
                return Err(match reason {
                    "already_pushed" | "maybe_pushed" => refused.because(reason),
                    _ => refused,
                });
            }
            Undo::Failed(message) => return Err(MissionsError::conflict("projects_merge_undo_failed", text::bound(&message, 300))),
        };
        self.record_undone(workspace_id, agent, &merge, reverted)?;
        Ok(self.store.agent(&agent.agent_id)?.unwrap_or_else(|| agent.clone()))
    }

    /// One line in the coordinator chat, and a quiet note for its next wake.
    fn merge_line(&self, project: &Project, agent: &Agent, kind: &str, merge: &Value) -> MissionsResult<()> {
        if project.lifecycle != Lifecycle::Active {
            return Ok(());
        }
        let reason = merge["reason"].as_str().unwrap_or_default();
        let key = match kind {
            "delivered" | "merged" => "merged",
            "waiting" if reason == "conflict" => "mergeConflict",
            "conflict" => "mergeConflict",
            "waiting" => "mergeWaiting",
            "owner" => "mergeYours",
            "resolving" => "mergeResolving",
            "held" => "mergeHeld",
            "undone" => "mergeUndone",
            "ready" => "mergeReady",
            "declined" => "mergeDeclined",
            "stuck" => "mergeStuck",
            "stale" => "mergeStale",
            _ => "mergeFailed",
        };
        // What the owner can do on the card, only what is possible now (K13.3).
        let actions: Vec<&str> = match key {
            "mergeReady" => vec!["merge_deliver", "merge_decline"],
            // What starts programs changed outside the project, or nothing was kept:
            // only the owner's "Merge with them" accepts it (round 3, H3/H4/H7).
            // A list that could not be shown whole is never accepted (RV2 round 4).
            "mergeHeld" if merge["whole"] != true && (merge["reason"] == "nobase" || merge["held"].as_array().is_some_and(|h| h.iter().any(|r| r["programs"] == true))) => vec!["merge_decline"],
            "mergeHeld" if matches!(reason, "outside" | "nobase") => vec!["merge_with", "merge_decline"],
            // Outside the agent's copy it may be the owner's own: never left out (RV2 round 6, V1).
            "mergeHeld" if merge["held"].as_array().is_some_and(|h| h.iter().any(|r| r["programs"] == true && r["shared"] != false)) => vec!["merge_with", "merge_decline"],
            "mergeHeld" => vec!["merge_without", "merge_with", "merge_decline"],
            "mergeStuck" => vec!["merge_retry", "merge_cancel"],
            "mergeWaiting" => vec!["merge_retry", "merge_cancel"],
            "mergeConflict" => vec!["merge_mine", "merge_coordinator"],
            "mergeUndone" | "mergeDeclined" => vec!["merge_again"],
            "merged" => vec!["merge_undo"],
            _ => vec![],
        };
        let data = json!({"branch": merge["branch"], "target": merge["target"], "files": merge["files"], "reason": merge["reason"],
            "held": merge["held"], "remade": merge["remade"], "actions": actions, "teamRevision": merge["teamRevision"]});
        let now = self.ports.now_ms();
        let mut post_id = format!("{key}:{}:{now}", agent.agent_id);
        if let Some(revision) = merge["teamRevision"].as_str() {
            post_id.push_str(&format!(":{revision}"));
        }
        let message_id = format!("agent-coordination:missions:{}", hex(&format!("{}\0{post_id}", project.workspace_id), 32));
        let row = format!("[codevalanche:missions.{key}] {data}");
        self.ports.post(project, &message_id, &text::row_body(agent, "", &row))?;
        self.store.record_post_with_wake(&post_id, &project.workspace_id, &agent.agent_id, None, key, &message_id, None)?;
        let (branch, target) = (merge["branch"].as_str().unwrap_or_default(), merge["target"].as_str().unwrap_or_default());
        let files = merge["files"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
        let note = match key {
            "merged" => format!("\"{}\" is merged: its work is one commit on \"{target}\", locally (not pushed).", agent.title),
            "mergeReady" if merge["remade"] == true => format!("\"{}\": \"{target}\" moved on after its check, so its work was made again on top of it as one commit, ready to merge. Check it again: a passed check merges it by itself. Do not merge it yourself.", agent.title),
            "mergeReady" => format!("\"{}\" is verified and ready to merge into \"{target}\" as one commit. It waits for the owner's \"Merge\" on the card. Do not merge it yourself.", agent.title),
            "mergeConflict" => format!("\"{}\": its branch \"{branch}\" conflicts with \"{target}\" ({files}); nothing was merged. The owner chooses who resolves it.", agent.title),
            "mergeWaiting" => match reason {
                "identity" => format!("\"{}\" waits to be merged: git has no name and email set (user.name, user.email), and the app never invents one. Ask the owner to set them; it is tried again by itself after.", agent.title),
                "base_moved" => format!("\"{}\" waits to be merged: the project folder is not on \"{target}\", the branch its copy was made from. It is tried again by itself once it is back.", agent.title),
                "target_advanced" => format!("\"{}\" was not merged: \"{target}\" moved on since it was checked. Check it again; nothing was changed.", agent.title),
                "untracked_collision" | "ignored_collision" => format!("\"{}\" waits to be merged: it would overwrite files of the owner that git does not track ({files}). Nothing was changed. Tell the owner; it is tried again by itself once they are moved aside.", agent.title),
                _ => format!("\"{}\" waits to be merged: the owner has unsaved changes in files it changes ({files}). Nothing was changed; it is tried again by itself.", agent.title),
            },
            "mergeStuck" => format!("\"{}\" has waited more than 10 minutes on the owner's unsaved changes ({files}). The owner chooses: try again, or give up the merge.", agent.title),
            "mergeHeld" => match reason {
                "hooks" => format!("\"{}\" was NOT merged: git hooks or the settings that start programs changed ({files}), by an agent or by the owner; they would run with the owner's rights. Nothing was committed. Only the owner may choose; never merge it yourself, and never say the agent did it.", agent.title),
                "outside" => format!("\"{}\" was NOT merged: the owner's own git settings outside this project changed since the project's reference was kept ({files}), for example a tool they installed. Nothing was committed. If the change is theirs, \"Merge with them\" merges it; never merge it yourself.", agent.title),
                "nobase" => format!("\"{}\" was NOT merged: it started before this version of the app, so nothing was kept to compare what starts programs in git against. Nothing was committed. The owner checks it and chooses \"Merge with them\" or declines; never merge it yourself.", agent.title),
                "committed" => format!("\"{}\" was NOT merged: a commit on its branch holds files that look secret, too large, or new build output ({files}), even if a later commit removed them. Nothing was merged. The owner chooses on the card; never merge it yourself.", agent.title),
                _ => format!("\"{}\" was NOT merged: its work holds files that look secret, too large, or new build output ({files}). Nothing was committed. The owner chooses on the card; never commit them yourself.", agent.title),
            },
            "mergeUndone" => format!("The owner undid the merge of \"{}\" into \"{target}\"; its branch \"{branch}\" is kept. It is not merged again unless the owner asks.", agent.title),
            "mergeDeclined" => format!("The owner chose not to merge \"{}\". It is not merged again unless the owner asks.", agent.title),
            "mergeStale" => format!("\"{}\" was not merged: its work changed since it was checked, or it has a turn starting. Its check no longer counts; check it again when it has answered.", agent.title),
            "mergeYours" => format!("The owner resolves the conflict of \"{}\" themselves; do not merge it.", agent.title),
            "mergeResolving" => format!("The owner let you handle the conflict of \"{}\": it now merges \"{target}\" into its branch and resolves it. When it answers, verify it again.", agent.title),
            _ => format!("\"{}\" could not be merged: {}", agent.title, merge["note"].as_str().unwrap_or_default()),
        };
        self.store.push_event(&project.workspace_id, &format!("{KIND_PREFIX}{}", agent.agent_id), &note, event_of_merge(key, reason))?;
        Ok(())
    }
}

/// n10 E1 (K8.1): a delivery row's event type, fixed by what happened to
/// the delivery: a check that no longer counts and a delivery held, failed
/// or waiting long (`mergeStuck`) are decisions; a merge done or waiting
/// for the owner's click is information; the owner's own choices are quiet.
pub(crate) fn event_of_merge(key: &str, reason: &str) -> EventKind {
    match key {
        "merged" => EventKind::Delivered,
        "mergeReady" => EventKind::DeliveryWaiting,
        "mergeWaiting" if reason == "target_advanced" => EventKind::EvidenceStale,
        "mergeWaiting" => EventKind::DeliveryWaiting,
        "mergeStale" => EventKind::EvidenceStale,
        "mergeConflict" => EventKind::FileConflict,
        "mergeYours" | "mergeResolving" | "mergeUndone" | "mergeDeclined" => EventKind::OwnerAction,
        _ => EventKind::DeliveryProblem,
    }
}

fn undo_value(offer: &Result<(), &'static str>) -> Value {
    match offer { Ok(()) => json!({"offered": true}), Err(reason) => json!({"offered": false, "reason": reason}) }
}

fn undo_sentence(reason: &str) -> &'static str {
    match reason {
        "branch_changed" => "The project folder is on another branch now. Switch it back to the branch the merge went to, then undo; nothing was changed.",
        "staged_changes" => "Some changes are staged in the project folder: undoing now would unstage them, so nothing was changed.",
        "already_pushed" => "The merge was already pushed: what to do with published work stays yours, in git, so nothing was changed.",
        "maybe_pushed" => "An approved push the app cannot tell commit by commit may have sent this merge: what to do with published work stays yours, in git, so nothing was changed.",
        "journal_unreadable" => "The app cannot read whether this merge was pushed, and what to do with published work stays yours; nothing was changed.",
        "older_version" => "This merge was made before this version of the app, so what can start programs in git cannot be compared before undoing it; nothing was changed. The owner can undo it with git themselves.",
        "changed_after" => "Files of this merge changed after it, in a later commit or unsaved: undoing it now could drop that work, so nothing was changed.",
        "programs_changed" => "What can start programs in git changed since the project's reference was kept, and undoing writes files through it, so nothing was changed. The owner can undo it with git themselves.",
        _ => "This merge is no longer on the project branch, so there is nothing to undo there; nothing was changed.",
    }
}
