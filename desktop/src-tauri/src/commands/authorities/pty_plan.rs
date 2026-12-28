//! The PTY spawn-plan authority and the owner stamp, in Rust.
//!
//! Ports the Electron `pty-authority.cjs` (deleted with the shell) and
//! `lib/desktop/codevalancheDesktopPtyOwner.cjs`. Both are pure decision logic —
//! no process, no I/O beyond resolving a link — which is why they move rather
//! than being called through a host.
//!
//! The two guarantees carried over verbatim:
//!
//!   * a session can only START inside an approved workspace, rooted at a
//!     directory that genuinely resolves inside it (checked BOTH lexically and
//!     through links, because this repo is full of junctions), running one of
//!     three governed shells — where it starts, not what it may do afterwards;
//!   * the owner is stamped by the SEAM, never by the request.
//!     `mint_user_owner()` takes no arguments — there is no parameter for a
//!     renderer payload to poison — and the agent stamp is copied off a registry
//!     record, never off a caller's claim.
//!
//! ## No approval step (owner decision, 7 Oct 2026)
//!
//! A plan that passes every check above is `allow`: the shell starts when the
//! person opens it, with no "Start a terminal?" modal and no "requires
//! approval" step in the Studio. The owner, on seeing that native prompt:
//! „este complet greșit să primesc asemenea mesaj de Windows... nu tolerez,
//! trebuie să se întâmple automat ca la tine, fără permisiuni speciale"
//! (earlier: „aprob tot"). The prompt was `pty_approval`, added for
//! `AUDIT-API-SURFACE-20260902` §4 (HIGH) so a renderer-asserted boolean could
//! not start a shell; it is removed, not bypassed.
//!
//! THE ACCEPTED TRADE-OFF, stated plainly: a compromised renderer can now
//! start an interactive shell with no native prompt, and then type into it
//! through `pty.write`, which carries arbitrary input. Once the shell runs it
//! can run ANY command as the signed-in Windows user, with that user's rights,
//! and reach anything that user can reach — it is not a sandbox. What the host
//! still decides is only how the shell STARTS: in a registered workspace
//! (admitted by the host's registry, never named by the caller), in a cwd that
//! resolves inside it lexically and through links (checked when the plan is
//! made and again at the start, see [`is_retained_plan_still_contained`]), as
//! one of three governed shells, from a host-built invocation with no caller
//! command string, with a host-assembled environment, a clamped viewport and
//! the seam's own owner stamp. `approved: false` still denies a start. (The
//! removed prompt gated only that start, too: after one approval `pty.write`
//! was just as unrestricted.) The owner accepted this to have terminals open
//! the way they do in other coding tools.

use std::path::{Component, Path, PathBuf};

use serde::Serialize;

#[path = "pty/fields.rs"]
pub mod fields;

/// The entire set of shells an interactive session may launch. A request naming
/// anything else is refused rather than normalised into a default.
pub const SUPPORTED_SHELLS: &[&str] = &["powershell", "cmd", "git-bash", "zsh", "bash"];

pub const MIN_COLS: u16 = 2;
pub const MAX_COLS: u16 = 1000;
pub const MIN_ROWS: u16 = 1;
pub const MAX_ROWS: u16 = 1000;
pub const DEFAULT_COLS: u16 = 80;
pub const DEFAULT_ROWS: u16 = 24;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Invocation {
    pub executable: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum Owner {
    User {
        kind: &'static str,
        seam: &'static str,
        #[serde(rename = "agentId")]
        agent_id: (),
        #[serde(rename = "agentLabel")]
        agent_label: (),
        #[serde(rename = "agentRunId")]
        agent_run_id: (),
    },
    Agent {
        kind: &'static str,
        seam: &'static str,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "agentLabel")]
        agent_label: String,
        #[serde(rename = "agentRunId")]
        agent_run_id: String,
    },
}

/// The identity of a session the user started themselves.
///
/// Takes no input BY CONSTRUCTION. That is the enforcement, not a convention:
/// there is no parameter for a caller to poison, so no request body and no
/// renderer can change what a user-owned session reports.
pub fn mint_user_owner() -> Owner {
    Owner::User {
        kind: "user",
        seam: "user_terminal_ui",
        agent_id: (),
        agent_label: (),
        agent_run_id: (),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SpawnPlan {
    #[serde(rename = "workspaceRoot")]
    pub workspace_root: String,
    pub cwd: String,
    pub shell: String,
    pub invocation: Invocation,
    pub risk: &'static str,
    pub reason: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub owner: Owner,
    /// The project the shell was opened in (ui-1141), as the renderer named
    /// it. Not part of the plan the renderer is shown: it is carried into the
    /// session's records, so a folder several projects share keeps each
    /// project's shells apart. It authorizes nothing.
    #[serde(skip)]
    pub workspace_id: Option<String>,
}

impl SpawnPlan {
    pub fn is_blocked(&self) -> bool {
        self.risk == "blocked"
    }

    /// A plan may spawn only when it is allowed, or approved after review.
    ///
    /// `build_spawn_plan` produces only `allow` and `blocked` since the owner
    /// decision of 7 Oct 2026 (module docs). The `approval_required` arm
    /// stays so a plan that ever asks for approval again cannot spawn without
    /// it — and the authority has no surface to grant it, so it refuses.
    pub fn may_spawn(&self, approved: bool) -> bool {
        match self.risk {
            "blocked" => false,
            "approval_required" => approved,
            _ => true,
        }
    }
}

pub fn is_supported_shell(value: &str) -> bool {
    SUPPORTED_SHELLS.contains(&value)
}

/// The interactive invocation per shell. Constant by construction: an
/// interactive session carries no command string at all, so there is nothing for
/// a caller to inject.
pub fn build_invocation(shell: &str) -> Invocation {
    let (executable, args) = crate::platform::pty::invocation(shell);
    Invocation {
        executable: executable.to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
    }
}

/// Where the executable a plan names actually lives on this computer.
///
/// Q82, the half the validator refusal hid. The PTY host is spawned with an
/// EMPTY environment (`HostProcess::spawn`, `d4053c510`, so no ambient secret
/// reaches it) and starts the shell with `CreateProcessW(NULL, command line)`.
/// Windows looks a bare name up in the host's directory, the host's working
/// directory, System32, the Windows directory and then the HOST's own PATH —
/// which is empty. `powershell.exe` lives in `System32\WindowsPowerShell\v1.0`,
/// so it was never found and every PowerShell session answered `spawn_failed`;
/// and a bare `bash.exe` finds WSL's launcher in System32 before Git Bash.
///
/// So the authority names the file, from the candidates the Studio's shell
/// detection offers (`lib/desktop/codevalancheDesktopTerminalShellDetection.ts`),
/// in the same order. Host facts only — this process's environment and the
/// disk, never the request. `None` means the shell is not on this computer.
pub fn resolve_shell_executable(
    executable: &str,
    env: &dyn Fn(&str) -> Option<String>,
    is_executable: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    crate::platform::pty::resolve_shell_executable(
        crate::platform::DesktopPlatform::current(),
        executable,
        env,
        is_executable,
    )
}

/// A resize request is never rejected outright — a renderer mid-layout can
/// legitimately report 0 — but it can never drive the PTY outside the bounds.
pub fn clamp_viewport(cols: Option<i64>, rows: Option<i64>) -> (u16, u16) {
    let clamp = |value: Option<i64>, minimum: u16, maximum: u16, fallback: u16| -> u16 {
        match value {
            Some(value) => value.clamp(i64::from(minimum), i64::from(maximum)) as u16,
            None => fallback,
        }
    };
    (
        clamp(cols, MIN_COLS, MAX_COLS, DEFAULT_COLS),
        clamp(rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS),
    )
}

/// Canonicalises a workspace root. Owned here rather than borrowed from the
/// finite-command runtime, so the PTY path has exactly one definition of
/// "inside the workspace".
pub fn canonicalize_workspace_root(root: &str, home: Option<&str>) -> Option<PathBuf> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = if let Some(rest) = trimmed.strip_prefix('~') {
        let home = home?;
        if home.is_empty() {
            return None;
        }
        let rest = rest.trim_start_matches(['\\', '/']);
        if rest.is_empty() {
            PathBuf::from(home)
        } else {
            Path::new(home).join(rest)
        }
    } else {
        PathBuf::from(trimmed)
    };
    let resolved = normalize_absolute(&expanded)?;
    resolved.is_absolute().then_some(resolved)
}

/// Lexical resolution: what `path.resolve` produces, without touching the disk.
fn normalize_absolute(candidate: &Path) -> Option<PathBuf> {
    let base = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(candidate)
    };
    let mut normalized = PathBuf::new();
    for component in base.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Some(normalized)
}

/// Resolves a path through symlinks and Windows junctions.
///
/// Containment must be decided on the REAL location: a cwd that looks nested
/// while actually pointing at another volume would pass a purely textual check.
/// A path that does not exist yet cannot be laundered through a link, so the
/// lexical form is returned unchanged in that case.
fn realpath_or_self(target: &Path) -> PathBuf {
    dunce::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
}

/// True when `candidate` is the root itself or genuinely inside it.
pub fn is_path_inside(root: &Path, candidate: &Path) -> bool {
    crate::platform::pty::is_path_inside(
        crate::platform::DesktopPlatform::current(),
        root,
        candidate,
    )
}

/// The containment verdict of a RETAINED plan, decided again at the moment it
/// is started.
///
/// `build_spawn_plan` checks admission and cwd containment when the plan is
/// made; a plan is then kept until the renderer starts it. A link created or
/// swapped in between — the cwd, or the workspace root itself, turned into a
/// junction pointing out of the workspace — would carry a plan-time verdict
/// onto a directory it never covered. So the start re-runs the same three
/// checks on the plan's own paths: both forms of the root admitted, and the
/// cwd inside the root both lexically and through links.
pub fn is_retained_plan_still_contained(
    plan: &SpawnPlan,
    admitted: &dyn Fn(&Path) -> bool,
) -> bool {
    if plan.is_blocked() {
        return false;
    }
    let root = PathBuf::from(&plan.workspace_root);
    let cwd = PathBuf::from(&plan.cwd);
    if !root.is_absolute() || !cwd.is_absolute() {
        return false;
    }
    let real_root = realpath_or_self(&root);
    if !admitted(&root) || !admitted(&real_root) {
        return false;
    }
    is_path_inside(&root, &cwd) && is_path_inside(&real_root, &realpath_or_self(&cwd))
}

pub struct PlanRequest<'a> {
    pub workspace_root: &'a str,
    pub cwd: Option<&'a str>,
    pub shell: Option<&'a str>,
    pub cols: Option<i64>,
    pub rows: Option<i64>,
    pub home: Option<&'a str>,
    /// Whether the HOST admits this directory as a workspace root.
    ///
    /// THE CONTAINER IS NOT THE CALLER'S TO PICK. Before
    /// `AUDIT-API-SURFACE-20260902` §4 this struct's `workspace_root` came
    /// straight off the request and was only checked for absoluteness, so
    /// `{"workspaceRoot":"C:\\"}` produced an allowed plan whose "contained
    /// inside the workspace" cwd check meant "contained inside the disk". The
    /// predicate is supplied by
    /// [`super::workspace_roots::WorkspaceRootRegistry`]; this module stays
    /// pure decision logic and never learns where workspaces come from.
    pub admitted: &'a dyn Fn(&Path) -> bool,
}

/// A predicate that admits nothing. The correct default for any caller that has
/// no registry: no workspace root means no interactive session, which is the
/// same answer an empty `workspaceRoot` already produced.
pub fn admit_nothing(_root: &Path) -> bool {
    false
}

/// The refusal a caller-chosen root earns. Deliberately the same sentence a
/// missing workspace earns: from the user's side both mean "this terminal has
/// no workspace to run in", and a more specific message would tell a hostile
/// caller which roots exist.
pub const WORKSPACE_ROOT_NOT_ADMITTED: &str =
    "A Codevalanche workspace is required before opening a terminal.";

fn blocked(workspace_root: &str, cwd: &str, shell: &str, reason: &str) -> SpawnPlan {
    let shell = if is_supported_shell(shell) {
        shell
    } else {
        crate::platform::pty::default_shell(crate::platform::DesktopPlatform::current())
    };
    SpawnPlan {
        workspace_root: workspace_root.to_owned(),
        cwd: cwd.to_owned(),
        shell: shell.to_owned(),
        invocation: build_invocation(shell),
        risk: "blocked",
        reason: Some(reason.to_owned()),
        cols: 0,
        rows: 0,
        owner: mint_user_owner(),
        workspace_id: None,
    }
}

/// Plans an interactive PTY session. Pure decision-making: never spawns.
pub fn build_spawn_plan(request: &PlanRequest<'_>) -> SpawnPlan {
    build_spawn_plan_for_platform(request, crate::platform::DesktopPlatform::current())
}

/// The same planner with an explicit host identity for platform contract tests.
pub fn build_spawn_plan_for_platform(
    request: &PlanRequest<'_>,
    platform: crate::platform::DesktopPlatform,
) -> SpawnPlan {
    let default_shell = crate::platform::pty::default_shell(platform);
    if let Some(shell) = request.shell {
        if !crate::platform::pty::supported_shells(platform).contains(&shell) {
            return blocked(
                request.workspace_root,
                "",
                default_shell,
                &format!("Shell \"{shell}\" is not a Codevalanche governed shell."),
            );
        }
    }
    let shell = request.shell.unwrap_or(default_shell);

    let Some(workspace_root) = canonicalize_workspace_root(request.workspace_root, request.home)
    else {
        return blocked(
            request.workspace_root,
            "",
            shell,
            "A Codevalanche workspace is required before opening a terminal.",
        );
    };
    let real_workspace_root = realpath_or_self(&workspace_root);

    // THE ADMISSION GATE. Both forms are offered, and BOTH must be admitted:
    // the lexical one is what the rest of the plan is written in terms of, and
    // the link-resolved one is where the shell would actually run. A junction
    // inside an admitted tree that points at another volume fails the second.
    if !(request.admitted)(&workspace_root) || !(request.admitted)(&real_workspace_root) {
        return blocked(
            &workspace_root.to_string_lossy(),
            "",
            shell,
            WORKSPACE_ROOT_NOT_ADMITTED,
        );
    }

    let mut cwd = workspace_root.clone();
    if let Some(requested) = request.cwd.map(str::trim).filter(|value| !value.is_empty()) {
        let Some(resolved) = normalize_absolute(Path::new(requested)) else {
            return blocked(
                &workspace_root.to_string_lossy(),
                requested,
                shell,
                "Working directory is outside the selected Codevalanche workspace.",
            );
        };
        let real_cwd = realpath_or_self(&resolved);
        // Both forms: the lexical one catches "..", the link-resolved one
        // catches a junction pointing out of the workspace.
        let contained = crate::platform::pty::is_path_inside(platform, &workspace_root, &resolved)
            && crate::platform::pty::is_path_inside(platform, &real_workspace_root, &real_cwd);
        if !contained {
            return blocked(
                &workspace_root.to_string_lossy(),
                &resolved.to_string_lossy(),
                shell,
                "Working directory is outside the selected Codevalanche workspace.",
            );
        }
        cwd = resolved;
    }

    let (cols, rows) = clamp_viewport(request.cols, request.rows);
    SpawnPlan {
        workspace_root: workspace_root.to_string_lossy().into_owned(),
        cwd: cwd.to_string_lossy().into_owned(),
        shell: shell.to_owned(),
        invocation: build_invocation(shell),
        // Owner decision, 7 Oct 2026 (module docs): a contained, governed
        // shell the person opens starts without an approval step. Every
        // refusal above still stands; this is the only verdict that changed.
        risk: "allow",
        reason: None,
        cols,
        rows,
        owner: mint_user_owner(),
        workspace_id: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{
        pty::resolve_windows_shell_executable as resolve_shell_executable, DesktopPlatform,
    };
    use std::fs;
    use tempfile::tempdir;

    fn build_spawn_plan(request: &PlanRequest<'_>) -> SpawnPlan {
        super::build_spawn_plan_for_platform(request, DesktopPlatform::Windows)
    }

    /// Most tests here are about the plan's OWN rules — shells, cwd
    /// containment, viewport, owner — not about which roots exist. They run
    /// with every root admitted so a failure means the rule under test broke.
    /// Admission itself is covered by
    /// `a_workspace_root_the_host_did_not_admit_is_blocked` below and by
    /// `workspace_roots`.
    fn admit_everything(_root: &Path) -> bool {
        true
    }

    fn plan_in(root: &Path, cwd: Option<&str>) -> SpawnPlan {
        let root_text = root.to_string_lossy().into_owned();
        build_spawn_plan(&PlanRequest {
            workspace_root: &root_text,
            cwd,
            shell: None,
            cols: None,
            rows: None,
            home: None,
            admitted: &admit_everything,
        })
    }

    #[test]
    fn the_shell_vocabulary_is_closed_and_a_stranger_is_blocked_not_defaulted() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().to_string_lossy().into_owned();
        for shell in crate::platform::pty::supported_shells(DesktopPlatform::Windows) {
            let plan = build_spawn_plan(&PlanRequest {
                workspace_root: &root,
                cwd: None,
                shell: Some(shell),
                cols: None,
                rows: None,
                home: None,
                admitted: &admit_everything,
            });
            assert_eq!(plan.risk, "allow", "{shell}");
            assert_eq!(&plan.shell, shell);
        }
        let plan = build_spawn_plan(&PlanRequest {
            workspace_root: &root,
            cwd: None,
            shell: Some("zsh"),
            cols: None,
            rows: None,
            home: None,
            admitted: &admit_everything,
        });
        assert!(plan.is_blocked());
        assert!(plan.reason.unwrap().contains("governed shell"));
    }

    #[test]
    fn an_interactive_invocation_carries_no_command_string_a_caller_supplied() {
        assert_eq!(
            build_invocation("powershell"),
            Invocation {
                executable: "powershell.exe".into(),
                args: vec!["-NoProfile".into()],
            }
        );
        assert_eq!(
            build_invocation("cmd"),
            Invocation {
                executable: "cmd.exe".into(),
                args: vec!["/d".into(), "/q".into()],
            }
        );
        assert_eq!(
            build_invocation("git-bash"),
            Invocation {
                executable: "bash.exe".into(),
                args: vec!["-l".into(), "-i".into()],
            }
        );
        // An unknown shell cannot reach a spawn: it falls to the default vector
        // here only because `build_spawn_plan` has already blocked it.
        assert_eq!(build_invocation("zsh").executable, "/bin/zsh");
    }

    #[test]
    fn a_missing_workspace_blocks_and_a_blocked_plan_has_a_zero_viewport() {
        let plan = build_spawn_plan(&PlanRequest {
            workspace_root: "   ",
            cwd: None,
            shell: None,
            cols: Some(120),
            rows: Some(40),
            home: None,
            admitted: &admit_everything,
        });
        assert!(plan.is_blocked());
        assert_eq!((plan.cols, plan.rows), (0, 0));
        assert!(!plan.may_spawn(true), "a blocked plan may never spawn");
    }

    #[test]
    fn a_cwd_outside_the_workspace_is_blocked_both_lexically_and_through_links() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().join("workspace");
        let outside = directory.path().join("outside");
        fs::create_dir_all(&root).expect("root");
        fs::create_dir_all(&outside).expect("outside");

        let inside = root.join("src");
        fs::create_dir_all(&inside).expect("inside");
        let plan = plan_in(&root, Some(&inside.to_string_lossy()));
        assert_eq!(plan.risk, "allow");

        // Lexical escape.
        let escape = root.join("..").join("outside");
        let plan = plan_in(&root, Some(&escape.to_string_lossy()));
        assert!(plan.is_blocked());
        assert!(plan.reason.unwrap().contains("outside the selected"));

        // A sibling directory that merely shares a prefix is not "inside".
        let sibling = directory.path().join("workspace-other");
        fs::create_dir_all(&sibling).expect("sibling");
        let plan = plan_in(&root, Some(&sibling.to_string_lossy()));
        assert!(plan.is_blocked());
    }

    /// Owner decision, 7 Oct 2026: a contained, governed shell the person
    /// opens needs no approval step. The plan says so itself — `allow`, no
    /// "requires approval" reason for the Studio to show — and the viewport is
    /// still clamped, never refused.
    #[test]
    fn a_governed_shell_needs_no_approval_and_the_viewport_is_clamped_never_refused() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().to_string_lossy().into_owned();
        let plan = build_spawn_plan(&PlanRequest {
            workspace_root: &root,
            cwd: None,
            shell: None,
            // A window mid-layout reports 0; the host clamps it up.
            cols: Some(0),
            rows: Some(9_000),
            home: None,
            admitted: &admit_everything,
        });
        assert_eq!((plan.cols, plan.rows), (MIN_COLS, MAX_ROWS));
        assert_eq!(plan.risk, "allow");
        assert_eq!(
            plan.reason, None,
            "the Studio must not be handed an approval sentence"
        );
        assert!(plan.may_spawn(false), "a governed shell needs no approval");
        assert_eq!(clamp_viewport(None, None), (DEFAULT_COLS, DEFAULT_ROWS));
    }

    /// The start-time re-check takes nothing from the plan on trust: a root the
    /// predicate no longer admits, or a cwd outside the root, fails it.
    #[test]
    fn a_retained_plan_is_re_decided_on_its_own_paths() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().join("workspace");
        let inside = root.join("src");
        fs::create_dir_all(&inside).expect("inside");
        let plan = plan_in(&root, Some(&inside.to_string_lossy()));
        assert_eq!(plan.risk, "allow");
        assert!(is_retained_plan_still_contained(&plan, &admit_everything));

        let only_elsewhere = |candidate: &Path| !candidate.starts_with(&root);
        assert!(
            !is_retained_plan_still_contained(&plan, &only_elsewhere),
            "a root no longer admitted kept its plan"
        );
        let mut moved = plan.clone();
        moved.cwd = directory
            .path()
            .join("outside")
            .to_string_lossy()
            .into_owned();
        assert!(!is_retained_plan_still_contained(&moved, &admit_everything));
        let mut relative = plan.clone();
        relative.cwd = "src".into();
        assert!(!is_retained_plan_still_contained(
            &relative,
            &admit_everything
        ));
        let mut blocked = plan;
        blocked.risk = "blocked";
        assert!(!is_retained_plan_still_contained(
            &blocked,
            &admit_everything
        ));
    }

    /// The verdict arms themselves. `build_spawn_plan` no longer produces
    /// `approval_required`, but a plan that did could still not spawn without
    /// approval, and a blocked plan never spawns at all.
    #[test]
    fn may_spawn_keeps_blocked_and_approval_required_closed() {
        let directory = tempdir().expect("tempdir");
        let mut plan = plan_in(directory.path(), None);
        plan.risk = "approval_required";
        assert!(!plan.may_spawn(false));
        assert!(plan.may_spawn(true));
        plan.risk = "blocked";
        assert!(!plan.may_spawn(true));
        assert!(!plan.may_spawn(false));
    }

    #[test]
    fn the_user_owner_stamp_has_no_input_to_poison() {
        let owner = mint_user_owner();
        let encoded = serde_json::to_value(&owner).expect("serialize");
        assert_eq!(encoded["kind"], serde_json::json!("user"));
        assert_eq!(encoded["seam"], serde_json::json!("user_terminal_ui"));
        for key in ["agentId", "agentLabel", "agentRunId"] {
            assert!(encoded[key].is_null(), "{key} is not null");
        }
        // Every plan carries it, and a request cannot supply one.
        let directory = tempdir().expect("tempdir");
        let plan = plan_in(directory.path(), None);
        assert_eq!(plan.owner, mint_user_owner());
    }

    #[test]
    fn a_home_relative_root_needs_a_home_and_refuses_without_one() {
        assert!(canonicalize_workspace_root("~/work", None).is_none());
        let directory = tempdir().expect("home");
        let home = directory.path().to_str().expect("home path");
        let resolved = canonicalize_workspace_root("~/work", Some(home));
        assert_eq!(resolved, Some(directory.path().join("work")));
    }

    /// A machine for `resolve_shell_executable`: an environment and the files on disk.
    fn shell_machine(
        env: &[(&str, &str)],
        files: &[PathBuf],
    ) -> (impl Fn(&str) -> Option<String>, impl Fn(&Path) -> bool) {
        let env: Vec<(String, String)> = env
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        let files = files.to_vec();
        (
            move |name: &str| {
                env.iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value.clone())
            },
            move |path: &Path| files.iter().any(|file| file == path),
        )
    }

    fn at(parts: &[&str]) -> PathBuf {
        parts.iter().collect()
    }

    /// Q82: the host starts shells from an empty environment, so a bare
    /// `powershell.exe` was never found. The authority names the file.
    #[test]
    fn each_governed_shell_resolves_to_the_file_the_host_can_start() {
        let powershell = at(&[
            "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
        ]);
        let cmd = at(&["C:\\Windows", "System32", "cmd.exe"]);
        let bash = at(&["C:\\Program Files", "Git", "bin", "bash.exe"]);
        let (env, is_file) = shell_machine(
            &[
                ("SystemRoot", "C:\\Windows"),
                ("ProgramFiles", "C:\\Program Files"),
                ("ComSpec", "C:\\Windows\\System32\\cmd.exe"),
                ("PATH", "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd"),
            ],
            &[powershell.clone(), cmd.clone(), bash.clone()],
        );
        // Resolve the executable the plan actually selects against the fake installation.
        let expected_shells = [("powershell", powershell), ("cmd", cmd), ("git-bash", bash)];
        assert_eq!(
            crate::platform::pty::supported_shells(DesktopPlatform::Windows),
            expected_shells.each_ref().map(|(shell, _)| *shell),
        );
        for (shell, expected) in expected_shells {
            let executable = build_invocation(shell).executable;
            assert_eq!(
                resolve_shell_executable(&executable, &env, &is_file),
                Some(expected),
                "{shell} ({executable})"
            );
        }
        assert_eq!(resolve_shell_executable("calc.exe", &env, &is_file), None);
    }

    #[test]
    fn git_bash_is_never_wsls_launcher_and_a_missing_shell_resolves_to_nothing() {
        let wsl = at(&["C:\\Windows", "System32", "bash.exe"]);
        let (env, is_file) = shell_machine(
            &[
                ("SystemRoot", "C:\\Windows"),
                ("ProgramFiles", "C:\\Program Files"),
                ("PATH", "C:\\Windows\\System32;C:\\Windows"),
            ],
            &[wsl],
        );
        assert_eq!(
            resolve_shell_executable("bash.exe", &env, &is_file),
            None,
            "a person who chose Git Bash was handed WSL"
        );
        // Nothing on disk: nothing to start, and no guessed path.
        let (env, is_file) = shell_machine(&[("SystemRoot", "C:\\Windows")], &[]);
        for shell in crate::platform::pty::supported_shells(DesktopPlatform::Windows) {
            let executable = build_invocation(shell).executable;
            assert_eq!(resolve_shell_executable(&executable, &env, &is_file), None);
        }
    }

    #[test]
    fn a_shell_off_the_usual_path_is_found_on_path_and_comspec_must_be_cmd() {
        let pwsh = at(&["D:\\Tools\\PowerShell", "pwsh.exe"]);
        let bash = at(&["D:\\Tools\\Git\\bin", "bash.exe"]);
        let cmd = at(&["C:\\Windows", "System32", "cmd.exe"]);
        let (env, is_file) = shell_machine(
            &[
                ("windir", "C:\\Windows"),
                // A ComSpec that names another program is not cmd.
                ("ComSpec", "D:\\Tools\\other-shell.exe"),
                ("PATH", "\"D:\\Tools\\PowerShell\";D:\\Tools\\Git\\bin"),
            ],
            &[
                pwsh.clone(),
                bash.clone(),
                cmd.clone(),
                PathBuf::from("D:\\Tools\\other-shell.exe"),
            ],
        );
        assert_eq!(
            resolve_shell_executable("powershell.exe", &env, &is_file),
            Some(pwsh)
        );
        assert_eq!(
            resolve_shell_executable("bash.exe", &env, &is_file),
            Some(bash)
        );
        assert_eq!(
            resolve_shell_executable(&build_invocation("cmd").executable, &env, &is_file),
            Some(cmd)
        );
    }
}
