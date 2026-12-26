//! Build the argument list and environment before a supervised Git launch.
use super::{
    git_path, only_reads, page_paths, remote, workspace_page_exclusion, writes,
    BTreeMap, Command, Path, Place, Stdio,
};

pub(super) fn configure(
    cmd: &mut Command,
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    effective: &BTreeMap<String, String>,
    place: &Place,
    manager: Option<(&'static str, String)>,
) -> bool {
    let written = if let Place::Private(_, written) = place { *written } else { args };
    let page_exclusion = workspace_page_exclusion(written);
    let page_check = written == page_paths::INDEX_CHECK;
    // `git diff` leaves these repositories out; the private folder does not
    // hold the setting that says so.
    let hidden = match place {
        Place::Private(folder, _) if ["diff", "diff-tree", "show"].contains(&args[0]) && !args.contains(&"--no-index") => folder.hidden(),
        _ => vec![],
    };
    let path_mode = if page_exclusion.is_some() || page_check || !hidden.is_empty() { "--noglob-pathspecs" } else { "--literal-pathspecs" };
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
    if let Place::Project { trusted: true, .. } = place {
        cmd.args(["-c", "safe.directory=*"]);
    }
    let rules = if let Place::Project { rules, .. } = place { *rules } else { None };
    for setting in rules.map(writes::Rules::settings).unwrap_or_default() {
        cmd.arg("-c").arg(setting);
    }
    for (key, value) in effective {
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
    match place {
        Place::Project { index: Some(index), .. } => {
            cmd.env("GIT_INDEX_FILE", git_path(index));
        }
        Place::Private(folder, _) => {
            cmd.envs(folder.environment());
        }
        _ => {}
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
    if matches!(place, Place::Project { .. }) && only_reads(args) {
        // An object that a partial clone still has to get comes over the web
        // or not at all: the other transports start programs a project names.
        cmd.env("GIT_ALLOW_PROTOCOL", "http:https");
    }
    if transport {
        // No prompt can reach a person from here: every askpass is a refusal,
        // and only the ordinary transports are admitted.
        if let Some((manager, address)) = manager {
            // Fixed, system-installed helper. No repository input reaches the
            // shell. Git may look up an existing login but cannot store or erase it.
            let helper = format!(r#"!f() {{ if test "$1" = get; then cd 'C:/Program Files/Git' && '{manager}' get; fi; }}; f"#);
            cmd.arg("-c").arg(format!("credential.https://github.com.helper={helper}"))
                .args(remote::connection(&address).iter().flat_map(|setting| ["-c", setting.as_str()]))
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
    if let Some(rules) = rules {
        cmd.envs(rules.environment());
    }
    let mut actual = args.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    if !hidden.is_empty() {
        match actual.iter().position(|a| a == "--") {
            Some(at) if !page_check => {
                actual[at + 1..].iter_mut().for_each(|p| *p = format!(":(literal){p}"));
            }
            Some(_) => {}
            None => actual.push("--".into()),
        }
    }
    if let Some(exclude) = page_exclusion {
        if hidden.is_empty() {
            actual.push("--".into());
        }
        actual.extend(["."].into_iter().chain(exclude).map(str::to_owned));
    }
    actual.extend(hidden.iter().map(|p| format!(":(top,exclude,literal){p}")));
    if args.first() == Some(&"switch") {
        // The list it prints at the end asks for the status of each
        // repository inside this one, with that repository's settings.
        actual.insert(1, "--quiet".into());
    }
    if ["diff", "show", "log"].contains(&args.first().copied().unwrap_or("")) {
        actual.insert(1, "--no-ext-diff".into());
        actual.insert(1, "--no-textconv".into());
    }
    if transport {
        // Its counts are left out of the messages below.
        actual.insert(1, "--progress".into());
    }
    cmd.args(actual)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    transport
}
