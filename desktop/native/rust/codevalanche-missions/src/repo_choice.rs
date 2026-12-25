//! n10-G1a: what the engine does with the project's repository (K10.1,
//! K10.2, K10.4, G1a.1). Where the repository is comes from the host
//! (`Ports::repo_choice`, over `repo_roots`); here: a repository found in a
//! subfolder is said once, several are one question kept until the owner
//! answers (the answer goes to `repoRoots`), one with no commit is said once,
//! and in a folder without a usable repository agents work in it together,
//! like Claude Code sessions in one folder and project threads (Sol 24 Nov
//! 2026, item 4: the old one-writer queue held the second agent until the
//! first was stopped). Two agents writing the same file is told to the
//! Coordinator (`shared_files`, K10.7). Nothing here names a kind of project:
//! it is the same for every project with Git.

use std::path::{Path, PathBuf};

use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, Project};
use crate::repo_roots::{self, RepoChoice};
use crate::Missions;

/// The waiting reason agents were kept back with when one agent at a time
/// wrote in the project folder (K10.3, before 24 Nov 2026). No agent is held
/// for it any more; a stored one is cleared at its next start.
pub const SHARED_FOLDER_WRITER: &str = "shared_folder_writer";

/// The sentence an agent that asked for its own checkout fails with when no
/// repository is found (K10.1): never "there is no repository".
pub fn not_found_reason() -> String {
    format!(
        "Its own copy of the project could not be made: {} (the project folder is not a Git repository with a commit). \
Start it again without isolation to work in the project folder, or tell the owner they can name the repository.",
        repo_roots::NOT_FOUND_TEXT.trim_end_matches('.')
    )
}

fn shown(path: &Path) -> String {
    path.display().to_string()
}

impl Missions {
    /// The agent's checkout for an agent that asked for one, by the host's
    /// answer: `Ok(Some)` made, `Ok(None)` none for now (it works in the
    /// project folder, at once with the others), `Err` the sentence it fails with.
    /// What is said goes to the Coordinator with the agent's next update (its
    /// inbox row is the agent's, as every agent event).
    pub(crate) fn checkout_by_choice(&self, project: &Project, agent_id: &str, conversation_id: &str) -> Result<Option<String>, String> {
        // n10-G1b: from the agent's own repository when it is bound to one.
        let bound = self.for_agent(project, agent_id);
        let project = &bound;
        match self.ports.repo_choice(project) {
            RepoChoice::Repo { root, announce, .. } => {
                // G4 fetch failure is an observation, never a start gate.
                self.remote_before_checkout(project, agent_id, &root).map_err(|e| e.message)?;
                if announce {
                    let _ = self.say_once(project, agent_id, format!("found:{}", shown(&root)), format!(
                        "The project folder is not a Git repository; the app found one in its subfolder {} and makes the \
agents' own copies from it. Tell the owner this once, in one sentence.", shown(&root)));
                }
                // n10 D2.2: a verifier's checkout starts where its agent's started.
                match self.checkout_start_point(project, agent_id) {
                    Some(start) => self.ports.create_worktree_at(project, conversation_id, &start),
                    None if project.settings.agent_local_worktree_sources.contains(agent_id) => self.ports.create_worktree_from_local(project, conversation_id),
                    None => self.ports.create_worktree(project, conversation_id),
                }
                .map(Some)
                    .map_err(|error| format!("Its own copy of the project could not be made: {}", error.message))
            }
            RepoChoice::Ask(roots) => {
                let _ = self.ask_once(project, agent_id, &roots);
                Ok(None)
            }
            RepoChoice::Folder { code } if code == repo_roots::NO_COMMIT_CODE => {
                let _ = self.say_once(project, agent_id, format!("no_commit:{}", project.workspace_id), format!(
                    "{} Tell the owner this once, in one sentence; agents that asked for their own copy work together in the \
project folder until the repository has a commit.",repo_roots::NO_COMMIT_TEXT));
                Ok(None)
            }
            RepoChoice::Folder { .. } => Err(not_found_reason()),
        }
    }

    /// n10-NATIV B1-A1-revert: the git checkout whose files the agent
    /// changes: its own, else the project's repository it works in. `None`
    /// in a folder without one.
    pub(crate) fn files_checkout(&self, project: &Project, agent: &Agent) -> Option<PathBuf> {
        files_checkout_of(agent.worktree_path.as_deref(), || self.ports.repo_choice(project))
    }

    /// What the agent's files are now (`merge::work_fingerprint`).
    pub(crate) fn files_now(&self, project: &Project, agent: &Agent) -> Option<String> {
        self.files_checkout(project, agent).and_then(|c| crate::merge::work_fingerprint(&c))
    }

    /// The folder an agent works in: its checkout, at the project's place in
    /// the repository (K10.2); `None` without a checkout.
    pub fn work_folder(&self, project: &Project, agent: &Agent) -> Option<String> {
        let checkout = agent.worktree_path.as_deref()?;
        let relative = match self.ports.repo_choice(&self.for_agent(project, &agent.agent_id)) {
            RepoChoice::Repo { relative, .. } => relative,
            _ => PathBuf::new(),
        };
        Some(shown(&repo_roots::working_dir(Path::new(checkout), &relative)))
    }

    /// The owner's answer to "which repository do we work on": a repository
    /// root (one found, or any other they name), kept in `repoRoots` once,
    /// canonical. Queued agents get their checkouts from it on their next start.
    pub fn choose_repo_root(&self, workspace_id: &str, path: &str) -> MissionsResult<Project> {
        let root = repo_roots::owner_root(Path::new(path.trim())).ok_or_else(|| {
            MissionsError::new(400, "missions_repo_root_invalid", "That folder is not the root of a Git repository.")
        })?;
        let root = shown(&root);
        let project = {
            let _guard = self.serial(workspace_id);
            self.store.update_project(workspace_id, move |p| {
                p.settings.repo_roots.retain(|kept| kept != &root);
                p.settings.repo_roots.insert(0, root);
                p.settings.repo_question.clear();
                Ok(())
            })?
        };
        self.ports.changed(&project);
        Ok(project)
    }

    /// Several repositories: one question, kept until answered (K10.1).
    fn ask_once(&self, project: &Project, agent_id: &str, roots: &[PathBuf]) -> MissionsResult<()> {
        let listed: Vec<String> = roots.iter().map(|r| shown(r)).collect();
        if project.settings.repo_question != listed {
            let question = listed.clone();
            let updated = self.store.update_project(&project.workspace_id, move |p| {
                p.settings.repo_question = question;
                Ok(())
            })?;
            self.ports.changed(&updated);
        }
        self.say_once(project, agent_id, format!("ask:{}", listed.join("|")), format!(
            "The project folder holds several Git repositories: {}. The owner has a card to choose the one agents get \
their own copies from; until then agents that asked for a copy work together in the project folder. You can \
give an agent its own copy now: start it with isolation \"worktree\" and repo set to the repository its work is in. Tell the owner this once, in one sentence.", listed.join(", ")))
    }

    /// Tells the Coordinator `note` the first time `key` comes up.
    pub(crate) fn say_once(&self, project: &Project, agent_id: &str, key: String, note: String) -> MissionsResult<()> {
        let current = self.store.project(&project.workspace_id)?.unwrap_or_else(|| project.clone());
        if current.settings.repo_said.contains(&key) {
            return Ok(());
        }
        let agent = agent_id.to_owned();
        self.store.update_project_with(&project.workspace_id, move |p, conn, now| {
            if p.settings.repo_said.insert(key) {
                crate::store::insert_event_row(conn, &p.workspace_id, crate::model::COORDINATOR, &agent, &note, Some(crate::model::EventKind::AppSignal), now)?;
            }
            Ok(())
        })?;
        self.ports.changed(project);
        Ok(())
    }
}

/// Coordinator like threads (Maintainer, 16 Nov 2026, card option A): where an
/// agent the Coordinator starts without `isolation` works. Like a project
/// thread that gets its own clone, it gets its own copy of the repository its
/// work is in, when the app can tell which one that is and the copy can hold
/// the work:
/// - the project folder is a repository (or inside one): its own copy;
/// - otherwise a zone, all of it inside one repository found in the project
///   folder: its own copy of that repository, bound to it;
/// - no zone in a folder that only holds repositories, a zone outside every
///   repository (the owner's real `_sarcini-rulare`, `_build` zones), no
///   local access, or a repository with no commit: the project folder, as before;
/// - instructions that name the repository's own folder by its full path: the
///   project folder, because a copy would leave the agent writing in the
///   owner's folder anyway.
/// `Some(repo)`: its own copy (`repo` as `resolve_agent_repo` gives it);
/// `None`: the project folder. Agents the owner starts himself are never
/// here: they stay 1:1 with their CLI.
pub fn default_copy_of(project_folder: Option<&Path>, choice: &RepoChoice, repos: &[PathBuf], zone: &[String], instructions: &str) -> Option<Option<String>> {
    let names = |root: &Path| names_folder(instructions, root);
    if let RepoChoice::Repo { root, announce: false, .. } = choice {
        if !root.as_os_str().is_empty() && project_folder.is_some_and(|folder| folder.starts_with(root)) {
            return (!names(root)).then_some(None);
        }
    }
    let folder = project_folder?;
    if zone.is_empty() {
        return None;
    }
    let inside: Vec<&PathBuf> = repos
        .iter()
        .filter(|root| {
            let Ok(relative) = root.strip_prefix(folder) else { return false };
            let relative = relative.to_string_lossy().replace('\\', "/");
            !relative.is_empty() && zone.iter().all(|path| crate::zones::covers(&relative, path))
        })
        .collect();
    match inside.as_slice() {
        [root] if !names(root) => Some(Some(shown(root))),
        [] => {
            // Round 2: a repository below the scan's depth, or made after it
            // ran, found from the zone itself: every path in the same one.
            let mut found = zone.iter().map(|path| repo_roots::enclosing_root(folder, path));
            let first = found.next().flatten()?;
            (found.all(|other| other.as_ref() == Some(&first)) && !names(&first)).then(|| Some(shown(&first)))
        }
        _ => None,
    }
}

/// Whether `text` names `folder` by its full path (either slash, any letter
/// case). 1.1.70 review #12: a whole path only: `C:/x/App` is not named by
/// `C:/x/App-docs` (the name goes on) nor by `D:/y/C:/x/App`.
pub(crate) fn names_folder(text: &str, folder: &Path) -> bool {
    let norm = |s: &str| s.replace('\\', "/").to_lowercase();
    let folder = norm(&folder.to_string_lossy());
    let folder = folder.trim_end_matches('/');
    if folder.is_empty() {
        return false;
    }
    let text = norm(text);
    let in_name = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '+');
    text.match_indices(folder).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let rest = &text[at + folder.len()..];
        let mut after = rest.chars();
        let next = after.next();
        let ends = match next {
            None => true,
            // "C:/x/App." ends a sentence; "C:/x/App.v2" is another folder.
            Some('.') => !after.next().is_some_and(in_name),
            // 1.1.70.3 Astra #9: "C:/x/App Tools/a.md" is the folder "App
            // Tools": a word after the space that goes on as a path.
            Some(' ') => !rest[1..].split_whitespace().next().is_some_and(|word| word.contains('/') && !word.contains(':') && word.chars().next().is_some_and(in_name)),
            Some(c) => !in_name(c),
        };
        ends && !before.is_some_and(|c| in_name(c) || matches!(c, '/' | ':' | '.'))
    })
}

impl Missions {
    /// [`default_copy_of`] for a project, as the host sees its folder now.
    pub fn default_copy(&self, workspace_id: &str, zone: &[String], instructions: &str) -> Option<Option<String>> {
        let project = self.project_of(workspace_id).ok()?;
        if !project.settings.local_access {
            return None;
        }
        let folder = self.ports.project_folder(&project).and_then(|f| repo_roots::canonical(Path::new(&f)));
        let choice = self.ports.repo_choice(&project);
        let repos = self.project_repos(&project);
        default_copy_of(folder.as_deref(), &choice, &repos, zone, instructions)
    }

    /// Sol 24 Nov 2026, item 4: the repositories to name when an agent of the
    /// Coordinator would otherwise land in a project folder that holds
    /// several and no choice was made (no `repo`, no zone, no `isolation`).
    /// Each such agent gets its own copy, as a Claude project thread does;
    /// two agents never write in one folder unless the Coordinator says
    /// `isolation: "folder"`. Empty: nothing to name.
    pub fn repos_to_name(&self, workspace_id: &str, zone: &[String]) -> Vec<String> {
        let Ok(project) = self.project_of(workspace_id) else { return vec![] };
        if !project.settings.local_access || !zone.is_empty() {
            return vec![];
        }
        if project.settings.repo_roots.iter().any(|path| repo_roots::owner_root(Path::new(path)).is_some()) {
            return vec![];
        }
        match self.ports.repo_choice(&project) {
            RepoChoice::Ask(_) => {
                let repos = self.project_repos(&project);
                if repos.len() > 1 { repos.iter().map(|r| shown(r)).collect() } else { vec![] }
            }
            _ => vec![],
        }
    }
}

/// See [`Missions::files_checkout`]: the agent's own checkout, else the
/// repository the project's folder is (asked only then).
pub(crate) fn files_checkout_of(worktree: Option<&str>, choice: impl FnOnce() -> RepoChoice) -> Option<PathBuf> {
    if let Some(checkout) = worktree {
        return Some(PathBuf::from(checkout));
    }
    match choice() {
        // A root the host did not give (empty) is no folder of the agent.
        RepoChoice::Repo { root, .. } => Some(root).filter(|r| r.is_absolute() && r.is_dir()),
        _ => None,
    }
}

/// n10-G1b.1, G1b.2: why an agent's `repo` was not taken, with the
/// repositories the Coordinator can name instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRefusal {
    pub code: &'static str,
    pub message: String,
    pub repos: Vec<String>,
}

impl Missions {
    /// n10-G1b: the repositories of the project an agent's copy can come from:
    /// the owner's chosen ones and the ones the scan finds (the folder's own,
    /// or each one in a subfolder), canonical, without repeats.
    pub fn project_repos(&self, project: &Project) -> Vec<PathBuf> {
        let mut found: Vec<PathBuf> = project.settings.repo_roots.iter().filter_map(|path| repo_roots::owner_root(Path::new(path))).collect();
        let mut scanned = project.clone();
        scanned.settings.repo_roots.clear();
        match self.ports.repo_choice(&scanned) {
            RepoChoice::Repo { root, .. } if !root.as_os_str().is_empty() => found.push(root),
            RepoChoice::Ask(roots) => found.extend(roots),
            _ => {}
        }
        let mut seen = std::collections::BTreeSet::new();
        found.retain(|root| seen.insert(root.clone()));
        found
    }

    /// n10-G1b.1, G1b.2: the repository an agent of `missions_start_agents`
    /// is bound to. `Ok(None)`: none to bind (it works in the project folder,
    /// or the project has one repository, as before). A `repo` names one of
    /// the project's repositories by its path or its folder's name. Without
    /// one, the owner's choice on the G1a card stands (R13 Q1); with several
    /// and no choice, the Coordinator names one. Nothing is made here.
    pub fn resolve_agent_repo(&self, workspace_id: &str, given: Option<&str>, isolated: bool) -> Result<Option<String>, RepoRefusal> {
        let refusal = |code, message: String, repos: &[PathBuf]| RepoRefusal { code, message, repos: repos.iter().map(|r| shown(r)).collect() };
        if !isolated {
            return match given {
                None => Ok(None),
                Some(_) => Err(refusal("repo_without_isolation",
                    "repo goes with isolation \"worktree\": it names the repository the agent's own copy comes from. Without its own copy the agent works in the project folder.".into(), &[])),
            };
        }
        let Ok(project) = self.project_of(workspace_id) else { return Ok(None) };
        let repos = self.project_repos(&project);
        match given {
            Some(name) => {
                let wanted = name.trim();
                let by_path = (!wanted.is_empty()).then(|| repo_roots::canonical(Path::new(wanted))).flatten();
                let exact = repos.iter().find(|root| by_path.as_ref() == Some(*root) || shown(root) == wanted);
                // 1.1.70 review #17: a folder's name alone binds only when one
                // repository has it; two with that name are listed back.
                let by_name: Vec<&PathBuf> = repos.iter()
                    .filter(|root| !wanted.is_empty() && root.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(wanted)))
                    .collect();
                if exact.is_none() && by_name.len() > 1 {
                    let same: Vec<PathBuf> = by_name.iter().map(|r| (*r).clone()).collect();
                    return Err(refusal("repo_ambiguous", format!(
                        "Several of this project's repositories are named \"{wanted}\": {}. Name the one this agent's own copy comes from by its path.",
                        same.iter().map(|r| shown(r)).collect::<Vec<_>>().join(", ")), &same));
                }
                let hit = exact.or_else(|| by_name.first().copied());
                // Round 2: a repository inside the project folder the scan
                // did not list (deeper, or made later), named by its path.
                let found = hit.cloned().or_else(|| {
                    let folder = self.ports.project_folder(&project).and_then(|f| repo_roots::canonical(Path::new(&f)))?;
                    let relative = match by_path.as_ref() {
                        Some(path) => path.strip_prefix(&folder).ok()?.to_string_lossy().into_owned(),
                        None => wanted.to_owned(),
                    };
                    let root = repo_roots::enclosing_root(&folder, &relative)?;
                    let named = folder.join(relative.replace('\\', "/"));
                    (repo_roots::canonical(&named).as_ref() == Some(&root)).then_some(root)
                });
                match found.as_ref() {
                    Some(root) => Ok(Some(shown(root))),
                    None => Err(refusal("repo_unknown", format!(
                        "\"{wanted}\" is not one of this project's repositories. Name one of them in repo (its path or its folder's name): {}.",
                        if repos.is_empty() { "none was found".to_owned() } else { repos.iter().map(|r| shown(r)).collect::<Vec<_>>().join(", ") }), &repos)),
                }
            }
            None => {
                let owner = project.settings.repo_roots.iter().find_map(|path| repo_roots::owner_root(Path::new(path)));
                match owner {
                    Some(root) => Ok(Some(shown(&root))),
                    None if repos.len() > 1 => Err(refusal("repo_required", format!(
                        "This project holds several repositories: {}. Say in repo which one this agent's own copy comes from (its path or its folder's name).",
                        repos.iter().map(|r| shown(r)).collect::<Vec<_>>().join(", ")), &repos)),
                    None => Ok(None),
                }
            }
        }
    }

    /// 1.1.69.9 re-probe (R5-P4): where an agent with its own copy of a
    /// repository nested in the project folder finds what the Coordinator
    /// names relative to the project: that repository's place in the folder
    /// (`repo-c`, `_tasks/run5/repo-c`), with `/`; `None` for any other agent.
    pub(crate) fn copy_place(&self, project: &Project, agent: &Agent) -> Option<String> {
        agent.worktree_path.as_ref()?;
        let repo = project.settings.agent_repos.get(&agent.agent_id)?;
        let folder = self.ports.project_folder(project)?;
        // Compared as text: one side may be canonical (`\\?\C:\…`), and
        // Windows paths differ in case only.
        let norm = |p: &str| p.trim_start_matches(r"\\?\").replace('\\', "/").trim_end_matches('/').to_owned();
        let (repo, folder) = (norm(repo), norm(&folder));
        let head = repo.get(..folder.len() + 1)?;
        if !head.eq_ignore_ascii_case(&format!("{folder}/")) {
            return None;
        }
        let place = repo[folder.len() + 1..].trim_matches('/').to_owned();
        (!place.is_empty()).then_some(place)
    }

    /// The agent's zone as its own folder names it: in a copy of a nested
    /// repository (`copy_place`), the zone's paths without the repository's
    /// place; a zone that is the whole repository is all of the copy.
    pub(crate) fn agent_zone(&self, project: &Project, agent: &Agent) -> Vec<String> {
        let zone = crate::zones::zone_of(project, &agent.agent_id);
        let Some(place) = self.copy_place(project, agent) else { return zone };
        let mut out = vec![];
        for path in zone {
            let path = path.replace('\\', "/");
            let path = path.trim_start_matches("./").trim_end_matches('/');
            if path.eq_ignore_ascii_case(&place) {
                return vec![];
            }
            match path.get(..place.len() + 1) {
                Some(head) if head.eq_ignore_ascii_case(&format!("{place}/")) => out.push(path[place.len() + 1..].to_owned()),
                _ => out.push(path.to_owned()),
            }
        }
        out
    }

    /// The project as `agent_id` sees it: its repository, when it is bound to
    /// one (n10-G1b), is the only one its copies, folder and checks use.
    pub(crate) fn for_agent(&self, project: &Project, agent_id: &str) -> Project {
        self.agent_project(project, agent_id)
    }

    /// R4-P4: the same view for the host, which checks and removes an
    /// agent's copy through the repository the copy was made from (a
    /// repository nested in a project folder that is not one).
    pub fn agent_project(&self, project: &Project, agent_id: &str) -> Project {
        let mut seen = project.clone();
        if let Some(root) = project.settings.agent_repos.get(agent_id) {
            seen.settings.repo_roots = vec![root.clone()];
        }
        seen
    }

    /// n10-G1b.5: for an agent with its own copy, the owner's uncommitted
    /// changes in the repository it came from, which its copy does not
    /// contain (said in its header, F2.1 (2)). Nothing of the owner's is
    /// copied or touched. No list when they could not be read.
    pub(crate) fn owner_changes(&self, project: &Project, agent: &Agent) -> Option<(String, Option<Vec<String>>)> {
        agent.worktree_path.as_ref()?;
        let RepoChoice::Repo { root, .. } = self.ports.repo_choice(&self.for_agent(project, &agent.agent_id)) else { return None };
        if root.as_os_str().is_empty() {
            return None;
        }
        let changed = repo_roots::uncommitted(&root);
        changed.as_ref().is_none_or(|files| !files.is_empty()).then(|| (shown(&root), changed))
    }
}
