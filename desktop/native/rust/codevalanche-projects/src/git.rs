#[path = "git_owned_worktree.rs"]
mod owned_worktree;
pub use owned_worktree::{handle_owned_worktree_in, handle_owned_worktree_in_with_settings, owned_worktree_path};
#[path = "git_remote.rs"]
mod remote;
#[path = "git_summary.rs"]
mod summary;
#[path = "git_settings.rs"]
mod settings_owner;
pub use settings_owner::{settings, settings_from_launch, settings_path_from_launch};
#[path = "git_worktree_source.rs"]
mod worktree_source;
#[path = "git_worktrees.rs"]
mod worktrees;
#[doc(hidden)]
pub use worktrees::STOP_CLEANUP_AFTER_MOVE;
#[path = "git_page_paths.rs"]
mod page_paths;
pub use page_paths::workspace_page_exclusion;
use sha2::{Digest, Sha256};
#[path = "git_validation.rs"]
pub(crate) mod validation;
use crate::snapshots::{id, sha256};
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

fn error(code: &str, detail: impl AsRef<str>) -> ProjectsError {
    ProjectsError::new(
        if [
            "repository_not_initialized",
            "inside_another_repository",
            "status_stale",
            "hunk_stale",
            "path_through_link",
            "path_check_failed",
        ]
        .contains(&code)
        {
            409
        } else {
            400
        },
        code,
        if code == "inside_another_repository" {
            detail.as_ref().to_owned()
        } else {
            format!("codevalanche_workspace_git_{code}: {}", detail.as_ref())
        },
    )
}
fn availability_error(code: &str, detail: impl AsRef<str>) -> ProjectsError {
    let mut error = error(code, detail);
    error.status = if code == "git_not_installed" {
        400
    } else {
        409
    };
    error
}
fn version_refusal(stdout: &str) -> ProjectsError {
    let re = regex::Regex::new(r"(?i)git version (\d+)\.(\d+)(?:\.(\d+))?").unwrap();
    let installed = re
        .captures(stdout)
        .map(|c| {
            format!(
                "{}.{}.{}",
                &c[1],
                &c[2],
                c.get(3).map(|v| v.as_str()).unwrap_or("0")
            )
        })
        .unwrap_or_else(|| "unknown".into());
    ProjectsError::new(409,"git_version_unsupported",format!("Git 2.25.0 or later is required. Installed version: {installed}. Update Git and try again.")).with_details(json!({"installedVersion":installed,"minimumVersion":"2.25.0"}))
}
fn identity_refusal(missing: Vec<String>) -> ProjectsError {
    ProjectsError::new(
        409,
        "git_identity_missing",
        format!(
            "Configure {} in Git before committing. No commit was created.",
            missing.join(" and ")
        ),
    )
    .with_details(json!({"missingIdentityFields":missing}))
}
fn filter_refusal(names: &[String]) -> ProjectsError {
    let re = regex::Regex::new(r"(?i)^filter\.(.+)\.(?:clean|smudge|process)(?:\(user-level\))?$")
        .unwrap();
    let mut drivers = vec![];
    for name in names {
        let driver = re
            .captures(name)
            .map(|c| c[1].to_owned())
            .unwrap_or_else(|| name.clone());
        if !drivers.contains(&driver) {
            drivers.push(driver);
        }
    }
    let message=format!("This repository requires Git filters ({}). Codevalanche cannot run these filters safely. Use your Git client for this operation.",drivers.join(", "));
    ProjectsError::new(409,"external_filter_blocked",&message).with_details(json!({"detail":format!("codevalanche_git_external_filter_blocked:{}\n{message}",names.join(","))}))
}
fn execute(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
) -> ProjectsResult<Vec<u8>> {
    execute_index(root, args, stdin, difference, None)
}
fn execute_index(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    index: Option<&Path>,
) -> ProjectsResult<Vec<u8>> {
    execute_index_timeout(
        root,
        args,
        stdin,
        difference,
        index,
        Duration::from_secs(30),
    )
}
fn execute_index_timeout(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    index: Option<&Path>,
    timeout: Duration,
) -> ProjectsResult<Vec<u8>> {
    execute_index_capture(root, args, stdin, difference, index, timeout, false)
}
fn execute_index_capture(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    difference: bool,
    index: Option<&Path>,
    timeout: Duration,
    fingerprint: bool,
) -> ProjectsResult<Vec<u8>> {
    // n10 H3.2: one deadline for the whole invocation, the configuration
    // read before the command included (it had none: a stuck git held the
    // caller for ever).
    crate::read_scope::check()?;
    let began = Instant::now();
    let executable = trusted_executable()?;
    let load = || effective_scalars(&executable, root, timeout);
    let effective = if matches!(args.first().copied(), Some(
        "status" | "diff" | "diff-tree" | "log" | "show" | "rev-parse" | "ls-files"
        | "for-each-ref" | "symbolic-ref" | "remote" | "worktree" | "config" | "merge-base"
    )) && !args.contains(&"commit") {
        crate::read_scope::git_settings(root, &executable, load)?
    } else {
        load()?
    };
    let manager = remote::github_manager_for_remote(
        root, args, timeout.saturating_sub(began.elapsed()), codevalanche_platform::git_for_windows_manager,
    );
    let timeout = timeout.saturating_sub(began.elapsed());
    let mut cmd = Command::new(&executable);
    let page_exclusion = workspace_page_exclusion(args);
    let page_check = args == page_paths::INDEX_CHECK;
    let path_mode = if page_exclusion.is_some() || page_check { "--noglob-pathspecs" } else { "--literal-pathspecs" };
    cmd.current_dir(root).args(["--no-pager", path_mode, "--no-replace-objects"]);
    let null = codevalanche_platform::NULL_DEVICE;
    for setting in [
        format!("core.hooksPath={null}"),
        format!("core.attributesFile={null}"),
        "init.templateDir=".into(),
        "core.fsmonitor=false".into(),
        "core.untrackedCache=false".into(),
        "gc.auto=0".into(),
        "maintenance.auto=false".into(),
        "maintenance.autoDetach=false".into(),
        "commit.gpgSign=false".into(),
        "tag.gpgSign=false".into(),
        "merge.verifySignatures=false".into(),
        "log.showSignature=false".into(),
        "credential.helper=".into(),
        "credential.interactive=false".into(),
        "core.askPass=false".into(),
        "core.pager=false".into(),
        "diff.external=".into(),
        "protocol.ext.allow=never".into(),
        "submodule.recurse=false".into(),
    ] {
        cmd.arg("-c").arg(setting);
    }
    for (key, value) in &effective {
        if ["core.autocrlf", "core.longpaths", "core.excludesfile"].contains(&key.as_str())
            || ["user.name", "user.email"].contains(&key.as_str())
                && args.iter().any(|s| *s == "commit")
        {
            cmd.arg("-c").arg(format!("{key}={value}"));
        }
    }
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", git_path(index));
    }
    cmd.env("GIT_CONFIG_GLOBAL", null)
        .env("GIT_CONFIG_SYSTEM", null)
        .env("HOME", null)
        .env("USERPROFILE", null)
        .env("XDG_CONFIG_HOME", null);
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_PAGER", "")
        .env("LC_ALL", "C");
    let transport = ["fetch", "pull", "push"].contains(&args.first().copied().unwrap_or(""));
    if transport {
        // No prompt can reach a person from here: every askpass is a refusal,
        // and only the ordinary transports are admitted.
        if let Some(manager) = manager {
            // Fixed, system-installed helper. No repository input reaches the
            // shell. Git may look up an existing login but cannot store or erase it.
            let helper = format!(r#"!f() {{ if test "$1" = get; then cd 'C:/Program Files/Git' && '{manager}' get; fi; }}; f"#);
            cmd.arg("-c").arg(format!("credential.https://github.com.helper={helper}"))
                .args(["-c", "http.https://github.com/.followRedirects=false",
                       "-c", "http.https://github.com/.sslVerify=true"])
                .env("GCM_CREDENTIAL_STORE", "wincredman")
                .env("GCM_PROVIDER","github")
                .env("GCM_GUI_PROMPT","0");
        }
        cmd.env("GIT_ALLOW_PROTOCOL", "file:http:https:ssh:git")
            .env("GIT_ASKPASS", "false")
            .env("SSH_ASKPASS", "false")
            .env("GIT_SSH_VARIANT", "ssh")
            .env("GCM_INTERACTIVE", "Never");
    }
    let mut actual = args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    if let Some(exclude) = page_exclusion {
        actual.extend(["--", "."].into_iter().chain(exclude).map(str::to_owned));
    }
    if ["diff", "show", "log"].contains(&args.first().copied().unwrap_or("")) {
        actual.insert(1, "--no-ext-diff".into());
        actual.insert(1, "--no-textconv".into());
    }
    cmd.args(actual)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = codevalanche_platform::spawn_background(&mut cmd).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            error(
                "git_not_installed",
                "Git is not installed on this computer.",
            )
        } else {
            e.into()
        }
    })?;
    #[cfg(test)]
    perf_23n_activity_state_tests::COMMANDS.with(|c| c.borrow_mut().push(args[0].to_owned()));
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let out = std::thread::spawn(move || {
        if fingerprint {
            let mut pipe = out;
            let mut hash = Sha256::new();
            let mut buffer = [0u8; 65536];
            loop {
                let n = pipe.read(&mut buffer).unwrap_or(0);
                if n == 0 {
                    break;
                }
                hash.update(&buffer[..n]);
            }
            format!("sha256:{:x}", hash.finalize()).into_bytes()
        } else {
            let mut b = vec![];
            let _ = out.take(16 * 1024 * 1024 + 1).read_to_end(&mut b);
            b
        }
    });
    let err = std::thread::spawn(move || {
        let mut b = vec![];
        let _ = err.take(1024 * 1024 + 1).read_to_end(&mut b);
        b
    });
    if let Some(data) = stdin {
        child.stdin.take().unwrap().write_all(data)?;
    }
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s;
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error("git_timed_out","Git did not finish inspecting this folder in time. Retry after the local Git operation has finished."));
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let stdout = out.join().unwrap_or_default();
    let stderr = err.join().unwrap_or_default();
    if stdout.len() > 16 * 1024 * 1024 {
        return Err(error(
            "git_inspection_failed",
            "Git output exceeded the read limit.",
        ));
    }
    if !status.success() && !(difference && status.code() == Some(1)) {
        let mut msg = String::from_utf8_lossy(&stderr).trim().to_string();
        if transport {
            // `push --porcelain` reports each refused ref on stdout only.
            let out = String::from_utf8_lossy(&stdout);
            if !out.trim().is_empty() {
                msg = format!("{msg}\n{}", out.trim());
            }
        }
        if msg.contains("dubious ownership") {
            return Err(error("git_dubious_ownership","Git does not trust this folder's ownership. Review it in your Git client before using Git here."));
        }
        return Err(ProjectsError::new(
            500,
            "git_command_failed",
            format!(
                "git {} exited {}: {msg}",
                args.first().unwrap_or(&""),
                status.code().unwrap_or(-1)
            ),
        ));
    }
    Ok(stdout)
}
pub fn run(root: &Path, args: &[&str]) -> ProjectsResult<String> {
    Ok(String::from_utf8_lossy(&execute(root, args, None, false)?).into_owned())
}
fn bound(root: &Path) -> ProjectsResult<String> {
    let top = match run(root, &["rev-parse", "--show-toplevel"]) {
        Ok(s) => s.trim().to_string(),
        Err(e) if e.message.contains("not a git repository") => {
            return Err(error(
                "repository_not_initialized",
                "This workspace is not the top level of a Git repository.",
            ))
        }
        Err(e) => return Err(e),
    };
    let physical = root.canonicalize()?;
    let repository_path = PathBuf::from(&top).canonicalize()?;
    if comparable(&physical) != comparable(&repository_path) {
        let message=format!("This folder belongs to the Git repository at {}. Open that repository root as a project to use Git.",git_path(&repository_path));
        let mut e = ProjectsError::new(409, "inside_another_repository", message);
        e.details = Some(json!({"repositoryRoot":git_path(&repository_path)}));
        return Err(e);
    }
    Ok(git_path(&physical))
}
fn comparable(p: &Path) -> String {
    let s = git_path(p).replace('\\', "/");
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}
fn optional_repository_root(root: &Path) -> ProjectsResult<Option<String>> {
    match bound(root) {
        Ok(repository) => Ok(Some(repository)),
        Err(e) if matches!(e.code.as_str(),
            "repository_not_initialized" | "inside_another_repository" | "git_not_installed"
        ) => Ok(None),
        Err(e) => Err(e),
    }
}
pub fn inspect_repository(root: &Path) -> ProjectsResult<(bool, Option<String>)> {
    if optional_repository_root(root)?.is_none() {
        return Ok((false, None));
    }
    let head = run(root, &["rev-parse", "--verify", "HEAD"]).ok().map(|s| s.trim().to_string());
    Ok((true, head))
}
pub fn initialize_repository(root: &Path) -> ProjectsResult<bool> {
    if root.join(".git").exists() {
        return Ok(false);
    }
    match bound(root) {
        Err(e) if e.code == "repository_not_initialized" => {}
        Err(e) => return Err(e),
        Ok(_) => return Ok(false),
    }
    run(root, &["init", "--initial-branch", "main"])?;
    exclude_state(root)?;
    let marker = root.join(".git/codevalanche-managed-v1");
    crate::fs::write_atomic(&marker, b"codevalanche-managed-v1\n")?;
    Ok(true)
}
fn exclude_state(root: &Path) -> ProjectsResult<()> {
    let common = run(root, &["rev-parse", "--git-common-dir"])?;
    let common = root.join(common.trim());
    crate::fs::assert_physical_directory(&common)?;
    let info = common.join("info");
    std::fs::create_dir_all(&info)?;
    crate::fs::assert_physical_directory(&info)?;
    let file = info.join("exclude");
    if std::fs::symlink_metadata(&file).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(error(
            "path_through_link",
            "Git exclude file is not a physical file",
        ));
    }
    if let Some(bytes) = excluded_state(std::fs::read(&file), &file)? {
        crate::fs::write_atomic(&file, &bytes)?
    }
    Ok(())
}
/// The exclude file with Codevalanche's two lines added, or `None` when both
/// are already there.
fn excluded_state(read: std::io::Result<Vec<u8>>, file: &Path) -> ProjectsResult<Option<Vec<u8>>> {
    // Only a file that is really absent counts as empty: any other failed read
    // (a file another program holds open, no access) writes nothing, so the
    // owner's own exclude lines are never replaced (F3-V2 F1).
    let mut bytes = match read {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound
            && std::fs::symlink_metadata(file).is_err_and(|m| m.kind() == std::io::ErrorKind::NotFound) => Vec::new(),
        Err(_) => return Err(error("git_exclude_unreadable", "Git exclude file could not be read")),
    };
    let text = String::from_utf8_lossy(&bytes);
    let missing = ["/.creator/", "/.creator-worktrees/"]
        .into_iter()
        .filter(|line| !text.lines().any(|s| s == *line))
        .collect::<Vec<_>>();
    if missing.is_empty() {
        return Ok(None);
    }
    if !bytes.is_empty() && !bytes.ends_with(b"\n") {
        bytes.push(b'\n')
    }
    bytes.extend_from_slice(format!("{}\n", missing.join("\n")).as_bytes());
    Ok(Some(bytes))
}
#[cfg(test)]
mod f3_v2_exclude_tests {
    use super::excluded_state;
    use std::io::{Error, ErrorKind};

    #[test]
    fn n10_f3_v2_an_exclude_file_that_cannot_be_read_is_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("exclude");
        std::fs::write(&file, "secrets/\n").unwrap();
        // As on Windows when another program holds the file open.
        let refused = excluded_state(Err(Error::from(ErrorKind::PermissionDenied)), &file);
        assert!(refused.is_err(), "an unreadable exclude file is not treated as empty: {refused:?}");
    }

    #[test]
    fn n10_f3_v2_not_found_with_a_file_still_there_is_not_empty() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("exclude");
        std::fs::write(&file, "secrets/\n").unwrap();
        assert!(excluded_state(Err(Error::from(ErrorKind::NotFound)), &file).is_err());
    }

    #[test]
    fn n10_f3_v2_a_missing_exclude_file_gets_both_lines() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("exclude");
        let bytes = excluded_state(Err(Error::from(ErrorKind::NotFound)), &file).unwrap().unwrap();
        assert_eq!(bytes, b"/.creator/\n/.creator-worktrees/\n");
    }

    #[test]
    /// RV4 (G3b-poarta): on Windows the ceiling Git is given is the plain
    /// form of the folder, never the verbatim `\\?\` one Git does not match.
    fn n10_g3b_poarta_the_ceiling_is_given_in_the_form_git_reads() {
        assert_eq!(super::ceiling_text(std::path::Path::new(r"\\?\C:\Users\m\Proiect")), r"C:\Users\m\Proiect");
        assert_eq!(super::ceiling_text(std::path::Path::new(r"\\?\UNC\server\share\p")), r"\\server\share\p");
        assert_eq!(super::ceiling_text(std::path::Path::new("/home/m/p")), "/home/m/p");
    }
    #[test]
    fn n10_f3_v2_a_read_exclude_file_keeps_its_lines() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("exclude");
        let bytes = excluded_state(Ok(b"secrets/".to_vec()), &file).unwrap().unwrap();
        assert_eq!(bytes, b"secrets/\n/.creator/\n/.creator-worktrees/\n");
        assert_eq!(excluded_state(Ok(bytes.clone()), &file).unwrap(), None);
    }
}
fn executable_filters(root: &Path) -> bool {
    let names = trusted_executable()
        .and_then(|exe| inspect_config(&exe, root, r"^filter\..*\.(clean|smudge|process)$", CONFIG_READ_TIMEOUT))
        .unwrap_or_default();
    if names.trim().is_empty() {
        return false;
    }
    if run(
        root,
        &[
            "config",
            "--local",
            "--get-regexp",
            r"^filter\..*\.(clean|smudge|process)$",
        ],
    )
    .is_ok_and(|s| !s.trim().is_empty())
    {
        return true;
    }
    let paths = match execute(
        root,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        None,
        false,
    ) {
        Ok(p) => p,
        Err(_) => return true,
    };
    let attrs = match execute(
        root,
        &["check-attr", "-z", "--stdin", "filter"],
        Some(&paths),
        false,
    ) {
        Ok(p) => p,
        Err(_) => return true,
    };
    let text = String::from_utf8_lossy(&attrs);
    let records = text.split('\0').collect::<Vec<_>>();
    records.chunks(3).any(|c| {
        c.len() == 3
            && !["unspecified", "unset", ""].contains(&c[2])
            && names.contains(&format!("filter.{}.", c[2]))
    })
}
fn external_filter_refusal(root: &Path) -> ProjectsError {
    let names = (|| -> ProjectsResult<Vec<String>> {
        let local = run(
            root,
            &[
                "config",
                "--local",
                "--get-regexp",
                r"^filter\..*\.(clean|smudge|process)$",
            ],
        )
        .unwrap_or_default();
        let local = local
            .lines()
            .filter_map(|line| line.split_whitespace().next())
            .map(str::to_owned)
            .collect::<BTreeSet<_>>();
        if !local.is_empty() {
            return Ok(local.into_iter().collect());
        }
        let names = inspect_config(
            &trusted_executable()?,
            root,
            r"^filter\..*\.(clean|smudge|process)$",
            CONFIG_READ_TIMEOUT,
        )?;
        let paths = execute(
            root,
            &[
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ],
            None,
            false,
        )?;
        let attrs = execute(
            root,
            &["check-attr", "-z", "--stdin", "filter"],
            Some(&paths),
            false,
        )?;
        let text = String::from_utf8_lossy(&attrs);
        let records = text.split('\0').collect::<Vec<_>>();
        let active = records
            .chunks(3)
            .filter_map(|c| {
                (c.len() == 3 && !["unspecified", "unset", "set", ""].contains(&c[2])).then(|| c[2])
            })
            .collect::<BTreeSet<_>>();
        Ok(names
            .split('\0')
            .filter_map(|entry| entry.split_once('\n').map(|v| v.0))
            .filter(|name| {
                active
                    .iter()
                    .any(|driver| name.starts_with(&format!("filter.{driver}.")))
            })
            .map(|name| format!("{name}(user-level)"))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect())
    })();
    match names{Ok(names)if !names.is_empty()=>filter_refusal(&names),Ok(_)=>ProjectsError::new(500,"","codevalanche_git_filter_config_inspection_failed:filter configuration changed before refusal"),Err(error)=>ProjectsError::new(500,"",format!("codevalanche_git_filter_config_inspection_failed:{}",error.message))}
}
pub fn commit_initial_files(
    root: &Path,
    message: &str,
    paths: &[String],
) -> ProjectsResult<Option<String>> {
    commit_owned(root, message, paths, true)
}
pub fn commit_snapshot(
    root: &Path,
    message: &str,
    paths: &[String],
) -> ProjectsResult<Option<String>> {
    let common = run(root, &["rev-parse", "--git-common-dir"])?;
    let marker = root.join(common.trim()).join("codevalanche-managed-v1");
    if std::fs::read_to_string(&marker)
        .ok()
        .is_none_or(|s| s.trim() != "codevalanche-managed-v1")
    {
        return Ok(None);
    }
    commit_owned(root, message, paths, false)
}
fn commit_owned(
    root: &Path,
    message: &str,
    paths: &[String],
    _initial: bool,
) -> ProjectsResult<Option<String>> {
    if executable_filters(root) {
        return Ok(None);
    }
    let mut stageable = vec![];
    for p in paths {
        if page_paths::is_private(p) { continue; }
        if root.join(p).exists() || run(root, &["ls-files", "--error-unmatch", "--", p]).is_ok() {
            stageable.push(p.clone())
        }
    }
    if stageable.is_empty() {
        return Ok(None);
    }
    page_paths::assert_index_safe(root)?;
    if run(root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        run(root, &["reset", "--quiet", "HEAD"])?;
    }
    let mut data = stageable.join("\0").into_bytes();
    data.push(0);
    execute(
        root,
        &[
            "add",
            "--all",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        Some(&data),
        false,
    )?;
    let patch = run(root, &["diff", "--cached", "--name-only"])?;
    if patch.trim().is_empty() {
        return Ok(None);
    }
    page_paths::assert_index_safe(root)?;
    run(
        root,
        &[
            "-c",
            "user.name=Codevalanche V2",
            "-c",
            "user.email=codevalanche-v2@local",
            "commit",
            "--no-verify",
            "--no-gpg-sign",
            "-m",
            message,
        ],
    )?;
    Ok(Some(run(root, &["rev-parse", "HEAD"])?.trim().into()))
}
pub fn initialize(_ctx: &ProjectsContext, root: &Path) -> ProjectsResult<bool> {
    initialize_repository(root)
}
pub fn inspect(root: &Path) -> ProjectsResult<(bool, Option<String>)> {
    inspect_repository(root)
}
pub fn initial_commit(
    _ctx: &ProjectsContext,
    root: &Path,
    message: &str,
    paths: &[String],
) -> ProjectsResult<Option<String>> {
    commit_initial_files(root, message, paths)
}
fn path_arg(v: &Value) -> ProjectsResult<String> {
    let p = v.as_str().unwrap_or("").replace('\\', "/");
    if p.trim().is_empty()
        || p.len() > 1024
        || p.starts_with(['-', '/', ':'])
        || p.contains(['\0', '\r', '\n'])
        || p.as_bytes().get(1) == Some(&b':')
        || p.split('/').any(|s| s == "." || s == "..")
    {
        return Err(error(
            "path_invalid",
            "A change path must be repository-relative and must not look like a Git option.",
        ));
    }
    Ok(p)
}
fn totals(root: &Path, cached: bool) -> ProjectsResult<Value> {
    let args = if cached {
        vec!["diff", "--cached", "--numstat", "-z"]
    } else {
        vec!["diff", "--numstat", "-z"]
    };
    numstat(&run(root, &args)?)
}
fn numstat(raw: &str) -> ProjectsResult<Value> {
    let mut records = raw.split('\0').filter(|s| !s.is_empty());
    let mut files = vec![];
    // Keep the first position and the latest record for duplicate paths.
    let mut positions = std::collections::HashMap::new();
    while let Some(record) = records.next() {
        crate::read_scope::check()?;
        let mut split = record.splitn(3, '\t');
        let added = split.next().unwrap_or("");
        let deleted = split.next().unwrap_or("");
        let path = split.next().unwrap_or("");
        let (origin, path) = if path.is_empty() {
            let o = records.next().unwrap_or("");
            (Some(o), records.next().unwrap_or(""))
        } else {
            (None, path)
        };
        let binary = added == "-" || deleted == "-";
        let file = json!({"path":path,"originPath":origin,"added":added.parse::<u64>().ok(),"deleted":deleted.parse::<u64>().ok(),"binary":binary});
        if let Some(&i) = positions.get(path) {
            files[i] = file
        } else {
            positions.insert(path, files.len());
            files.push(file)
        }
    }
    let mut result = json!({
        "files":null,
        "filesChanged":files.len(),
        "linesAdded":files.iter().map(|f| f["added"].as_u64().unwrap_or(0)).sum::<u64>(),
        "linesDeleted":files.iter().map(|f| f["deleted"].as_u64().unwrap_or(0)).sum::<u64>(),
        "binaryFiles":files.iter().filter(|f| f["binary"] == true).count(),
        "renamedFiles":files.iter().filter(|f| !f["originPath"].is_null()).count()
    });
    result["files"] = Value::Array(files);
    Ok(result)
}
pub fn status(root: &Path) -> ProjectsResult<Value> {
    let repository = bound(root)?;
    let StatusEntries {
        head,
        branch,
        detached,
        upstream,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        fingerprint,
    } = status_entries(root)?;
    let patch_fingerprint = |args: &[&str]| {
        execute_index_capture(root, args, None, false, None, Duration::from_secs(30), true)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
    };
    let staged_patch = patch_fingerprint(&["diff", "--cached", "--find-renames", "--binary"])?;
    let unstaged_patch = patch_fingerprint(&["diff", "--find-renames", "--binary"])?;
    let mut identities = vec![];
    for file in &untracked {
        crate::read_scope::check()?;
        let p = file["path"].as_str().unwrap();
        let identity = untracked_identity(root, p);
        crate::read_scope::check()?;
        identities.push(json!([p, identity]));
    }
    let token=sha256(serde_json::to_vec(&json!({"repositoryRoot":repository,"branch":branch,"detached":detached,"headSha":head,"porcelain":serde_json::to_string(&fingerprint).unwrap(),"stagedPatch":staged_patch,"unstagedPatch":unstaged_patch,"untrackedContent":identities})).unwrap());
    let warning = if !run(
        root,
        &["ls-files", "-z", "--", ".creator", ".creator-worktrees"],
    )?
    .is_empty()
    {
        json!({"code":"app_state_already_tracked","cleanupCommand":"git rm -r --cached --ignore-unmatch -- .creator .creator-worktrees"})
    } else {
        Value::Null
    };
    Ok(
        json!({"repositoryRoot":repository,"trackedAppStateWarning":warning,"headSha":head,"branch":branch,"detached":detached,"upstream":upstream,"ahead":ahead,"behind":behind,"staged":staged,"unstaged":unstaged,"untracked":untracked,"statusToken":token,"diffTotals":summary::diff_totals(root)}),
    )
}

/// What one `git status --porcelain=v2` says: the branch line and every
/// changed path. `status` adds the change token (both patches, every
/// untracked file's content), the app-state warning and the line totals --
/// a dozen more Git runs that the Activity poll never reads.
struct StatusEntries {
    head: Option<String>,
    branch: Option<String>,
    detached: bool,
    upstream: Option<String>,
    ahead: Option<u64>,
    behind: Option<u64>,
    staged: Vec<Value>,
    unstaged: Vec<Value>,
    untracked: Vec<Value>,
    fingerprint: Vec<Value>,
}

fn status_entries(root: &Path) -> ProjectsResult<StatusEntries> {
    let raw = run(
        root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
        ],
    )?;
    let mut head = None;
    let mut branch = None;
    let mut detached = false;
    let mut upstream = None;
    let mut ahead = None;
    let mut behind = None;
    let mut staged = vec![];
    let mut unstaged = vec![];
    let mut untracked = vec![];
    let mut fingerprint = vec![];
    let mut records = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(record) = records.next() {
        if let Some(s) = record.strip_prefix("# branch.oid ") {
            if s != "(initial)" {
                head = Some(s.to_string())
            }
            continue;
        }
        if let Some(s) = record.strip_prefix("# branch.head ") {
            if s == "(detached)" {
                detached = true
            } else {
                branch = Some(s.to_string())
            }
            continue;
        }
        if let Some(s) = record.strip_prefix("# branch.upstream ") {
            upstream = Some(s.to_string());
            continue;
        }
        if let Some(s) = record.strip_prefix("# branch.ab ") {
            let a = s.split_whitespace().collect::<Vec<_>>();
            ahead = a
                .first()
                .and_then(|s| s.trim_start_matches('+').parse::<u64>().ok());
            behind = a
                .get(1)
                .and_then(|s| s.trim_start_matches('-').parse::<u64>().ok());
            continue;
        }
        let kind = record.chars().next().unwrap_or(' ');
        if kind == '!' {
            continue;
        }
        if kind == '?' {
            let p = &record[2..];
            untracked
                .push(json!({"path":p,"indexStatus":"?","worktreeStatus":"?","renamedFrom":null}));
            fingerprint.push(json!([
                "untracked",
                p,
                null,
                ".",
                "?",
                null,
                null,
                null,
                null,
                null,
                null,
                null
            ]));
            continue;
        }
        let fields = record
            .splitn(
                if kind == '2' {
                    10
                } else if kind == 'u' {
                    11
                } else {
                    9
                },
                ' ',
            )
            .collect::<Vec<_>>();
        if fields.len() < 9 {
            return Err(error(
                "git_inspection_failed",
                "Git status contained an invalid record.",
            ));
        }
        let xy = fields[1].as_bytes();
        if xy.len() != 2 {
            return Err(error(
                "git_inspection_failed",
                "Git status contained an invalid status.",
            ));
        }
        let p = fields[fields.len() - 1];
        let origin =
            if kind == '2' {
                Some(records.next().ok_or_else(|| {
                    error("git_inspection_failed", "Git rename has no source path.")
                })?)
            } else {
                None
            };
        let x = if xy[0] == b'.' {
            " ".to_string()
        } else {
            (xy[0] as char).to_string()
        };
        let y = if xy[1] == b'.' {
            " ".to_string()
        } else {
            (xy[1] as char).to_string()
        };
        let change = json!({"path":p,"indexStatus":x,"worktreeStatus":y,"renamedFrom":origin});
        if x != " " {
            staged.push(change.clone())
        }
        if y != " " {
            unstaged.push(change)
        }
        if kind == 'u' {
            fingerprint.push(json!([
                "unmerged",
                p,
                null,
                (xy[0] as char).to_string(),
                (xy[1] as char).to_string(),
                null,
                null,
                null,
                null,
                fields[6],
                fields[2],
                [fields[7], fields[8], fields[9]]
            ]));
        } else {
            fingerprint.push(json!([
                if kind == '2' {
                    if xy[0] == b'C' {
                        "copied"
                    } else {
                        "renamed"
                    }
                } else {
                    "ordinary"
                },
                p,
                origin,
                (xy[0] as char).to_string(),
                (xy[1] as char).to_string(),
                fields[6],
                fields[7],
                fields[3],
                fields[4],
                fields[5],
                fields[2],
                null
            ]));
        }
    }
    Ok(StatusEntries {
        head,
        branch,
        detached,
        upstream,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        fingerprint,
    })
}
fn check_token(s: &Value, body: &Value) -> ProjectsResult<()> {
    if body["statusToken"] != s["statusToken"] {
        return Err(error(
            "status_stale",
            "The workspace changed since this view was loaded. Refresh Changes and review again.",
        ));
    }
    Ok(())
}
fn hunks(patch: &str) -> (String, Vec<(String, String, u64, u64)>) {
    let mut prefix = String::new();
    let mut result: Vec<(String, String, u64, u64)> = vec![];
    for line in patch.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            result.push((
                line.trim_end_matches(['\r', '\n']).to_string(),
                line.to_string(),
                0,
                0,
            ))
        } else if let Some(h) = result.last_mut() {
            h.1.push_str(line);
            if line.starts_with('+') {
                h.2 += 1
            }
            if line.starts_with('-') {
                h.3 += 1
            }
        } else {
            prefix.push_str(line)
        }
    }
    (prefix, result)
}
fn diff(root: &Path, path: &str, group: &str, ignore: bool) -> ProjectsResult<String> {
    #[cfg(test)]
    perf_23n_activity_state_tests::DIFF_READS.with(|n| n.set(n.get() + 1));
    bound(root)?;
    let mut args = vec!["diff"];
    if group == "staged" {
        args.push("--cached")
    }
    if ignore {
        args.push("--ignore-space-change")
    }
    if group == "untracked" {
        args.extend(["--no-index", "--binary", "--", "/dev/null", path]);
        return Ok(String::from_utf8_lossy(&execute(root, &args, None, true)?).into_owned());
    }
    args.extend(["--find-renames", "--binary", "--", path]);
    run(root, &args)
}
/// f29: the branch named by `base` and the commit where HEAD left it (`git merge-base`).
fn compare_base(root: &Path, q: &BTreeMap<String, String>) -> ProjectsResult<(String, String)> {
    bound(root)?;
    let base = q.get("base").map(String::as_str).unwrap_or("").trim().to_string();
    if base.is_empty()
        || base.starts_with(['-', '.', '/'])
        || base.contains("..")
        || base.contains("@{")
        || base.chars().any(|c| c <= ' ' || c == '\u{7f}' || "~^:?*[\\".contains(c))
    {
        return Err(ProjectsError::new(400, "compare_base_invalid", "Choose a branch to compare with."));
    }
    let sha = run(root, &["rev-parse", "--verify", "--quiet", &format!("{base}^{{commit}}")])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 40)
        .ok_or_else(|| ProjectsError::new(404, "compare_base_missing", "That branch is no longer in this repository."))?;
    let merge = run(root, &["merge-base", &sha, "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 40)
        .ok_or_else(|| ProjectsError::new(409, "compare_base_unrelated", "This branch and the current one share no history."))?;
    Ok((base, merge))
}
/// f44b: the last 50 commits on HEAD, newest first. A branch with no commit yet has none.
fn history(root: &Path) -> ProjectsResult<Vec<Value>> {
    bound(root)?;
    let Ok(raw) = run(root, &["log", "-n", "50", "-z", "--pretty=format:%H%x1f%cI%x1f%an%x1f%s"]) else {
        return Ok(vec![]);
    };
    Ok(raw
        .split('\0')
        .filter(|record| !record.trim().is_empty())
        .map(|record| {
            let parts = record.trim_start_matches('\n').splitn(4, '\u{1f}').collect::<Vec<_>>();
            json!({"sha":parts.first(),"createdAt":parts.get(1),"author":parts.get(2),"subject":parts.get(3)})
        })
        .collect())
}
/// f44b: a commit named by its full or short hex id, and its first parent (`None` for a root commit).
fn commit_arg(root: &Path, q: &BTreeMap<String, String>) -> ProjectsResult<(String, Option<String>)> {
    bound(root)?;
    let sha = q.get("sha").map(String::as_str).unwrap_or("").trim();
    if sha.len() < 7 || sha.len() > 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ProjectsError::new(400, "commit_invalid", "Choose a commit from the history."));
    }
    let missing = || ProjectsError::new(404, "commit_missing", "That commit is no longer in this repository.");
    let ancestry = run(root, &["rev-list", "--parents", "-n", "1", &format!("{sha}^{{commit}}")]).map_err(|_| missing())?;
    let mut ids = ancestry.split_whitespace();
    let full = ids.next().map(str::to_owned).ok_or_else(missing)?;
    Ok((full, ids.next().map(str::to_owned)))
}
fn committed_paths(root: &Path, sha: &str) -> ProjectsResult<Vec<String>> {
    let ancestry = run(root, &["rev-list", "--parents", "-n", "1", sha])?;
    let mut args = vec!["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z"];
    match ancestry.split_whitespace().nth(1) {
        Some(first_parent) => args.push(first_parent),
        None => args.push("--root"),
    }
    args.extend([sha, "--"]);
    Ok(run(root, &args)?.split('\0').filter(|path| !path.is_empty()).map(str::to_owned).collect())
}

/// Every index entry as `mode sha stage`, keyed by path.
fn index_entries(root: &Path) -> ProjectsResult<BTreeMap<String, String>> {
    Ok(run(root, &["ls-files", "--stage", "-z"])?
        .split('\0')
        .filter_map(|record| record.split_once('\t'))
        .map(|(entry, path)| (path.to_string(), entry.to_string()))
        .collect())
}
/// P1-8: commits exactly the files ticked in Changes.
///
/// 1.1.71 committed the whole index, so a file staged earlier and left
/// unticked went into the commit with the ticked one. Git's own partial commit
/// (`commit --only`) records the on-disk version of each named path and leaves
/// every other index entry exactly as it was, on Git 2.25 and later, through
/// Git's own index lock and HEAD update (the same path as a terminal commit).
/// A ticked untracked file is first made known with `--intent-to-add`, which
/// is undone if the commit does not happen.
fn commit_selected(
    root: &Path,
    status: &Value,
    message: &str,
    selected: &BTreeSet<String>,
) -> ProjectsResult<Value> {
    let entry = |group: &str, p: &str| {
        status[group]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["path"] == p)
            .cloned()
    };
    let mut pathspec = BTreeSet::new();
    let mut untracked = vec![];
    for p in selected {
        let staged = entry("staged", p);
        let unstaged = entry("unstaged", p).is_some();
        let new = entry("untracked", p).is_some();
        if staged.is_none() && !unstaged && !new {
            return Err(error(
                "path_not_changed",
                format!("\"{p}\" has no change in the reviewed status. Refresh Changes and try again."),
            ));
        }
        if staged.is_some() && (unstaged || new) {
            // `--only` takes the file from disk; committing it would silently
            // swap the staged version the person may be looking at.
            return Err(error(
                "selection_ambiguous",
                format!("\"{p}\" has a staged version and a newer edit on disk. Stage or discard the newer edit, then commit it."),
            ));
        }
        if let Some(from) = staged.as_ref().and_then(|s| s["renamedFrom"].as_str()) {
            pathspec.insert(from.to_string());
        }
        if new {
            untracked.push(p.as_str());
        }
        pathspec.insert(p.clone());
    }
    if executable_filters(root) {
        return Err(external_filter_refusal(root));
    }
    let before = index_entries(root)?;
    if !untracked.is_empty() {
        let mut args = vec!["add", "--intent-to-add", "--"];
        args.extend(untracked.iter().copied());
        execute(root, &args, None, false)?;
    }
    let mut data = pathspec
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("\0")
        .into_bytes();
    data.push(0);
    if let Err(failure) = execute(
        root,
        &[
            "-c",
            "user.useConfigOnly=true",
            "commit",
            "--no-verify",
            "--no-gpg-sign",
            "--only",
            "-m",
            message,
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        Some(&data),
        false,
    ) {
        if !untracked.is_empty() {
            let mut args = vec!["rm", "--cached", "--quiet", "-f", "--ignore-unmatch", "--"];
            args.extend(untracked.iter().copied());
            let _ = execute(root, &args, None, false);
        }
        return Err(failure);
    }
    let sha = run(root, &["rev-parse", "HEAD"])?.trim().to_string();
    if status["headSha"] == sha {
        return Err(error("commit_verification_failed","Git reported success but HEAD did not advance. Refresh Changes."));
    }
    let paths = committed_paths(root, &sha)?;
    if paths.iter().cloned().collect::<BTreeSet<_>>() != pathspec {
        return Err(error("commit_verification_failed",format!("Commit {sha} does not match the selected files. Review the repository before continuing.")));
    }
    let after = index_entries(root)?;
    let kept = |index: &BTreeMap<String, String>| {
        index
            .iter()
            .filter(|(p, _)| !pathspec.contains(*p))
            .map(|(p, e)| (p.clone(), e.clone()))
            .collect::<BTreeMap<_, _>>()
    };
    if kept(&before) != kept(&after) {
        return Err(error("commit_verification_failed",format!("Commit {sha} changed staged files that were not selected. Review the repository before continuing.")));
    }
    Ok(json!({"ok":true,"commit":{"sha":sha,"message":message,"committedPaths":paths},"changes":self::status(root)?}))
}
fn mutate_changes(root: &Path, body: &Value) -> ProjectsResult<Value> {
    let action = body["action"].as_str().unwrap_or("");
    if action == "discard" || action == "discard-hunk" {
        if body["confirm"] != true {
            return Err(error(
                "discard_confirmation_required",
                if action == "discard" {
                    "Discarding changes cannot be undone. Confirm the files to discard first."
                } else {
                    "Discarding a hunk cannot be undone. Confirm it first."
                },
            ));
        }
    }
    let status = status(root)?;
    check_token(&status, body)?;
    if action == "commit" {
        let message = body["message"].as_str().unwrap_or("").trim();
        if message.is_empty() {
            return Err(error(
                "commit_message_invalid",
                "Enter a commit message before committing.",
            ));
        }
        if message.len() > 4096 || message.contains('\0') {
            return Err(error(
                "commit_message_invalid",
                "A commit message must be at most 4096 bytes.",
            ));
        }
        // P1-8: the files ticked in Changes, when there are any, are the whole
        // commit. Without a selection the commit stays the staged set.
        let selected = match body["paths"].as_array().filter(|a| !a.is_empty()) {
            Some(list) => Some(
                list.iter()
                    .map(path_arg)
                    .collect::<ProjectsResult<BTreeSet<_>>>()?,
            ),
            None => None,
        };
        if selected.is_none() {
            page_paths::assert_index_safe(root)?;
        }
        if selected.is_none() && status["staged"].as_array().is_none_or(Vec::is_empty) {
            return Err(error(
                "nothing_staged",
                "Stage at least one file before committing.",
            ));
        }
        let mut missing = vec![];
        for key in ["user.name", "user.email"] {
            if effective_scalars(&trusted_executable()?, root, CONFIG_READ_TIMEOUT)?
                .get(key)
                .is_none_or(|s| s.trim().is_empty())
            {
                missing.push(key)
            }
        }
        if !missing.is_empty() {
            return Err(identity_refusal(
                missing.into_iter().map(str::to_owned).collect(),
            ));
        }
        if let Some(selected) = selected {
            return commit_selected(root, &status, message, &selected);
        }
        run(
            root,
            &[
                "-c",
                "user.useConfigOnly=true",
                "commit",
                "--no-verify",
                "--no-gpg-sign",
                "-m",
                message,
            ],
        )?;
        let sha = run(root, &["rev-parse", "HEAD"])?.trim().to_string();
        let paths = committed_paths(root, &sha)?;
        if status["headSha"] == sha {
            return Err(error("commit_verification_failed","Git reported success but HEAD did not advance. The index was left as it was; refresh Changes."));
        }
        let reviewed = status["staged"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|entry| [entry["path"].as_str(), entry["renamedFrom"].as_str()])
            .flatten()
            .collect::<BTreeSet<_>>();
        let committed = paths.iter().map(String::as_str).collect::<BTreeSet<_>>();
        if committed != reviewed {
            return Err(error("commit_verification_failed",format!("Commit {sha} does not match the reviewed staged set. Review the repository before continuing.")));
        }
        return Ok(
            json!({"ok":true,"commit":{"sha":sha,"message":message,"committedPaths":paths},"changes":self::status(root)?}),
        );
    }
    if executable_filters(root) {
        return Err(external_filter_refusal(root));
    }
    if action.ends_with("-hunk") {
        let path = path_arg(&body["path"])?;
        let group = if action == "unstage-hunk" {
            "staged"
        } else {
            "unstaged"
        };
        if body["group"] != group {
            return Err(error(
                "group_invalid",
                if action == "unstage-hunk" {
                    "Only a staged hunk can be unstaged."
                } else {
                    "Only an unstaged hunk can be staged or discarded; an untracked file is staged whole."
                },
            ));
        }
        let raw = diff(root, &path, group, false)?;
        let (prefix, hs) = hunks(&raw);
        if hs.is_empty() || raw.contains("GIT binary patch") {
            return Err(error(
                "hunk_unavailable",
                format!("\"{path}\" has no text hunks to act on."),
            ));
        }
        let index = body["hunkIndex"].as_u64().unwrap_or(u64::MAX) as usize;
        let h = hs
            .get(index)
            .filter(|h| body["hunkHeader"] == h.0)
            .ok_or_else(|| {
                error(
                    "hunk_stale",
                    "That hunk is no longer where the panel saw it. Refresh Changes and try again.",
                )
            })?;
        let patch = format!("{prefix}{}", h.1);
        let args = if action == "stage-hunk" {
            vec!["apply", "--cached", "--whitespace=nowarn"]
        } else if action == "unstage-hunk" {
            vec!["apply", "--cached", "--reverse", "--whitespace=nowarn"]
        } else {
            checked_discard_path(root, &path)?;
            vec!["apply", "--reverse", "--whitespace=nowarn"]
        };
        execute(root, &args, Some(patch.as_bytes()), false)?;
        return Ok(json!({"ok":true,"changes":self::status(root)?}));
    }
    let paths = body["paths"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            error(
                "paths_required",
                "Select at least one file before staging or unstaging.",
            )
        })?
        .iter()
        .map(path_arg)
        .collect::<ProjectsResult<Vec<_>>>()?;
    let paths = paths
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let eligible = |p: &str, group: &str| {
        status[group]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["path"] == p)
    };
    for p in &paths {
        if if action == "unstage" {
            !eligible(p, "staged")
        } else {
            !eligible(p, "unstaged") && !eligible(p, "untracked")
        } {
            return Err(error(
                "path_not_changed",
                format!(
                    "\"{p}\" {} in the reviewed status. Refresh Changes and try again.",
                    if action == "unstage" {
                        "is not staged"
                    } else if action == "stage" {
                        "has no working-tree change to stage"
                    } else {
                        "has no working-tree change to discard"
                    }
                ),
            ));
        }
    }
    let mut data = paths.join("\0").into_bytes();
    data.push(0);
    match action {
        "stage" => {
            execute(
                root,
                &["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
                Some(&data),
                false,
            )?;
        }
        "unstage" => {
            if status["headSha"].is_null() {
                return Err(error("unborn_head","This repository has no commit yet, so there is no committed state to restore the index to."));
            }
            execute(
                root,
                &[
                    "reset",
                    "--quiet",
                    "HEAD",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                Some(&data),
                false,
            )?;
        }
        "discard" => {
            for p in &paths {
                checked_discard_path(root, p)?;
            }
            let mut reviewed = BTreeMap::new();
            for p in &paths {
                if eligible(p, "untracked") {
                    let identity=untracked_identity(root,p).ok_or_else(||error("path_check_failed",format!("\"{p}\" could not be verified as a stable file or link. Nothing at this path was discarded.")))?;
                    reviewed.insert(p.clone(), identity);
                }
            }
            check_token(&self::status(root)?, body)?;
            let tracked = paths
                .iter()
                .filter(|p| eligible(p, "unstaged"))
                .map(String::as_str)
                .collect::<Vec<_>>();
            if !tracked.is_empty() {
                let mut args = vec!["diff", "--binary", "--"];
                args.extend(tracked);
                let patch = execute(root, &args, None, false)?;
                if !patch.is_empty() {
                    execute(
                        root,
                        &["apply", "--reverse", "--whitespace=nowarn"],
                        Some(&patch),
                        false,
                    )?;
                }
            }
            for p in &paths {
                if eligible(p, "untracked") {
                    let target = checked_discard_path(root, p)?;
                    if untracked_identity(root, p).as_ref() != reviewed.get(p) {
                        return Err(error("status_stale",format!("\"{p}\" changed after review. Review Changes again before discarding it.")));
                    }
                    std::fs::remove_file(target)?;
                }
            }
        }
        _ => {
            return Err(error(
                "action_invalid",
                "A Git request must name a supported action.",
            ))
        }
    }
    Ok(json!({"ok":true,"changes":self::status(root)?}))
}
/// These existing route operations belong to the native GitHub/AI owners.
pub fn requires_external_owner(method: &str, q: &BTreeMap<String, String>, body: &Value) -> bool {
    method == "GET" && q.get("view").map(String::as_str) == Some("pull-request")
        || method == "POST" && body["action"] == "suggest-commit-message"
}
pub fn handle(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    _tail: &str,
    q: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    handle_with_settings(ctx, m, method, q, body, None)
}

pub(crate) fn handle_with_settings(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    q: &BTreeMap<String, String>,
    body: &Value,
    store: Option<&codevalanche_settings_domain::SettingsStore>,
) -> ProjectsResult<Value> {
    validation::validate(method, q, body)?;
    if requires_external_owner(method, q, body) {
        return Err(ProjectsError::new(
            503,
            "git_external_owner_unavailable",
            "This Git operation requires its native GitHub or AI owner.",
        ));
    }
    let root = ctx.root(m)?;
    let read_settings = || match store {
        Some(store) => settings_owner::settings_from_store(ctx, m, store),
        None => settings(ctx, m),
    };
    if method == "POST" {
        validation::check_target(m, &root, body)?;
    }
    let with_scope = |reply| validation::with_scope(m, reply);
    if method == "GET" {
        return match q.get("view").map(String::as_str) {
            Some("changes") => Ok(with_scope(json!({"ok":true,"changes":status(&root)?}))),
            Some("changes-count") => Ok(json!({"ok":true,"changedFileCount":summary::changed_file_count(&root)?})),
            Some("branches") => Ok(json!({"ok":true,"branches":branches(&root)?})),
            Some("settings") => Ok(json!({"ok":true,"settings":read_settings()?})),
            Some("activity-git") => Ok(with_scope(json!({"ok":true,"state":activity_state(&root)?}))),
            Some("activity") => Ok(json!({"ok":true,"activity":summary::activity(ctx,&root)?})),
            // f29 (pas 2, lot 5): what this branch changed since it left a chosen branch.
            Some("branch-compare") => {
                let (base, merge) = compare_base(&root, q)?;
                let mut files = numstat(&run(&root, &["diff", "--numstat", "-z", "--find-renames", &merge, "--"])?)?;
                files["base"] = json!(base);
                files["mergeBase"] = json!(merge);
                Ok(json!({"ok":true,"compare":files}))
            }
            Some("branch-diff") => {
                let (_, merge) = compare_base(&root, q)?;
                let path = path_arg(&json!(q.get("path").map(String::as_str).unwrap_or("")))?;
                let patch = run(&root, &["diff", "--find-renames", "--binary", &merge, "--", &path])?;
                let binary = patch.contains("GIT binary patch") || patch.contains("Binary files ");
                Ok(json!({"ok":true,"diff":{"patch":patch,"binary":binary}}))
            }
            // f44b (pas 2, noaptea 20n): the History tab, "diff by commit".
            Some("history") => Ok(json!({"ok":true,"history":history(&root)?})),
            Some("commit-files") => {
                let (sha, parent) = commit_arg(&root, q)?;
                let raw = match &parent {
                    Some(parent) => run(&root, &["diff", "--numstat", "-z", "--find-renames", parent, &sha, "--"])?,
                    None => run(&root, &["diff-tree", "--root", "-r", "--no-commit-id", "--numstat", "-z", "--find-renames", &sha, "--"])?,
                };
                let mut files = numstat(&raw)?;
                files["sha"] = json!(sha);
                Ok(json!({"ok":true,"commit":files}))
            }
            Some("commit-diff") => {
                let (sha, parent) = commit_arg(&root, q)?;
                let path = path_arg(&json!(q.get("path").map(String::as_str).unwrap_or("")))?;
                let patch = match &parent {
                    Some(parent) => run(&root, &["diff", "--find-renames", "--binary", parent, &sha, "--", &path])?,
                    None => run(&root, &["diff-tree", "--root", "-r", "--no-commit-id", "-p", "--find-renames", "--binary", &sha, "--", &path])?,
                };
                let binary = patch.contains("GIT binary patch") || patch.contains("Binary files ");
                Ok(json!({"ok":true,"diff":{"patch":patch,"binary":binary}}))
            }
            Some("diff") => {
                let group = q.get("group").map(String::as_str).unwrap_or("");
                if !["staged", "unstaged", "untracked"].contains(&group) {
                    return Err(ProjectsError::new(
                        400,
                        "group_invalid",
                        "A diff request must name the staged, unstaged, or untracked group.",
                    ));
                }
                let path = path_arg(&json!(q.get("path").map(String::as_str).unwrap_or("")))?;
                let ws = crate::compare::whitespace(ctx, q);
                let ignore = ws["ignoreWhitespace"] == true;
                let patch = diff(&root, &path, group, ignore)?;
                crate::read_scope::check()?;
                // A raw display already is the exact patch for hunk numbering.
                // Only a whitespace-filtered view needs a second version.
                let unfiltered;
                let raw = match (group, ignore) {
                    ("untracked", _) => "",
                    (_, false) => patch.as_str(),
                    (_, true) => {
                        unfiltered = diff(&root, &path, group, false)?;
                        unfiltered.as_str()
                    }
                };
                let (_, hs) = hunks(raw);
                let binary = raw.contains("GIT binary patch") || raw.contains("Binary files ");
                let control = json!({"label":"Ignore whitespace","pressed":ws["ignoreWhitespace"],"nextOverrideParam":if ws["ignoreWhitespace"]==true{"0"}else{"1"},"overrideNotice":if ws["source"]=="override"{Some(format!("{} whitespace for this diff only. The saved default stays {}.",if ws["ignoreWhitespace"]==true{"Ignoring"}else{"Showing"},if ws["persistedDefault"]==true{"on"}else{"off"}))}else{None}});
                let mut result = json!({"ok":true,"diff":{"patch":null,"whitespace":ws,"whitespaceControl":control,"binary":binary,"hunks":hs.iter().enumerate().map(|(i,h)|json!({"index":i,"header":h.0,"added":h.2,"deleted":h.3})).collect::<Vec<_>>()}});
                result["diff"]["patch"] = Value::String(patch);
                Ok(result)
            }
            _ => Ok(
                json!({"ok":true,"git":{"initialized":m["gitInitialized"].as_bool().unwrap_or(false),"latestCommitSha":m["latestCommitSha"],"commits":if m["gitInitialized"]==true{commits(&root)}else{vec![]}}}),
            ),
        };
    }
    if method != "POST" {
        return Err(ProjectsError::new(
            405,
            "method_not_allowed",
            "Method not allowed",
        ));
    }
    if body["surface"] == "git_settings" {
        return settings_owner::write_settings(ctx, m, &body["patch"], read_settings);
    }
    if body["surface"] == "activity_git" {
        let _guard = crate::files::MutationGuard::for_git_activity(ctx, m)?;
        return mutate_activity(&root, body, &read_settings).map(with_scope);
    }
    if !body["surface"].is_null() {
        return Err(ProjectsError::new(
            400,
            "surface_invalid",
            "A Git mutation must name a supported Codevalanche surface.",
        ));
    }
    if body["action"] == "worktree-create" {
        return create_owned_worktree(&root, &root, body, None, read_settings);
    }
    if body["action"] == "worktree-remove" {
        return remove_worktree(&root, &root, body);
    }
    let index_only = match body["action"].as_str() {
        Some("stage" | "unstage" | "stage-hunk" | "unstage-hunk") => !scoped_to_agent_copy(m),
        Some("discard" | "discard-hunk" | "commit") => false,
        _ => return Err(ProjectsError::new(400,"action_invalid","A Git request must name the stage, unstage, discard, stage-hunk, unstage-hunk, discard-hunk, commit, suggest-commit-message, worktree-create or worktree-remove action.")),
    };
    // Keep both status reads and the index write under the same Git writer.
    // A draft in a different project can proceed throughout.
    let _guard = if index_only {
        crate::files::MutationGuard::for_git_activity(ctx, m)?
    } else {
        crate::files::mutation_lock()
    };
    mutate_changes(&root, body).map(with_scope)
}
fn commits(root: &Path) -> Vec<Value> {
    run(
        root,
        &["log", "-n", "12", "--pretty=format:%H%x09%cI%x09%s"],
    )
    .map(|s| {
        s.lines()
            .map(|line| {
                let parts = line.splitn(3, '\t').collect::<Vec<_>>();
                json!({"sha":parts.first(),"createdAt":parts.get(1),"message":parts.get(2)})
            })
            .collect()
    })
    .unwrap_or_default()
}
fn branches(root: &Path) -> ProjectsResult<Value> {
    bound(root)?;
    let raw = run(root, &["worktree", "list", "--porcelain", "-z"])?;
    let mut worktrees = vec![];
    let mut current = Value::Null;
    for record in raw.split('\0') {
        if let Some(p) = record.strip_prefix("worktree ") {
            if !current.is_null() {
                worktrees.push(current)
            }
            current = json!({"path":p,"headOid":null,"branch":null,"detached":false,"bare":false,"locked":null,"prunable":null});
        } else if let Some(oid) = record.strip_prefix("HEAD ") {
            current["headOid"] = json!(oid)
        } else if let Some(branch) = record.strip_prefix("branch ") {
            current["branch"] = json!(branch)
        } else if record == "detached" {
            current["detached"] = json!(true)
        } else if record == "bare" {
            current["bare"] = json!(true)
        } else if record.starts_with("locked") {
            current["locked"] = json!({"locked":true,"reason":record.strip_prefix("locked ")})
        } else if record.starts_with("prunable") {
            current["prunable"] = json!({"prunable":true,"reason":record.strip_prefix("prunable ")})
        }
    }
    if !current.is_null() {
        worktrees.push(current)
    }
    let raw=run(root,&["for-each-ref","--format=%(refname)%09%(objectname)%09%(objecttype)%09%(upstream:short)%09%(HEAD)%09%(committerdate:iso-strict)%09%(subject)","refs/heads","refs/remotes","refs/tags"])?;
    let mut locals = vec![];
    let mut remotes = vec![];
    let mut tags = vec![];
    for line in raw.lines().filter(|s| !s.is_empty()) {
        let f = line.splitn(7, '\t').collect::<Vec<_>>();
        if f.len() != 7 {
            return Err(error(
                "git_inspection_failed",
                "Git ref capture contained an invalid record.",
            ));
        }
        let (scope, short) = if let Some(s) = f[0].strip_prefix("refs/heads/") {
            ("local", s)
        } else if let Some(s) = f[0].strip_prefix("refs/remotes/") {
            ("remote", s)
        } else if let Some(s) = f[0].strip_prefix("refs/tags/") {
            ("tag", s)
        } else {
            ("other", f[0])
        };
        let mut value = json!({"refName":f[0],"shortName":short,"scope":scope,"objectName":f[1],"objectType":f[2],"upstream":if f[3].is_empty(){None}else{Some(f[3])},"isHead":f[4].trim()=="*","committerDateIso":if f[5].is_empty(){None}else{Some(f[5])},"subject":f[6]});
        match scope {
            "local" => {
                value["checkedOutInWorktree"] = worktrees
                    .iter()
                    .find(|w| w["branch"] == f[0])
                    .map(|w| w["path"].clone())
                    .unwrap_or(Value::Null);
                locals.push(value)
            }
            "remote" => remotes.push(value),
            "tag" => tags.push(value),
            _ => {}
        }
    }
    Ok(json!({"branches":locals,"remoteBranches":remotes,"tags":tags,"worktrees":worktrees}))
}
fn default_settings() -> Value {
    json!({"branchPrefix":"","pullRequestMergeMethod":"merge","forcePushWithLease":false,"createDraftPullRequests":true,"watchAndFixPullRequests":false,"autoMergeWhenReady":false,"watchInstructions":"","commitInstructions":"","pullRequestInstructions":""})
}
fn instructions(v: &Value) -> String {
    String::from_utf16_lossy(
        &v.as_str()
            .unwrap_or("")
            .replace('\0', "")
            .encode_utf16()
            .take(4000)
            .collect::<Vec<_>>(),
    )
}
fn normalize_overrides(raw: &Value) -> Value {
    let mut result = json!({});
    let defaults = default_settings();
    for (k, d) in defaults.as_object().unwrap() {
        let Some(v) = raw.get(k).filter(|v| !v.is_null()) else {
            continue;
        };
        if k == "branchPrefix" {
            if let Some(s) = v.as_str() {
                result[k] = json!(normalize_prefix(s));
            }
        } else if k == "pullRequestMergeMethod" {
            if v.as_str()
                .is_some_and(|s| ["merge", "squash", "rebase"].contains(&s))
            {
                result[k] = v.clone();
            }
        } else if d.is_boolean() {
            if v.is_boolean() {
                result[k] = v.clone();
            }
        } else if v.is_string() {
            result[k] = json!(instructions(v));
        }
    }
    result
}
fn valid_override(defaults: &Value, key: &str, value: &Value) -> bool {
    if key == "reviewDelivery" {
        return true;
    }
    let Some(default) = defaults.get(key) else {
        return false;
    };
    if default.is_boolean() {
        return value.is_boolean();
    }
    // Zod's string limits are in code points.
    value.as_str().is_some_and(|text| match key {
        "pullRequestMergeMethod" => ["merge", "squash", "rebase"].contains(&text),
        "branchPrefix" => text.chars().count() <= 64,
        _ => text.chars().count() <= 4000,
    })
}

pub(crate) fn valid_overrides(raw: &Value) -> bool {
    let Some(overrides) = raw.as_object() else {
        return false;
    };
    let defaults = default_settings();
    overrides.iter().all(|(key, value)| valid_override(&defaults, key, value))
}

fn recover_workspace_overrides(raw: &Value) -> Value {
    if valid_overrides(raw) {
        return normalize_overrides(raw);
    }
    let defaults = default_settings();
    let mut overrides = raw.as_object().cloned().unwrap_or_default();
    overrides.retain(|key, value| valid_override(&defaults, key, value));
    normalize_overrides(&Value::Object(overrides))
}

fn normalize_prefix(s: &str) -> String {
    let s = s.trim();
    if s.is_empty()
        || s.encode_utf16().count() > 64
        || s.starts_with(['-', '/'])
        || s.contains("..")
        || s.contains("//")
        || s.contains("@{")
        || s.ends_with(".lock")
        || s.chars()
            .any(|c| c <= ' ' || c == '\u{7f}' || "~^:?*[\\".contains(c))
        || s.split('/')
            .any(|s| s.starts_with('.') || s.ends_with(".lock"))
    {
        String::new()
    } else {
        s.into()
    }
}
fn prefixed(prefix: &str, name: &str) -> String {
    let name = name.trim();
    let prefix = normalize_prefix(prefix);
    if prefix.is_empty() || name.is_empty() {
        return name.into();
    }
    let full = format!("{}/", prefix.trim_end_matches('/'));
    if name.starts_with(&full) {
        name.into()
    } else {
        format!("{full}{}", name.trim_start_matches('/'))
    }
}
/// The Activity panel's Git line, read every 5 s while the panel is open.
///
/// It reads only `status_entries` (one `git status`), not `status`, whose
/// change token diffs both sides with `--binary` and hashes every untracked
/// file: 1.8 s of the 2.8 s this took on a large repository (perf-23n). The
/// status and the branch reads are independent read-only Git runs
/// (`GIT_OPTIONAL_LOCKS=0`, so `status` takes no index lock), so they run at
/// the same time; errors still surface in the order they did before.
fn activity_state(root: &Path) -> ProjectsResult<Value> {
    let Some(repository) = optional_repository_root(root)? else {
        return Ok(
            json!({"initialized":false,"repositoryRoot":null,"headSha":null,"currentBranch":null,"detached":false,"upstream":null,"ahead":0,"behind":0,"staged":0,"unstaged":0,"untracked":0,"conflicted":0,"dirty":false,"defaultBranch":null,"remotes":[],"branches":[]}),
        );
    };
    let (s, refs) = std::thread::scope(|scope| {
        let refs = scope.spawn(crate::read_scope::child(|| -> ProjectsResult<(Value, Vec<String>, Option<String>)> {
            let models = branches(root)?;
            let remotes = run(root, &["remote"])?
                .lines()
                .map(str::to_string)
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>();
            let tracked = models["branches"].as_array().into_iter().flatten()
                .find(|b| b["isHead"] == true).and_then(|b| b["upstream"].as_str())
                .and_then(|s| s.split_once('/')).map(|(r, _)| r);
            let mut remote_default = None;
            for remote in remotes.iter().filter(|r| match tracked {
                Some(name) => r.as_str() == name,
                None => r.as_str() == "origin" || !remotes.iter().any(|s| s == "origin"),
            })
            {
                if let Ok(s) = run(
                    root,
                    &[
                        "symbolic-ref",
                        "--quiet",
                        "--short",
                        &format!("refs/remotes/{remote}/HEAD"),
                    ],
                ) {
                    remote_default = Some(
                        s.trim()
                            .trim_start_matches(&format!("{remote}/"))
                            .to_string(),
                    );
                    break;
                }
            }
            Ok((models, remotes, remote_default))
        }));
        let s = status_entries(root);
        let refs = refs.join().unwrap_or_else(|_| {
            Err(error("git_inspection_failed", "Reading the Git branches stopped unexpectedly."))
        });
        (s, refs)
    });
    let s = s?;
    let (models, remotes, mut default) = refs?;
    let mut branch_list = vec![];
    for b in models["branches"].as_array().unwrap() {
        branch_list.push(json!({"name":b["shortName"],"kind":"local","current":b["isHead"],"upstream":b["upstream"],"worktreePath":b["checkedOutInWorktree"].as_str().map(|p|if cfg!(windows){p.replace('/',"\\")}else{p.to_string()})}));
    }
    for b in models["remoteBranches"].as_array().unwrap() {
        if !b["shortName"].as_str().unwrap_or("").ends_with("/HEAD") {
            branch_list.push(json!({"name":b["shortName"],"kind":"remote","current":false,"upstream":null,"worktreePath":null}));
        }
    }
    branch_list.sort_by(|a, b| {
        b["current"]
            .as_bool()
            .cmp(&a["current"].as_bool())
            .then_with(|| {
                crate::recovery::locale_compare(
                    a["name"].as_str().unwrap_or(""),
                    b["name"].as_str().unwrap_or(""),
                )
            })
    });
    if default.is_none() {
        for name in ["main", "master"] {
            if branch_list
                .iter()
                .any(|b| b["name"] == name && b["kind"] == "local")
            {
                default = Some(name.into());
                break;
            }
        }
    }
    let staged = s.staged.len();
    let unstaged = s.unstaged.len();
    let untracked = s.untracked.len();
    let conflicted = s
        .staged
        .iter()
        .filter(|v| {
            v["indexStatus"].as_str().is_some_and(|s| s == "U")
                || v["worktreeStatus"] == "U"
                || v["indexStatus"] == v["worktreeStatus"]
                    && v["indexStatus"]
                        .as_str()
                        .is_some_and(|s| ["A", "D"].contains(&s))
        })
        .count();
    Ok(
        json!({"initialized":true,"repositoryRoot":repository,"headSha":s.head,"currentBranch":s.branch,"detached":s.detached,"upstream":s.upstream,"ahead":s.ahead.unwrap_or(0),"behind":s.behind.unwrap_or(0),"staged":staged,"unstaged":unstaged,"untracked":untracked,"conflicted":conflicted,"dirty":staged+unstaged+untracked+conflicted>0,"defaultBranch":default,"remotes":remotes,"branches":branch_list}),
    )
}
fn named(s: &str) -> bool {
    !s.trim().is_empty() && !s.starts_with('-') && !s.contains(['\0', '\r', '\n'])
}
fn mutate_activity(
    root: &Path,
    body: &Value,
    read_settings: &impl Fn() -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let action = body["action"].as_str().unwrap_or("");
    let mut state = activity_state(root)?;
    validation::check_reviewed_branch(&state, body)?;
    let mut progress = vec![
        json!({"phase":"validating","message":"Validating repository and requested Git action."}),
    ];
    let mut created = Value::Null;
    let mut receipt = Value::Null;
    let fail = |code: &str, message: String, state: &Value, progress: &Vec<Value>| {
        let result = json!({"ok":false,"code":code,"message":message,"state":state,"progress":progress,"detail":null,"failure":null,"push":null,"createdBranch":null});
        json!({"ok":false,"result":result})
    };
    if action == "init" {
        if state["initialized"] == true {
            return Ok(fail(
                "repository_already_initialized",
                "This workspace is already a Git repository.".into(),
                &state,
                &progress,
            ));
        }
        let branch = body["defaultBranch"].as_str().unwrap_or("main");
        if !named(branch) || run(root, &["check-ref-format", "--branch", branch]).is_err() {
            return Ok(fail(
                "invalid_branch_name",
                "Enter a valid branch name.".into(),
                &state,
                &progress,
            ));
        }
        progress.push(json!({"phase":"initializing","message":format!("Initializing {branch}.")}));
        run(root, &["init", "--initial-branch", branch])?;
        exclude_state(root)?;
    } else {
        if state["initialized"] != true {
            return Ok(fail(
                "repository_not_initialized",
                "Initialize Git before running this action.".into(),
                &state,
                &progress,
            ));
        }
        match action {
            "create_branch" => {
                let raw = body["name"].as_str().unwrap_or("").trim();
                let prefix = read_settings()?["effective"]["branchPrefix"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();
                let branch = if body["applyPrefix"] == false || prefix.is_empty() {
                    raw.into()
                } else {
                    prefixed(&prefix, raw)
                };
                if !named(&branch) || run(root, &["check-ref-format", "--branch", &branch]).is_err()
                {
                    return Ok(fail(
                        "invalid_branch_name",
                        "Enter a valid branch name.".into(),
                        &state,
                        &progress,
                    ));
                }
                if state["branches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|b| b["name"] == branch && b["kind"] == "local")
                {
                    return Ok(fail(
                        "branch_already_exists",
                        format!("Branch {branch} already exists."),
                        &state,
                        &progress,
                    ));
                }
                progress.push(
                    json!({"phase":"creating_branch","message":format!("Creating {branch}.")}),
                );
                if executable_filters(root) {
                    return Ok(fail(
                        "git_external_filter_blocked",
                        "Git executable filters are not supported for this operation.".into(),
                        &state,
                        &progress,
                    ));
                }
                if body["checkout"] == false {
                    run(root, &["branch", &branch])?;
                } else {
                    run(root, &["switch", "-c", &branch])?;
                }
                created = json!(branch)
            }
            "checkout_branch" => {
                let branch = body["name"].as_str().unwrap_or("");
                if !named(branch) {
                    return Ok(fail(
                        "invalid_branch_name",
                        "Enter a valid branch name.".into(),
                        &state,
                        &progress,
                    ));
                }
                if state["dirty"] == true {
                    return Ok(fail(
                        "dirty_worktree",
                        "Commit or discard local changes before switching branches.".into(),
                        &state,
                        &progress,
                    ));
                }
                if !state["branches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|b| b["name"] == branch && b["kind"] == "local")
                {
                    return Ok(fail(
                        "branch_not_found",
                        format!("Branch {branch} was not found."),
                        &state,
                        &progress,
                    ));
                }
                progress.push(
                    json!({"phase":"checking_out","message":format!("Checking out {branch}.")}),
                );
                if executable_filters(root) {
                    return Ok(fail(
                        "git_external_filter_blocked",
                        "Git executable filters are not supported for this operation.".into(),
                        &state,
                        &progress,
                    ));
                }
                run(root, &["switch", branch])?;
            }
            "commit" | "fetch" | "pull" | "push" | "commit_and_push" => {
                match remote_activity(root, body, action, &mut state, &mut progress, &mut receipt, read_settings) {
                    Ok(None) => {}
                    Ok(Some((code, message, failure))) => {
                        return Ok(failed(code, message, &state, &progress, Value::Null, failure, &receipt))
                    }
                    Err(e)
                        if action != "commit"
                            && ["git_command_failed", "git_timed_out"].contains(&e.code.as_str()) =>
                    {
                        let words = crate::git_plain_words::describe(&e.message, e.code == "git_timed_out");
                        return Ok(failed(
                            "git_command_failed",
                            words.message,
                            &state,
                            &progress,
                            json!(words.detail),
                            json!(words.code),
                            &receipt,
                        ));
                    }
                    Err(e) => return Err(e),
                }
            }
            _ => {
                return Err(ProjectsError::new(
                    400,
                    "activity_git_intent_invalid",
                    "A supported Activity Git action is required.",
                ))
            }
        }
    }
    progress.push(json!({"phase":"refreshing","message":"Refreshing repository state."}));
    state = activity_state(root)?;
    progress.push(json!({"phase":"complete","message":"Git action completed."}));
    Ok(
        json!({"ok":true,"result":{"ok":true,"code":"complete","message":"Git action completed.","state":state,"progress":progress,"detail":null,"failure":null,"push":receipt,"createdBranch":created}}),
    )
}
/// The Activity Git refusal shape with every field Node's `fail` carries.
fn failed(
    code: &str,
    message: String,
    state: &Value,
    progress: &[Value],
    detail: Value,
    failure: Value,
    receipt: &Value,
) -> Value {
    json!({"ok":false,"result":{"ok":false,"code":code,"message":message,"state":state,"progress":progress,"detail":detail,"failure":failure,"push":receipt,"createdBranch":null}})
}
type Refusal = Option<(&'static str, String, Value)>;
fn refuse(code: &'static str, message: impl Into<String>) -> ProjectsResult<Refusal> {
    Ok(Some((code, message.into(), Value::Null)))
}
/// Commit, fetch, pull, push and commit-and-push (`workspaceActivityGit.ts`).
/// `Ok(Some(..))` is a refusal answered with the current state; an `Err` of a
/// Git command is read in plain words by the caller.
fn remote_activity(
    root: &Path,
    body: &Value,
    action: &str,
    state: &mut Value,
    progress: &mut Vec<Value>,
    receipt: &mut Value,
    read_settings: &impl Fn() -> ProjectsResult<Value>,
) -> ProjectsResult<Refusal> {
    if state["detached"] == true && action != "fetch" {
        return refuse(
            "detached_head",
            "Check out a branch before committing, pulling, or pushing.",
        );
    }
    if action != "fetch" {
        if let Some(default) = state["defaultBranch"].as_str() {
            let publishes_default = matches!(action, "push" | "commit_and_push")
                && resolve_remote(body, state).is_ok_and(|r| tracked_branch(state, &r) == Some(default));
            if (state["currentBranch"].as_str() == Some(default) || publishes_default)
                && body["confirmDefaultBranch"] != true {
                return refuse(
                    "default_branch_confirmation_required",
                    format!("Confirm this action on the default branch ({default})."),
                );
            }
        }
    }
    match action {
        "commit" => commit_all(root, body, progress),
        "fetch" => {
            let remote = match resolve_remote(body, state) {
                Ok(r) => r,
                Err(refusal) => return Ok(Some(refusal)),
            };
            progress.push(json!({"phase":"fetching","message":format!("Fetching {remote}.")}));
            run_with_timeout(root, &["fetch", &remote], Duration::from_secs(120))?;
            Ok(None)
        }
        "pull" => {
            if state["dirty"] == true {
                return refuse("dirty_worktree", "Commit or discard local changes before pulling.");
            }
            let remote = match resolve_remote(body, state) {
                Ok(r) => r,
                Err(refusal) => return Ok(Some(refusal)),
            };
            if executable_filters(root) {
                return refuse(
                    "git_external_filter_blocked",
                    "Git executable filters are not supported for this operation.",
                );
            }
            progress.push(json!({"phase":"pulling","message":format!("Pulling {remote} with fast-forward only.")}));
            // A local branch can track a differently named remote branch.
            // Use the upstream only for the chosen remote. Never merge divergence.
            let branch = tracked_branch(state, &remote)
                .unwrap_or_else(|| state["currentBranch"].as_str().unwrap_or(""));
            run_with_timeout(root, &["pull", "--ff-only", "--", &remote, branch], Duration::from_secs(120))?;
            Ok(None)
        }
        "push" => push_current_branch(root, body, state, progress, receipt, read_settings),
        _ => {
            // Don't stage or commit anything if the chosen destination is invalid.
            if let Err(refusal) = resolve_remote(body, state) {
                return Ok(Some(refusal));
            }
            if let Some(refusal) = commit_all(root, body, progress)? {
                return Ok(Some(refusal));
            }
            *state = activity_state(root)?;
            push_current_branch(root, body, state, progress, receipt, read_settings)
        }
    }
}
fn commit_all(root: &Path, body: &Value, progress: &mut Vec<Value>) -> ProjectsResult<Refusal> {
    let message = body["message"].as_str().unwrap_or("").trim();
    if message.is_empty() || message.encode_utf16().count() > 1000 || message.contains(['\0', '\r']) {
        return refuse(
            "invalid_commit_message",
            "Enter a commit message between 1 and 1,000 characters.",
        );
    }
    if executable_filters(root) {
        return refuse(
            "git_external_filter_blocked",
            "Git executable filters are not supported for this operation.",
        );
    }
    progress.push(json!({"phase":"committing","message":"Staging workspace changes and creating a commit."}));
    page_paths::assert_index_safe(root)?;
    exclude_state(root)?;
    run(root, &["add", "-A"])?;
    if run(root, &["diff", "--cached", "--name-only"])?.trim().is_empty() {
        return refuse("no_changes", "There are no changes to commit.");
    }
    page_paths::assert_index_safe(root)?;
    run(
        root,
        &["-c", "user.useConfigOnly=true", "commit", "--no-verify", "--no-gpg-sign", "-m", message],
    )?;
    Ok(None)
}
/// `resolveRemoteName`: the requested remote, else the upstream's, else
/// `origin`, else the first; it must be a configured named remote.
fn resolve_remote(body: &Value, state: &Value) -> Result<String, (&'static str, String, Value)> {
    let remotes: Vec<&str> = state["remotes"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let requested = body["remote"].as_str().filter(|s| !s.is_empty());
    let upstream = state["upstream"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|u| u.split('/').next().unwrap_or(""))
        .filter(|s| !s.is_empty());
    let fallback = if remotes.contains(&"origin") { Some("origin") } else { remotes.first().copied() };
    let remote = requested.or(upstream).or(fallback).unwrap_or("").trim().to_string();
    let named = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").unwrap();
    if remote.is_empty() || !named.is_match(&remote) || !remotes.contains(&remote.as_str()) {
        return Err((
            "invalid_remote_name",
            "Choose a configured named remote.".into(),
            Value::Null,
        ));
    }
    Ok(remote)
}
fn tracked_branch<'a>(state: &'a Value, remote: &str) -> Option<&'a str> {
    let (name, branch) = state["upstream"].as_str()?.split_once('/')?;
    (name == remote && !branch.is_empty() && !branch.starts_with('-')).then_some(branch)
}

fn push_current_branch(
    root: &Path,
    body: &Value,
    state: &Value,
    progress: &mut Vec<Value>,
    receipt: &mut Value,
    read_settings: &impl Fn() -> ProjectsResult<Value>,
) -> ProjectsResult<Refusal> {
    let remote = match resolve_remote(body, state) {
        Ok(r) => r,
        Err(refusal) => return Ok(Some(refusal)),
    };
    let Some(branch) = state["currentBranch"].as_str().filter(|s| !s.is_empty()).map(str::to_string) else {
        return refuse("detached_head", "Check out a branch before pushing.");
    };
    let local = branch;
    let branch = tracked_branch(state, &remote).unwrap_or(&local);
    // Always specify both ends so a renamed local branch and a tag with
    // the same name cannot change the destination or the checked lease.
    let refspec = format!("refs/heads/{local}:refs/heads/{branch}");
    // A leased push names the remote-tracking tip read once here; a forced
    // push is admitted only when the branch has contained that tip
    // (`--force-if-includes`, done here because Git ignores it with an
    // explicit lease value). No setting leads to a bare --force.
    let mut lease = None;
    if read_settings()?["effective"]["forcePushWithLease"] == true {
        let tip = remote_tracking_tip(root, &remote, branch);
        if !tip.is_empty() && !has_contained_tip(root, &local, &tip) {
            return Ok(Some((
                "force_push_unseen_remote_commits",
                format!("{remote}/{branch} has commits your branch never contained, so Codevalanche did not force push over them. Pull or rebase onto them first, then push again."),
                json!("remote_moved"),
            )));
        }
        lease = Some(format!("--force-with-lease=refs/heads/{branch}:{tip}"));
    }
    progress.push(json!({"phase":"pushing","message":if lease.is_some() {
        format!("Force pushing {branch} to {remote} with a lease on the known remote tip.")
    } else {
        format!("Pushing {branch} to {remote}.")
    }}));
    let mut args = vec!["push", "--porcelain"];
    if body["setUpstream"] == true || state["upstream"].as_str().is_none_or(str::is_empty) {
        args.push("--set-upstream");
    }
    if let Some(lease) = &lease {
        args.push(lease);
    }
    args.push(&remote);
    args.push(&refspec);
    run_with_timeout(root, &args, Duration::from_secs(120))?;
    *receipt = json!({"remote":remote,"branch":branch,"lease":lease});
    Ok(None)
}
/// The remote-tracking tip for `remote/branch`, or "" when there is none.
fn remote_tracking_tip(root: &Path, remote: &str, branch: &str) -> String {
    let tip = run(root, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{remote}/{branch}")])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let hex = tip.len() == 40 && tip.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if hex { tip } else { String::new() }
}
/// True when `tip` is reachable from the branch now, or from one of its last
/// 200 reflog entries. Any Git error answers false: never forced blind.
fn has_contained_tip(root: &Path, branch: &str, tip: &str) -> bool {
    let unreachable = |excluded: &[String]| -> Option<u64> {
        let mut args = vec!["rev-list".to_string(), "--ignore-missing".into(), "--count".into(), tip.into()];
        args.extend(excluded.iter().map(|e| format!("^{e}")));
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run(root, &refs).ok()?.trim().parse().ok()
    };
    if unreachable(&[format!("refs/heads/{branch}")]) == Some(0) {
        return true;
    }
    let Ok(log) = run(root, &["log", "-g", "--format=%H", "-n200", &format!("refs/heads/{branch}")]) else {
        return false;
    };
    let mut entries: Vec<String> = vec![];
    for line in log.lines().map(str::trim) {
        let hex = line.len() == 40 && line.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if hex && !entries.iter().any(|e| e == line) {
            entries.push(line.to_string());
        }
    }
    !entries.is_empty() && unreachable(&entries) == Some(0)
}
/// n10-G1a (K10.1, K10.2): `worktree-create` and `worktree-remove` for a
/// project whose repository is not its folder: Git runs in `repo_root` (a
/// repository in a subfolder of the project, or the one the owner chose),
/// while the checkouts stay where every checkout of the project lives,
/// `<project folder>/.creator-worktrees/`, so the app's checkout boundary
/// (one folder per project) is unchanged. `repo_root` must be a
/// repository's root; the request is validated as `handle` validates it.
pub fn handle_worktree_in(
    ctx: &ProjectsContext,
    m: &Value,
    repo_root: &Path,
    body: &Value,
) -> ProjectsResult<Value> {
    validation::validate("POST", &BTreeMap::new(), body)?;
    let place = ctx.root(m)?;
    match body["action"].as_str() {
        Some("worktree-create") => create_worktree(ctx, m, repo_root, &place, body),
        Some("worktree-remove") => remove_worktree(repo_root, &place, body),
        _ => Err(ProjectsError::new(400, "action_invalid", "Only worktree-create and worktree-remove run in a chosen repository.")),
    }
}

/// Host-only destination derived from the authenticated project and agent,
/// never an arbitrary path supplied in a tool request.
/// Sol W14 C1: the branch a removed copy may take with it (`git branch -d`,
/// never forced): only the one the app saw checked out when it created the
/// copy, and only while the copy still has that branch. A copy whose receipt
/// recorded none (older, reused or unknown) keeps every branch.
pub fn branch_created_with_copy<'a>(recorded: Option<&str>, current: Option<&'a str>) -> Option<&'a str> {
    let current = current.map(str::trim).filter(|c| !c.is_empty())?;
    (recorded.map(str::trim) == Some(current)).then_some(current)
}

/// SOL-24n 0010: the query parameter an agent's conversation sends so that
/// Activity, Changes, Files and Commit & PR read and act on that agent's own
/// copy instead of the project folder. The server derives the folder itself
/// (`owned_worktree_path`); a path from the client is never used.
pub const AGENT_COPY_QUERY: &str = "agentConversationId";
/// In-memory manifest fields of a manifest scoped to an agent's copy (never written).
pub const AGENT_COPY_ROOT: &str = "codevalancheAgentCopyRoot";
pub const AGENT_COPY_CONVERSATION: &str = "codevalancheAgentCopyConversationId";

/// The agent's own copy for `conversation`, when the app made one and it still exists.
pub fn agent_copy_root(ctx: &ProjectsContext, m: &Value, conversation: &str) -> Option<PathBuf> {
    let conversation = conversation.trim();
    if conversation.is_empty() || conversation.len() > 200 {
        return None;
    }
    let path = owned_worktree_path(ctx, m, conversation);
    worktrees::physical_file(&path.join(".git")).ok()?;
    crate::fs::assert_physical_directory(&path).ok()?;
    path.canonicalize().ok()
}

/// `m` scoped to the agent's copy named by `conversation` (`AGENT_COPY_QUERY`),
/// or `m` unchanged when there is none (no copy made, or it was removed).
pub fn scope_to_agent_copy(ctx: &ProjectsContext, m: Value, conversation: Option<&str>) -> Value {
    let Some(conversation) = conversation else { return m };
    let Some(root) = agent_copy_root(ctx, &m, conversation) else { return m };
    let mut scoped = m;
    scoped[AGENT_COPY_ROOT] = json!(root.to_string_lossy());
    scoped[AGENT_COPY_CONVERSATION] = json!(conversation.trim());
    scoped["gitInitialized"] = json!(true);
    scoped
}

/// Whether `m` is scoped to an agent's copy.
pub fn scoped_to_agent_copy(m: &Value) -> bool {
    m[AGENT_COPY_ROOT].as_str().is_some_and(|s| !s.is_empty())
}

/// The creation provenance recorded for an owned checkout.
pub fn owned_worktree_source(checkout: &Path) -> ProjectsResult<Option<Value>> {
    worktree_source::receipt(checkout)
}

/// A physical, linked Git worktree whose administration links back to exactly
/// this folder and belongs to this repository. Useful at the spawn boundary.
pub fn registered_worktree(repo: &Path, path: &Path) -> bool {
    let inspect = || -> ProjectsResult<bool> {
        crate::fs::assert_physical_directory(path)?;
        let marker = path.join(".git");
        worktrees::physical_file(&marker)?;
        let common = repo.join(run(repo, &["rev-parse", "--git-common-dir"])?.trim()).canonicalize()?;
        let pointer = std::fs::read_to_string(&marker)?;
        let Some(raw) = pointer.strip_prefix("gitdir: ") else { return Ok(false) };
        let admin = path.join(raw.trim_end_matches(['\r','\n'])).canonicalize()?;
        crate::fs::assert_physical_directory(&admin)?;
        if admin.parent() != Some(common.join("worktrees").canonicalize()?.as_path()) { return Ok(false) }
        let backlink = std::fs::read_to_string(admin.join("gitdir"))?;
        Ok(Path::new(backlink.trim_end_matches(['\r','\n'])).canonicalize()? == marker.canonicalize()?)
    };
    inspect().unwrap_or(false)
}

/// `root` is where Git runs; `place` is the folder whose
/// `.creator-worktrees/` holds the checkout (the same folder, except for
/// `handle_worktree_in`).
fn create_worktree(
    ctx: &ProjectsContext,
    m: &Value,
    root: &Path,
    place: &Path,
    body: &Value,
) -> ProjectsResult<Value> {
    create_owned_worktree(root, place, body, None, || settings(ctx, m))
}

fn create_owned_worktree(
    root: &Path,
    place: &Path,
    body: &Value,
    destination: Option<&Path>,
    read_git_settings: impl FnOnce() -> ProjectsResult<Value>,
) -> ProjectsResult<Value> {
    let branch = body["branch"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ProjectsError::new(400, "branch_required", "A branch name is required."))?;
    if !named(branch) { return Err(ProjectsError::new(400, "branch_invalid", "The branch name is invalid.")); }
    let _guard = crate::files::mutation_lock();
    let local_source = match body.get("worktreeSource") {
        None | Some(Value::Null) => false,
        Some(value) if destination.is_some() && value == "commit" => false,
        Some(value) if destination.is_some() && value == "local" && body["createBranch"] == true => true,
        _ => return Err(error("worktree_source_invalid", "Choose a commit or the local files for a new owned copy.")),
    };
    let set_aside = match worktrees::set_aside_before_create(root, destination) { Ok(kept) => kept, Err(refused) => return Ok(refused) };
    Ok(worktrees::note_set_aside(create_worktree_at(root, place, body, destination, read_git_settings, local_source, branch)?, set_aside))
}
fn create_worktree_at(root: &Path, place: &Path, body: &Value, destination: Option<&Path>, read_git_settings: impl FnOnce() -> ProjectsResult<Value>, local_source: bool, branch: &str) -> ProjectsResult<Value> {
    if let Some(path) = destination.filter(|path| path.exists() && body["reuseOwn"] == true) {
        if let Some(source) = worktree_source::receipt(path)? {
            if registered_worktree(root, path) {
                return Ok(json!({"ok":true,"worktreePath":git_path(path),"reusedExisting":true,"worktreeSource":source}));
            }
            return Err(error("worktree_target_invalid", "The existing checkout's Git registration does not match its source."));
        }
    }
    if destination.is_none() { worktrees::finish_interrupted_cleanups(root, place)?; }
    let models = branches(root)?;
    if body["createBranch"] != true {
        if let Some(existing) = models["branches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["shortName"] == branch)
            .and_then(|b| b["checkedOutInWorktree"].as_str())
        {
            let path = Path::new(existing);
            crate::fs::assert_physical_directory(path)?;
            if !path.join(".git").exists() {
                return Ok(
                    json!({"ok":false,"reason":"worktree_incomplete","message":format!("The worktree at {existing} has missing or incomplete Git metadata. Restore its .git file or remove it with Git before trying again. Its existing files were preserved.")}),
                );
            }
            return Ok(json!({"ok":true,"worktreePath":existing,"reusedExisting":true}));
        }
    }
    let prefix = read_git_settings()?["effective"]["branchPrefix"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let mut branch = if body["createBranch"] == true && !prefix.is_empty() {
        prefixed(&prefix, branch)
    } else {
        branch.to_string()
    };
    // n10 Z9: `reuseOwn` asks for the checkout of this exact branch again
    // (the app's own checkout for one conversation, whose name it derives):
    // when the app closed after Git made it and before the app wrote it
    // down, the next ask finds it instead of making a second one and
    // leaving the first without its agent. A branch left without its
    // checkout is checked out again as it is, never renamed.
    let mut create_branch = body["createBranch"] == true;
    if body["reuseOwn"] == true && create_branch {
        if let Some(entry) = models["branches"].as_array().unwrap().iter().find(|b| b["shortName"] == branch.as_str()) {
            let own = place.join(".creator-worktrees");
            let own = own.canonicalize().unwrap_or(own);
            let inside = |existing: &str| {
                let path = Path::new(existing);
                let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
                comparable(&path).starts_with(&(comparable(&own) + "/"))
            };
            match entry["checkedOutInWorktree"].as_str() {
                Some(existing) if inside(existing) => {
                    let path = Path::new(existing);
                    crate::fs::assert_physical_directory(path)?;
                    if !path.join(".git").exists() {
                        return Ok(
                            json!({"ok":false,"reason":"worktree_incomplete","message":format!("The worktree at {existing} has missing or incomplete Git metadata. Restore its .git file or remove it with Git before trying again. Its existing files were preserved.")}),
                        );
                    }
                    return Ok(json!({"ok":true,"worktreePath":existing,"reusedExisting":true}));
                }
                Some(_) => {}
                None => create_branch = false,
            }
        }
    }
    if create_branch {
        let taken = models["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| b["shortName"].as_str())
            .collect::<BTreeSet<_>>();
        if taken.contains(branch.as_str()) {
            let base = branch.clone();
            branch = (2..500)
                .map(|n| format!("{base}-{n}"))
                .find(|n| !taken.contains(n.as_str()))
                .unwrap_or_else(|| format!("{base}-{}", taken.len() + 1));
        }
    }
    if destination.is_none() && executable_filters(root) {
        return Err(ProjectsError::new(
            409,
            "git_external_filter_blocked",
            "Git executable filters are not supported for this operation.",
        ));
    }
    let slug = regex::Regex::new("[^A-Za-z0-9._-]+")
        .unwrap()
        .replace_all(branch.trim(), "-")
        .trim_start_matches(['.', '-'])
        .trim_end_matches('-')
        .chars()
        .take(80)
        .collect::<String>();
    let slug = if slug.is_empty() { "worktree" } else { &slug };
    let parent = place.join(".creator-worktrees");
    let digest = sha256(&branch);
    let suffix = &digest[..12];
    let path = destination.map(Path::to_path_buf).unwrap_or_else(|| parent.join(format!("{slug}-{suffix}")));
    #[cfg(windows)]
    let path = {
        use std::os::windows::ffi::OsStrExt;
        // Git for Windows also allocates space under .git/worktrees/<name>.
        // A short checkout name leaves that space while preserving the branch.
        const WORKTREE_PATH_BUDGET: usize = 209;
        if destination.is_none() && path.as_os_str().encode_wide().count() > WORKTREE_PATH_BUDGET {
            parent.join(format!("wt-{suffix}"))
        } else {
            path
        }
    };
    if path.exists() {
        return Ok(
            json!({"ok":false,"reason":"git_failed","message":format!("A folder already exists at {}. Nothing was created.",path.display())}),
        );
    }
    let start = body["startPoint"].as_str().unwrap_or("HEAD");
    if !named(start) {
        return Err(ProjectsError::new(
            400,
            "start_point_invalid",
            "Invalid starting commit or branch.",
        ));
    }
    let source = if destination.is_some() && create_branch {
        if local_source && start != "HEAD" {
            return Err(error("worktree_source_invalid", "Local files start at the source checkout's HEAD."));
        }
        Some(worktree_source::Snapshot::capture(root, start, local_source)?)
    } else {
        None
    };
    let start = source.as_ref().map(|source| source.head.as_str()).unwrap_or(start);
    worktrees::reserve_and_add(
        root,
        &path,
        &branch,
        create_branch,
        start,
        &models,
        destination.is_some(),
        source.as_ref(),
    )
}
fn reparse_points(root: &Path, current: &Path, out: &mut Vec<Value>) -> ProjectsResult<()> {
    for entry in std::fs::read_dir(current)? {
        let e = entry?;
        let metadata = std::fs::symlink_metadata(e.path())?;
        let linked = codevalanche_platform::paths::is_link_or_reparse(&metadata);
        if linked {
            out.push(json!({"relativePath":e.path().strip_prefix(root).unwrap().to_string_lossy().replace('\\',"/"),"target":std::fs::read_link(e.path()).ok().map(|p|p.to_string_lossy().into_owned())}));
        } else if metadata.is_dir() {
            reparse_points(root, &e.path(), out)?;
        }
    }
    Ok(())
}
fn remove_worktree(root: &Path, place: &Path, body: &Value) -> ProjectsResult<Value> {
    remove_worktree_at(root, place, body, None)
}
fn remove_worktree_at(root: &Path, place: &Path, body: &Value, owned_parent: Option<&Path>) -> ProjectsResult<Value> {
    let target = body["worktreePath"].as_str().ok_or_else(|| {
        ProjectsError::new(
            400,
            "worktree_target_required",
            "A worktree path and its original branch are required.",
        )
    })?;
    let branch = body["originalBranch"].as_str().ok_or_else(|| {
        ProjectsError::new(
            400,
            "worktree_target_required",
            "A worktree path and its original branch are required.",
        )
    })?;
    if !named(branch) {
        return Err(ProjectsError::new(
            400,
            "original_branch_invalid",
            "The original branch name is invalid.",
        ));
    }
    let _guard = crate::files::mutation_lock();
    let parent = owned_parent.map(Path::to_path_buf).unwrap_or_else(|| place.join(".creator-worktrees"));
    let requested = PathBuf::from(target);
    crate::fs::assert_physical_directory(&parent)?;
    crate::fs::assert_physical_directory(&requested)?;
    let parent = parent.canonicalize()?;
    let path = requested.canonicalize()?;
    if !comparable(&path).starts_with(&(comparable(&parent) + "/")) {
        return Ok(
            json!({"ok":false,"reason":"not_managed","message":"Codevalanche only removes worktrees it created. Remove this one with git yourself."}),
        );
    }
    crate::fs::assert_physical_directory(&parent)?;
    crate::fs::assert_physical_directory(&path)?;
    let mut links = vec![];
    reparse_points(&path, &path, &mut links)?;
    if !links.is_empty() {
        return Ok(
            json!({"ok":false,"reason":"reparse_points_present","reparsePoints":links,"message":format!("This worktree contains links (junctions or symlinks) that point outside it. Git's removal walks through them and deletes what they point at, so nothing was removed. Remove the links first: {}",links.iter().map(|v|v["relativePath"].as_str().unwrap()).collect::<Vec<_>>().join(", "))}),
        );
    }
    let uncommitted = run(&path, &["status", "--porcelain"])?
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    let log = run(
        &path,
        &[
            "log",
            "--oneline",
            "--end-of-options",
            &format!("{branch}..HEAD"),
        ],
    )?;
    let commits = log
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    let clean = uncommitted.is_empty() && commits.is_empty();
    let inspection =
        json!({"uncommittedFiles":uncommitted,"unmergedCommits":commits,"isClean":clean});
    if !clean && body["discardChanges"] != true {
        return Ok(
            json!({"ok":false,"reason":"would_discard_work","inspection":inspection,"message":"This worktree has work that exists nowhere else."}),
        );
    }
    let canonical_target = git_path(&path);
    if let Err((reason, message)) = worktrees::not_in_use(&path) { return Ok(json!({"ok":false,"reason":reason,"message":message})); }
    let result = if clean {
        run(root, &["worktree", "remove", &canonical_target])
    } else {
        run(root, &["worktree", "remove", "--force", &canonical_target])
    };
    match result {
        Ok(_) => Ok(json!({"ok":true,"discarded":if clean{Value::Null}else{inspection}})),
        Err(e) => Ok(worktrees::removal_failed(root, &path, &canonical_target, e.message)),
    }
}

pub fn checkpoint_run(
    root: &Path,
    git_dir: &Path,
    index: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> ProjectsResult<Vec<u8>> {
    let mut all = vec![
        format!("--git-dir={}", git_path(git_dir)),
        format!("--work-tree={}", git_path(root)),
    ];
    all.extend(args.iter().map(|s| s.to_string()));
    let all = all.iter().map(String::as_str).collect::<Vec<_>>();
    execute_index(root, &all, stdin, false, Some(index))
}

/// A folder as Git reads it in `GIT_CEILING_DIRECTORIES`: without Windows'
/// verbatim prefix (`\\?\C:\..`, `\\?\UNC\..`), which Git does not match.
fn ceiling_text(path: &Path) -> String {
    let s = path.to_string_lossy();
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        git_path(path)
    }
}
fn git_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\")
        .map(str::to_string)
        .unwrap_or_else(|| s.into_owned())
}
#[cfg(windows)]
pub(crate) fn file_signature_parts(file: &std::fs::File) -> Option<(u64,u64,u64,u64,i128,i128,i128)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
    };
    let handle = file.as_raw_handle() as _;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            )
        } == 0
    {
        return None;
    }
    let ino = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    let size = ((info.nFileSizeHigh as u64) << 32) | info.nFileSizeLow as u64;
    let mode = if info.dwFileAttributes & 1 != 0 {
        33060
    } else {
        33206
    };
    let nanos = |v: i64| (v as i128 - 116444736000000000i128) * 100;
    Some((info.dwVolumeSerialNumber as u64,ino,mode,size,nanos(basic.LastWriteTime),nanos(basic.ChangeTime),nanos(basic.CreationTime)))
}
#[cfg(not(windows))]
pub(crate) fn file_signature_parts(file: &std::fs::File) -> Option<(u64,u64,u64,u64,i128,i128,i128)> {
    use std::os::unix::fs::MetadataExt;
    let s = file.metadata().ok()?;
    // Node's identity includes `birthtimeNs` (statx btime, 0 where the file
    // system has none); a constant 0 here diverged on Linux and macOS.
    let birth = s
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(0);
    Some((
        s.dev(),
        s.ino(),
        s.mode() as u64,
        s.size(),
        s.mtime() as i128 * 1000000000 + s.mtime_nsec() as i128,
        s.ctime() as i128 * 1000000000 + s.ctime_nsec() as i128,
        birth
    ))
}
fn file_signature(file:&std::fs::File)->Option<String>{
    let (dev,ino,mode,size,mtime,ctime,birth)=file_signature_parts(file)?;
    Some(format!("{dev}:{ino}:{mode}:{size}:{mtime}:{ctime}:{birth}"))
}
pub fn checked_discard_path(root: &Path, relative: &str) -> ProjectsResult<PathBuf> {
    let relative = path_arg(&json!(relative))?;
    crate::fs::assert_physical_directory(root).map_err(|_| {
        error(
            "path_check_failed",
            "The repository path could not be checked. Nothing was discarded.",
        )
    })?;
    let physical = root.canonicalize()?;
    let parts = relative.split('/').collect::<Vec<_>>();
    for i in 1..parts.len() {
        let parent_name = parts[..i].join("/");
        let parent = root.join(&parent_name);
        let meta = match std::fs::symlink_metadata(&parent) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(_) => {
                return Err(error(
                    "path_check_failed",
                    format!(
                        "\"{parent_name}\" could not be checked for links. Nothing was discarded."
                    ),
                ))
            }
        };
        let linked = codevalanche_platform::paths::is_link_or_reparse(&meta);
        let real = parent.canonicalize().map_err(|_| {
            error(
                "path_check_failed",
                format!("\"{parent_name}\" could not be checked for links. Nothing was discarded."),
            )
        })?;
        let inside = comparable(&real) == comparable(&physical)
            || comparable(&real).starts_with(&(comparable(&physical) + "/"));
        if linked || !inside {
            return Err(error("path_through_link",format!("\"{relative}\" passes through the link \"{parent_name}\". Nothing was discarded.")));
        }
    }
    Ok(root.join(relative))
}
#[cfg(windows)]
fn link_signature(path: &Path, text: &str) -> Option<String> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000 | 0x02000000)
        .open(path)
        .ok()?;
    let signature = file_signature(&file)?;
    let mut fields = signature.split(':').map(str::to_string).collect::<Vec<_>>();
    let mode = fields[2].parse::<u32>().ok()?;
    fields[2] = ((mode & 0o777) | 0o120000).to_string();
    fields[3] = text.len().to_string();
    Some(fields.join(":"))
}
#[cfg(not(windows))]
fn link_signature(path: &Path, _: &str) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path).ok()?;
    let birth = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!(
        "{}:{}:{}:{}:{}:{}:{}",
        m.dev(),
        m.ino(),
        m.mode(),
        m.size(),
        m.mtime() as i128 * 1000000000 + m.mtime_nsec() as i128,
        m.ctime() as i128 * 1000000000 + m.ctime_nsec() as i128,
        birth
    ))
}
fn link_text(path: &Path) -> Option<String> {
    let p = std::fs::read_link(path).ok()?;
    let s = p.to_string_lossy();
    if let Some(p) = s.strip_prefix(r"\\?\UNC\") {
        Some(format!(r"\\{p}"))
    } else {
        Some(git_path(&p))
    }
}
pub fn untracked_identity(root: &Path, relative: &str) -> Option<String> {
    crate::read_scope::check().ok()?;
    let p = checked_discard_path(root, relative).ok()?;
    let meta = std::fs::symlink_metadata(&p).ok()?;
    let linked = codevalanche_platform::paths::is_link_or_reparse(&meta);
    if linked {
        let text = link_text(&p)?;
        let signature = link_signature(&p, &text)?;
        if link_text(&p)? != text || link_signature(&p, &text)? != signature {
            return None;
        }
        return Some(sha256(format!("link\0{signature}\0{text}").as_bytes()));
    }
    let mut file = std::fs::File::open(&p).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let signature = file_signature(&file)?;
    let mut hash = Sha256::new();
    hash.update(format!("file\0{signature}\0").as_bytes());
    let mut remaining = metadata.len();
    let mut buffer = [0u8; 65536];
    while remaining > 0 {
        crate::read_scope::check().ok()?;
        let take = remaining.min(buffer.len() as u64) as usize;
        let n = file.read(&mut buffer[..take]).ok()?;
        if n == 0 {
            return None;
        }
        hash.update(&buffer[..n]);
        remaining -= n as u64;
    }
    if file.read(&mut buffer[..1]).ok()? != 0 || file_signature(&file)? != signature {
        return None;
    }
    let path_file = std::fs::File::open(checked_discard_path(root, relative).ok()?).ok()?;
    if file_signature(&path_file)? != signature {
        return None;
    }
    Some(format!("{:x}", hash.finalize()))
}

/// Owned checkout creation is a native Git operation: respect the owner's
/// filters and hooks, with noninteractive stdin. No active-command deadline.
/// Its caller preserves the copy and branch whenever this operation fails.
fn native_worktree_add(root: &Path, args: &[&str]) -> ProjectsResult<String> {
    let executable = trusted_executable()?;
    let mut command = Command::new(&executable);
    command.current_dir(root).args(["--no-pager", "--literal-pathspecs"])
        .env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "Never").stdin(Stdio::null());
    // Missing Git LFS is explicitly a soft environment notice (G3b.8).
    // Only that absent native driver is bypassed; all other filters/hooks stay.
    let mut lfs_probe = Command::new(&executable);
    lfs_probe.current_dir(root).args(["lfs", "version"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let lfs = codevalanche_process_supervisor::spawn_background(&mut lfs_probe)
        .and_then(|mut child| child.wait());
    if !lfs.is_ok_and(|status| status.success()) {
        command.args(["-c", "filter.lfs.process=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.required=false"]);
    }
    command.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = codevalanche_process_supervisor::spawn_background(&mut command)?;
    fn drain(mut pipe: impl Read) -> std::io::Result<Vec<u8>> {
        let mut kept = vec![]; let mut buffer = [0u8; 16384];
        loop { let size=pipe.read(&mut buffer)?; if size==0 { return Ok(kept) }
            let count=size.min((1024*1024usize).saturating_sub(kept.len()));kept.extend_from_slice(&buffer[..count]); }
    }
    let stdout=child.stdout.take().unwrap();let stderr=child.stderr.take().unwrap();
    let out=std::thread::spawn(move||drain(stdout));let err=std::thread::spawn(move||drain(stderr));
    let status=child.wait()?;
    let output=out.join().map_err(|_|std::io::Error::other("checkout stdout"))??;
    let error_output=err.join().map_err(|_|std::io::Error::other("checkout stderr"))??;
    if !status.success() { return Err(error("git_command_failed", &format!("Native Git checkout exited {}: {}{}",status.code().unwrap_or(-1),String::from_utf8_lossy(&output),String::from_utf8_lossy(&error_output)))) }
    Ok(String::from_utf8_lossy(&output).into_owned())
}

pub fn run_with_timeout(root: &Path, args: &[&str], timeout: Duration) -> ProjectsResult<String> {
    Ok(String::from_utf8_lossy(&execute_index_timeout(
        root, args, None, false, None, timeout,
    )?)
    .into_owned())
}
fn trusted_executable() -> ProjectsResult<PathBuf> {
    use std::sync::{Mutex, OnceLock};
    static EXE: OnceLock<Mutex<Option<(PathBuf, String)>>> = OnceLock::new();
    let mut cell = EXE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if let Some((path, expected)) = &*cell {
        let file=std::fs::File::open(path).map_err(|_|availability_error("git_executable_changed","Git changed while the application was running. Restart Codevalanche to use the updated Git executable."))?;
        if file_signature(&file).as_deref() != Some(expected) {
            return Err(availability_error("git_executable_changed","Git changed while the application was running. Restart Codevalanche to use the updated Git executable."));
        }
        return Ok(path.clone());
    }
    let path = std::env::var_os("PATH")
        .and_then(|p| {
            std::env::split_paths(&p)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(if cfg!(windows) { "git.exe" } else { "git" }))
                .find_map(|p| p.canonicalize().ok().filter(|p| p.is_file()))
        })
        .ok_or_else(|| {
            error(
                "git_not_installed",
                "Git is not installed on this computer.",
            )
        })?;
    let file = std::fs::File::open(&path)?;
    let signature = file_signature(&file).ok_or_else(|| {
        error(
            "git_inspection_failed",
            "Git executable identity could not be read.",
        )
    })?;
    let mut command = Command::new(&path);
    command.arg("--version");
    let output = output_within(&mut command, CONFIG_READ_TIMEOUT)?.ok_or_else(|| {
        error("git_timed_out", "Git did not answer in time. Retry after the local Git operation has finished.")
    })?;
    let version = String::from_utf8_lossy(&output.stdout);
    let re = regex::Regex::new(r"git version (\d+)\.(\d+)").unwrap();
    let parts = re.captures(&version);
    if !output.status.success()
        || parts.as_ref().is_none_or(|c| {
            c[1].parse::<u32>().unwrap_or(0) < 2
                || c[1] == *"2" && c[2].parse::<u32>().unwrap_or(0) < 25
        })
    {
        return Err(version_refusal(&version));
    }
    *cell = Some((path.clone(), signature));
    Ok(path)
}
/// How long a configuration read may take when the caller sets no deadline.
const CONFIG_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// n10 H3.2: `command`'s output, or `None` when it did not end within
/// `timeout` (it is then killed and reaped, so no process is left).
fn output_within(command: &mut Command, timeout: Duration) -> std::io::Result<Option<std::process::Output>> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = codevalanche_process_supervisor::spawn_background(command)?;
    let pipe = |mut from: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut bytes = vec![];
            let _ = (&mut from).take(16 * 1024 * 1024).read_to_end(&mut bytes);
            bytes
        })
    };
    let out = pipe(Box::new(child.stdout.take().expect("piped")));
    let err = pipe(Box::new(child.stderr.take().expect("piped")));
    let began = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if began.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    Ok(Some(std::process::Output { status, stdout: out.join().unwrap_or_default(), stderr: err.join().unwrap_or_default() }))
}
fn inspect_config(executable: &Path, root: &Path, pattern: &str, timeout: Duration) -> ProjectsResult<String> {
    let began = Instant::now();
    let read = |ceiling: Option<&Path>| -> ProjectsResult<std::process::Output> {
        let mut cmd = Command::new(executable);
        cmd.current_dir(root)
            .args(["config", "--includes", "--null", "--get-regexp", pattern]);
        for (k, _) in std::env::vars_os() {
            let name = k.to_string_lossy();
            if name.starts_with("GIT_")
                && ![
                    "GIT_CONFIG_GLOBAL",
                    "GIT_CONFIG_SYSTEM",
                    "GIT_CONFIG_NOSYSTEM",
                ]
                .contains(&name.as_ref())
            {
                cmd.env_remove(k);
            }
        }
        if let Some(ceiling) = ceiling {
            cmd.env("GIT_CEILING_DIRECTORIES", ceiling_text(ceiling));
        }
        output_within(&mut cmd, timeout.saturating_sub(began.elapsed()))?.ok_or_else(|| {
            error("git_timed_out","Git did not finish inspecting this folder in time. Retry after the local Git operation has finished.")
        })
    };
    let read_ok = |output: &std::process::Output| output.status.success() || output.status.code() == Some(1);
    let mut output = read(None)?;
    // Final gate (C-2): a folder that is not a repository, inside a directory
    // whose `.git` is broken (a deleted worktree's pointer), makes Git's
    // repository search fail although native `git init` works there. Read
    // again without searching above this folder, as native Git would see it;
    // a broken `.git` in the folder itself still fails as natively.
    if !read_ok(&output) && !root.join(".git").exists() {
        if let Some(parent) = root.canonicalize().ok().and_then(|r| r.parent().map(Path::to_path_buf)) {
            output = read(Some(&parent))?;
        }
    }
    if read_ok(&output) {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(error(
            "git_inspection_failed",
            "Git could not inspect effective configuration.",
        ))
    }
}
fn effective_scalars(executable: &Path, root: &Path, timeout: Duration) -> ProjectsResult<BTreeMap<String, String>> {
    #[cfg(test)]
    perf_23n_activity_state_tests::record_config_read();
    let raw = inspect_config(
        executable,
        root,
        r"^(user\.(name|email)|core\.(autocrlf|longpaths|excludesfile))$",
        timeout,
    )?;
    let mut values = BTreeMap::new();
    for record in raw.split('\0') {
        if let Some((k, v)) = record.split_once('\n') {
            values.insert(k.to_lowercase(), v.to_string());
        }
    }
    if !values.contains_key("core.excludesfile") {
        let xdg = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .map(|p| PathBuf::from(p).join(".config"))
            });
        if let Some(p) = xdg {
            values.insert(
                "core.excludesfile".into(),
                p.join("git/ignore").to_string_lossy().into_owned(),
            );
        }
    }
    Ok(values)
}

#[cfg(test)]
mod f29_branch_compare_tests {
    use super::*;

    fn git(root: &Path, args: &[&str]) {
        let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args).current_dir(root).status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn f29_compare_lists_what_this_branch_changed_since_it_left_the_chosen_one() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "base"]);
        git(root, &["checkout", "-qb", "feature"]);
        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(root.join("b.txt"), "new\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "work"]);
        // main moves on after the branch left it: that is not this branch's change.
        git(root, &["checkout", "-q", "main"]);
        std::fs::write(root.join("c.txt"), "later\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "later on main"]);
        git(root, &["checkout", "-q", "feature"]);

        let q = BTreeMap::from([("base".to_string(), "main".to_string())]);
        let (base, merge) = compare_base(root, &q).unwrap();
        assert_eq!(base, "main");
        let files = numstat(&run(root, &["diff", "--numstat", "-z", "--find-renames", &merge, "--"]).unwrap()).unwrap();
        let paths: Vec<_> = files["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect();
        assert_eq!(paths, ["a.txt", "b.txt"]);
        assert_eq!(files["linesAdded"], 2);

        for bad in ["", "--output=x", "main..feature", "a b", "../x", "nope"] {
            let q = BTreeMap::from([("base".to_string(), bad.to_string())]);
            assert!(compare_base(root, &q).is_err(), "{bad:?} is refused");
        }
    }
}

#[cfg(test)]
mod f44b_history_tests {
    use super::*;

    fn git(root: &Path, args: &[&str]) {
        let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args).current_dir(root).status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn f44b_history_lists_commits_and_each_commit_shows_only_its_own_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q", "-b", "main"]);
        assert!(history(root).unwrap().is_empty(), "no commit yet, no history and no error");
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "first"]);
        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(root.join("b.txt"), "new\n").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "second: two files"]);

        let commits = history(root).unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0]["subject"], "second: two files");
        assert_eq!(commits[0]["author"], "t");
        let second = commits[0]["sha"].as_str().unwrap().to_string();
        let first = commits[1]["sha"].as_str().unwrap().to_string();
        assert_eq!(second.len(), 40);

        let q = BTreeMap::from([("sha".to_string(), second[..10].to_string())]);
        let (full, parent) = commit_arg(root, &q).unwrap();
        assert_eq!(full, second);
        let files = numstat(&run(root, &["diff", "--numstat", "-z", "--find-renames", parent.as_deref().unwrap(), &full, "--"]).unwrap()).unwrap();
        let paths: Vec<_> = files["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect();
        assert_eq!(paths, ["a.txt", "b.txt"]);
        assert_eq!(files["linesAdded"], 2);

        // The root commit has no parent and still lists its file.
        let q = BTreeMap::from([("sha".to_string(), first.clone())]);
        let (full, parent) = commit_arg(root, &q).unwrap();
        assert!(parent.is_none());
        let files = numstat(&run(root, &["diff-tree", "--root", "-r", "--no-commit-id", "--numstat", "-z", "--find-renames", &full, "--"]).unwrap()).unwrap();
        assert_eq!(files["filesChanged"], 1);

        for bad in ["", "abc", "--output=x", "HEAD", "main", "zzzzzzzz", "0000000000"] {
            let q = BTreeMap::from([("sha".to_string(), bad.to_string())]);
            assert!(commit_arg(root, &q).is_err(), "{bad:?} is refused");
        }
    }
}

#[cfg(test)]
#[path = "git_perf_23n_tests.rs"]
mod perf_23n_activity_state_tests;
