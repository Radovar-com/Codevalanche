//! What a command that writes, or talks to a remote, is started with.
//!
//! A project's own settings can name programs. The names are read just before
//! each such command, in the same folder and with the same environment, and
//! never kept for the next one. A filter stops the command; everything else
//! gets a fixed value. What cannot be told apart stops it too.
use super::{execute_index_capture, error, filter_refusal, git_path, output, private, ssh_command, trusted_executable, verb, writes, Keep, Place, ProjectsError, ProjectsResult};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    path::{Path, PathBuf},
    time::Instant,
};

const PATTERN: &str = r"^(filter\..*\.(clean|smudge|process)|hook\..*|includeif\..*|core\.sshcommand|push\.recursesubmodules|branch\..*\.mergeoptions|remote\..*\.(uploadpack|receivepack|url|pushurl))$";
pub(super) const REFUSED: &str = "git_remote_refused";
pub(super) const SSH_REFUSED: &str = "git_ssh_command_refused";

pub(super) struct Rules {
    settings: Vec<String>,
    environment: Vec<(&'static str, OsString)>,
    /// The index the command works on, instead of the project's.
    index: Option<private::Index>,
    /// Whether the project gets that index when the command is done.
    publish: bool,
}
impl Rules {
    pub(super) fn settings(&self) -> &[String] {
        &self.settings
    }
    pub(super) fn environment(&self) -> impl Iterator<Item = (&'static str, &OsString)> {
        self.environment.iter().map(|(name, value)| (*name, value))
    }
    /// Git did not see the files, so it could not mark one that changed in the
    /// second of the index. With a date that is not newer it still looks. A
    /// little older, so that a watcher sees the change.
    pub(super) fn finish(self) -> ProjectsResult<()> {
        match self.index {
            Some(index) if self.publish => {
                let date = index.date - std::time::Duration::from_millis(1);
                index.publish(date)
            }
            _ => Ok(()),
        }
    }
}

/// What the project's settings name, as Git prints it.
#[derive(Default)]
struct Named {
    filters: BTreeSet<String>,
    hooks: BTreeSet<String>,
    ssh: Option<String>,
    /// A program for the other end of a remote; on this computer when the
    /// remote is a folder.
    other_end: bool,
    /// Settings that apply only on some branch or in some folder.
    conditional: bool,
    push_nested: bool,
    /// The same as `other_end`, in a repository inside.
    inside_end: bool,
    /// Branches with options of their own for every merge.
    merge_options: BTreeSet<String>,
    /// An address with a line break: Git's list of addresses shows two.
    broken_address: bool,
}
fn ask(root: &Path, args: &[&str], none_is_fine: bool, until: Instant) -> ProjectsResult<String> {
    text(ask_for(root, args, none_is_fine, Keep::All, until)?)
}
fn text(raw: Vec<u8>) -> ProjectsResult<String> {
    String::from_utf8(raw).map_err(|_| private::unknown("a name is not valid text"))
}
fn ask_for(root: &Path, args: &[&str], none_is_fine: bool, keep: Keep, until: Instant) -> ProjectsResult<Vec<u8>> {
    let place = Place::Project { index: None, trusted: false, rules: None };
    let left = until.saturating_duration_since(Instant::now());
    execute_index_capture(root, args, None, none_is_fine, left, keep, &BTreeMap::new(), &place)
}
impl Named {
    fn read(root: &Path, until: Instant) -> ProjectsResult<Self> {
        let raw = ask(root, &["config", "--includes", "--null", "--get-regexp", PATTERN], true, until)?;
        let mut named = Self::default();
        for record in raw.split('\0').filter(|r| !r.is_empty()) {
            let (key, value) = record.split_once('\n').unwrap_or((record, ""));
            let (section, rest) = key.split_once('.').unwrap_or((key, ""));
            let name = rest.rsplit_once('.').map(|(name, _)| name);
            match (section, name) {
                ("filter", _) => { named.filters.insert(key.to_owned()); }
                ("hook", Some(name)) => { named.hooks.insert(name.to_owned()); }
                ("hook", None) => {}
                ("core", _) => named.ssh = Some(value.to_owned()),
                ("push", _) => named.push_nested = !["", "no", "false", "off", "0", "check"].contains(&value.to_ascii_lowercase().as_str()),
                ("branch", Some(name)) => { named.merge_options.insert(name.to_owned()); }
                ("remote", _) if key.ends_with("url") => named.broken_address |= value.chars().any(char::is_control),
                ("remote", _) => named.other_end = true,
                _ => named.conditional = true,
            }
        }
        Ok(named)
    }
}

/// `git add` asks for the status of each repository inside this one, with
/// that repository's settings, also when its folder is not what is added.
fn read_nested(root: &Path, named: &mut Named, depth: usize, until: Instant) -> ProjectsResult<()> {
    if depth > private::DEPTH {
        return Err(private::unknown("too many repositories inside each other"));
    }
    let entries = text(ask_for(root, &output::INDEX, false, Keep::Links, until)?)?;
    for entry in entries.split('\0') {
        let Some((head, path)) = entry.split_once('\t') else { continue };
        if !head.starts_with("160000 ") || !private::physical_inside(root, path)? {
            continue;
        }
        let folder = root.join(path);
        if std::fs::symlink_metadata(folder.join(".git")).is_err() {
            continue;
        }
        let inside = Named::read(&folder, until)?;
        named.filters.extend(inside.filters);
        named.inside_end |= inside.other_end;
        read_nested(&folder, named, depth + 1, until)?;
    }
    Ok(())
}

/// `None` when the attributes give the file no filter.
pub(super) fn filter_of(root: &Path, path: &str, from: Option<&str>, until: Instant) -> ProjectsResult<Option<String>> {
    let args = ["check-attr", "-z"].into_iter().chain(from).chain(["filter", "--", path]).collect::<Vec<_>>();
    match ask(root, &args, false, until)?.split('\0').nth(2) {
        Some("unspecified" | "unset") => Ok(None),
        Some(name) => Ok(Some(name.to_owned())),
        None => Err(private::unknown("its attributes are not readable")),
    }
}

/// `None` for a command that needs none of this.
pub(super) fn rules(root: &Path, args: &[&str], until: Instant) -> ProjectsResult<Option<Rules>> {
    let verb = verb(args);
    if !writes(args) || verb == "init" {
        return Ok(None);
    }
    let mut named = Named::read(root, until)?;
    match args {
        // Git compares the files of the copy, with the copy's own settings.
        ["worktree", "remove", copy] => named.filters.extend(Named::read(Path::new(copy), until)?.filters),
        // A push that checks the repositories inside starts Git in them.
        _ if verb == "add" || verb == "push" && named.push_nested => read_nested(root, &mut named, 0, until)?,
        _ => {}
    }
    let no_files = ["branch", "fetch", "push", "update-ref"].contains(&verb) || args == super::hunks::UNTRACK
        || matches!(args, ["worktree", "remove", "--force", ..] | ["worktree", "repair", ..]);
    let index_only = !named.filters.is_empty() && (commits_the_index(args) || unstages(args));
    // Git writes the stored form of a file when it cannot start its filter,
    // also when only the person's settings name it.
    let one_path = match args {
        ["checkout", "--", path] => Some(*path),
        ["checkout-index", prefix, "--", path] if prefix.starts_with("--prefix=") => Some(*path),
        _ => None,
    };
    let one_file = one_path.is_some();
    if let Some(path) = one_path {
        for from in [None, Some("--cached")] {
            if let Some(name) = filter_of(root, path, from, until)? {
                return Err(filter_refusal(&[name]));
            }
        }
    }
    if !no_files && !index_only && !one_file && !named.filters.is_empty() {
        return Err(filter_refusal(&named.filters.into_iter().collect::<Vec<_>>()));
    }
    if named.conditional && (verb == "switch" || matches!(args, ["worktree", "add", ..])) {
        return Err(private::unknown("its settings are different on another branch"));
    }
    let mut settings = ["core.alternateRefsCommand=:", "push.gpgSign=false", "merge.autoStash=false"].map(str::to_owned).to_vec();
    for key in named.filters.iter().filter(|_| one_file) {
        let name = key["filter.".len()..].rsplit_once('.').map_or("", |(name, _)| name);
        // Git shows a filter called `unset` as it shows no filter.
        if ["unset", "unspecified"].contains(&name) || name.contains('=') || name.chars().any(char::is_control) {
            return Err(private::unknown("a name in its settings cannot be turned off"));
        }
        settings.extend([format!("{key}="), format!("filter.{name}.required=false")]);
    }
    if named.push_nested {
        // Says when a repository inside still has to be pushed, and pushes none.
        settings.push("push.recurseSubmodules=check".into());
    }
    for name in &named.hooks {
        // `-c` ends a name at the first `=`, so this one would stay on.
        if name.contains('=') || name.chars().any(char::is_control) {
            return Err(private::unknown("a name in its settings cannot be turned off"));
        }
        settings.push(format!("hook.{name}.enabled=false"));
    }
    if verb == "merge" {
        // They come before the options of the command and can ask for a
        // signature check, which starts a program.
        for name in &named.merge_options {
            if name.contains('=') || name.chars().any(char::is_control) {
                return Err(private::unknown("a name in its settings cannot be turned off"));
            }
            settings.push(format!("branch.{name}.mergeOptions="));
        }
    }
    let ssh = match &named.ssh {
        None => Some("ssh".to_owned()),
        Some(command) => plain_ssh(command, root, until),
    };
    if ssh.is_none() && Instant::now() >= until {
        return Err(late());
    }
    check_remote(root, args, &named, ssh.is_some(), until)?;
    let mut protocols = String::from("http:https:git");
    if ssh.is_some() {
        protocols.push_str(":ssh");
    }
    if !named.other_end {
        protocols.push_str(":file");
    }
    let mut environment: Vec<(&'static str, OsString)> = vec![
        ("GIT_ALLOW_PROTOCOL", protocols.into()),
        ("GIT_SSH_COMMAND", ssh.unwrap_or_else(|| "false".into()).into()),
        ("GIT_SSH_VARIANT", "ssh".into()),
        ("GIT_PROXY_COMMAND", "".into()),
        ("GIT_ASKPASS", "false".into()),
        ("SSH_ASKPASS", "false".into()),
    ];
    let mut index = None;
    if index_only {
        // Here Git looks for changed files too, through the filters. Only the
        // index is needed, so it gets no files to read. A commit changes no
        // entry, so the project keeps its own index. As with Git's own commit,
        // nobody else can commit from the copy of the index to the end.
        let places = ask(root, &["rev-parse", "--absolute-git-dir", "--git-path", "index"], false, until)?;
        let [folder, place] = places.lines().collect::<Vec<_>>()[..] else {
            return Err(private::unknown("its place is not readable"));
        };
        let own = private::Index::copy(root.join(place), true)?;
        environment.push(("GIT_DIR", folder.into()));
        environment.push(("GIT_WORK_TREE", git_path(&own.empty()).into()));
        environment.push(("GIT_INDEX_FILE", git_path(&own.path()).into()));
        index = Some(own);
    }
    if let Some(path) = absolute_path(std::env::var_os("PATH").unwrap_or_default())? {
        environment.push(("PATH", path));
    }
    Ok(Some(Rules { settings, environment, index, publish: unstages(args) }))
}

/// A commit of what is staged, and of nothing in the files.
fn commits_the_index(args: &[&str]) -> bool {
    matches!(args, ["-c", _, "commit", "--no-verify", "--no-gpg-sign", "-m", _])
}

/// Files of the last commit back into the index, and nothing in the files.
fn unstages(args: &[&str]) -> bool {
    matches!(args, ["reset", "--quiet", "HEAD"] | ["reset", "--quiet", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"])
}

fn refused() -> ProjectsError {
    ProjectsError::new(409, REFUSED, REFUSED)
}

/// An entry of PATH that is not a full path means the project's folder.
fn absolute_path(path: OsString) -> ProjectsResult<Option<OsString>> {
    let all = std::env::split_paths(&path).collect::<Vec<_>>();
    if all.iter().all(|folder| folder.is_absolute()) {
        return Ok(None);
    }
    std::env::join_paths(all.iter().filter(|folder| folder.is_absolute()))
        .ok()
        .filter(|path| !path.is_empty())
        .map(Some)
        .ok_or_else(|| private::unknown("the PATH of this computer has no full path"))
}

fn late() -> ProjectsError {
    error("git_timed_out", "Git did not answer in time. Retry after the local Git operation has finished.")
}
/// Asks the file system on a thread of its own, because a folder of another
/// computer can leave the question without an answer. The thread holds nothing
/// that anyone waits for, and it ends with its answer.
fn within<T: Send + 'static>(until: Instant, ask: impl FnOnce() -> T + Send + 'static) -> ProjectsResult<T> {
    if Instant::now() >= until {
        return Err(late());
    }
    let (answer, wait) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("git-folder-question".into())
        .spawn(move || { let _ = answer.send(ask()); })
        .map_err(|_| late())?;
    let left = until.saturating_duration_since(Instant::now());
    wait.recv_timeout(left).map_err(|_| late())
}

/// The ssh programs of the system and of the installed Git.
fn trusted_ssh() -> Vec<PathBuf> {
    if !cfg!(windows) {
        return ["/usr/bin/ssh", "/usr/local/bin/ssh"].map(PathBuf::from).to_vec();
    }
    let system = std::env::var_os("SystemRoot").map(|root| PathBuf::from(root).join("System32/OpenSSH/ssh.exe"));
    // `cmd/git.exe` or `mingw64/bin/git.exe` in the folder of Git.
    let git = trusted_executable().ok().into_iter()
        .flat_map(|git| git.ancestors().skip(2).take(2).map(|top| top.join("usr/bin/ssh.exe")).collect::<Vec<_>>())
        .filter(|ssh| ssh.is_file());
    system.into_iter().chain(git).collect()
}

/// The project's `core.sshCommand`, built again from its parts when it is a
/// plain call of ssh with a key of this computer.
fn plain_ssh(command: &str, project: &Path, until: Instant) -> Option<String> {
    let trusted = trusted_ssh();
    let project = project.canonicalize().ok()?;
    let word = |path: &Path| {
        let text = git_path(path).replace(std::path::MAIN_SEPARATOR, "/");
        (!text.contains(['\'', '\u{fffd}']) && !text.chars().any(char::is_control)).then(|| format!("'{text}'"))
    };
    // The whole path in quotes, as one with a space is written. It has to be
    // a known one, so nothing in it can mean anything else.
    let quoted = ['"', '\''].iter().find_map(|quote| {
        let (path, rest) = command.trim_start().strip_prefix(*quote)?.split_once(*quote)?;
        let same = |known: &&PathBuf| {
            let known = git_path(known).replace(std::path::MAIN_SEPARATOR, "/");
            known == path || cfg!(windows) && known.eq_ignore_ascii_case(path)
        };
        let known = trusted.iter().find(same).filter(|known| !known.starts_with(&project))?;
        (rest.is_empty() || rest.starts_with(' ')).then(|| (known.clone(), format!("ssh{rest}")))
    });
    let parts = match quoted {
        Some((program, rest)) => {
            let mut parts = ssh_command::plain(&rest, &project, &trusted)?;
            parts.program = Some(program);
            parts
        }
        None => ssh_command::plain(command, &project, &trusted)?,
    };
    let mut built = match &parts.program {
        None => "ssh".to_owned(),
        Some(program) => word(program)?,
    };
    if let Some(key) = &parts.key {
        let key = match key.strip_prefix("~/") {
            Some(rest) => PathBuf::from(std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?).join(rest),
            None => PathBuf::from(key),
        };
        // Where it really is: not in the project behind a link, and not on
        // another computer behind a drive letter.
        let asked = key.clone();
        let real = within(until, move || asked.canonicalize().ok().filter(|real| real.is_file())).ok()??;
        if real.starts_with(&project) {
            return None;
        }
        if real.to_string_lossy().starts_with(r"\\?\UNC\") || real.to_string_lossy().starts_with("//") {
            return None;
        }
        built.push_str(&format!(" -i {}", word(&key)?));
    }
    if let Some(port) = parts.port {
        built.push_str(&format!(" -p {port}"));
    }
    if let Some(only) = parts.identities_only {
        built.push_str(if only { " -o IdentitiesOnly=yes" } else { " -o IdentitiesOnly=no" });
    }
    Some(built)
}

#[derive(Debug, PartialEq)]
enum Remote {
    Ssh,
    Folder(String),
    /// A folder that Git can find elsewhere than we would.
    Unclear,
    Other,
}
/// A folder written in one of the ways that mean the same to Git, to its shell
/// on Windows and to us.
fn folder(path: &str, windows: bool) -> Remote {
    let bytes = path.as_bytes();
    let slash = |at: usize| bytes.get(at).is_some_and(|b| *b == b'/' || windows && *b == b'\\');
    // Windows drops a dot or a space at the end of a name; Git does not.
    let cut = |name: &str| name.ends_with(['.', ' ']) && ![".", ".."].contains(&name);
    let clear = if path.is_empty() || path.starts_with('~') {
        false
    } else if !windows {
        true
    } else if path.split(['/', '\\']).any(cut) {
        false
    } else if bytes.get(1) == Some(&b':') {
        // `C:name` is a folder of whoever asks.
        bytes[0].is_ascii_alphabetic() && slash(2) && !path[2..].contains(':')
    } else {
        // `/c/name` and `/proc/...` exist only for Git's shell; two slashes
        // and a name are a network address. Git reads a third slash as two,
        // and `//./` and `//?/` are not names of folders.
        let network = slash(1) && bytes.get(2).is_some_and(|b| !b"/\\.?".contains(b));
        (!slash(0) || network) && !path.contains(':')
    };
    if clear { Remote::Folder(path.to_owned()) } else { Remote::Unclear }
}
/// The text of a `file:` address, with `%20` and the like read as Git does.
fn decoded(text: &str) -> Option<String> {
    let mut parts = text.split('%');
    let mut out = parts.next()?.as_bytes().to_vec();
    for part in parts {
        let code = part.get(..2).filter(|code| code.bytes().all(|b| b.is_ascii_hexdigit()))?;
        out.push(u8::from_str_radix(code, 16).ok().filter(|b| !b.is_ascii_control())?);
        out.extend_from_slice(part[2..].as_bytes());
    }
    String::from_utf8(out).ok()
}
/// The kind of an address as Git tells them apart (`url_is_local_not_ssh`).
fn remote(address: &str, windows: bool) -> Remote {
    if let Some((scheme, rest)) = address.split_once("://") {
        return match scheme.to_ascii_lowercase().as_str() {
            "ssh" | "git+ssh" | "ssh+git" => Remote::Ssh,
            "file" => {
                let Some(path) = decoded(rest) else { return Remote::Unclear };
                match path.strip_prefix('/') {
                    Some(drive) if windows && drive.as_bytes().get(1) == Some(&b':') => folder(drive, windows),
                    Some(more) if windows || !more.starts_with('/') => folder(&path, windows),
                    // `file://computer/share/...`
                    None if windows => folder(&format!("//{path}"), windows),
                    _ => Remote::Unclear,
                }
            }
            _ => Remote::Other,
        };
    }
    if address.split_once("::").is_some_and(|(helper, _)| !helper.is_empty() && helper.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) {
        return Remote::Other;
    }
    let drive = windows && address.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && address.as_bytes().get(1) == Some(&b':');
    match address.find(':') {
        Some(colon) if !drive && address.find('/').is_none_or(|slash| colon < slash) => Remote::Ssh,
        _ => folder(address, windows),
    }
}

fn check_remote(root: &Path, args: &[&str], named: &Named, ssh: bool, until: Instant) -> ProjectsResult<()> {
    let (name, push) = match args {
        ["fetch", name] | ["fetch", "--", name, _] => (*name, false),
        [before @ .., name, _] if before == super::remote::BRANCHES => (*name, false),
        ["push", "--porcelain", .., name, _] => (*name, true),
        ["push", name, _] if !name.starts_with('-') => (*name, true),
        ["fetch" | "push" | "pull", ..] => return Err(refused()),
        _ => return Ok(()),
    };
    let mut query = vec!["remote", "get-url", "--all"];
    if push {
        query.push("--push");
    }
    query.push(name);
    // The check of the repositories inside can fetch in them, whatever this
    // address is.
    if named.broken_address || push && named.inside_end {
        return Err(refused());
    }
    for address in ask(root, &query, false, until)?.lines() {
        let allowed = match remote(address, cfg!(windows)) {
            Remote::Ssh if !ssh => {
                return Err(ProjectsError::new(409, SSH_REFUSED, "This project sets its own SSH command, which Codevalanche does not run. Use your Git client for this remote."));
            }
            Remote::Ssh => true,
            Remote::Folder(_) | Remote::Unclear if named.other_end => false,
            Remote::Unclear => !push,
            Remote::Folder(folder) if push => !in_project(root, &folder, until)?,
            _ => true,
        };
        if !allowed {
            return Err(refused());
        }
    }
    Ok(())
}

/// A push starts the hooks of the repository it reaches, and one inside the
/// project came with the project.
fn in_project(root: &Path, folder: &str, until: Instant) -> ProjectsResult<bool> {
    let place = |what: &str| -> ProjectsResult<PathBuf> {
        Ok(root.join(ask(root, &["rev-parse", what], false, until)?.trim_end_matches(['\r', '\n'])))
    };
    let (top, common) = (place("--show-toplevel")?, place("--git-common-dir")?);
    let (root, folder) = (root.to_path_buf(), folder.to_owned());
    within(until, move || leads_inside(&root, &top, &common, &folder))?
}
fn leads_inside(root: &Path, top: &Path, common: &Path, folder: &str) -> ProjectsResult<bool> {
    let common = common.canonicalize()?;
    let mut project = vec![root.canonicalize()?, top.canonicalize()?, common.clone()];
    // Git reads a relative address from the top of the files.
    let from = if project[0].starts_with(&project[1]) { top } else { root };
    // The main folder, when this one is a copy.
    if common.ends_with(".git") {
        project.extend(common.parent().map(Path::to_path_buf));
    }
    let number = |path: &Path| {
        crate::registry::capture_folder_identity(path).map(|v| (v["device"].clone(), v["inode"].clone()))
    };
    let numbers = project.iter().filter_map(|at| number(at)).collect::<Vec<_>>();
    // The names Git tries.
    let found = ["", "/.git", ".git", ".git/.git"].iter()
        .filter_map(|end| from.join(format!("{folder}{end}")).canonicalize().ok())
        .collect::<Vec<_>>();
    if found.is_empty() {
        // Git may still find one, in a place not known here.
        return Err(ProjectsError::new(500, "git_command_failed", format!("fatal: '{folder}' does not appear to be a git repository")));
    }
    Ok(found.iter().any(|real| {
        // A file sends Git on to another folder.
        real.is_file() || project.iter().any(|at| real.starts_with(at))
            // A share of this computer has another name for the same folder.
            || real.ancestors().any(|at| number(at).is_some_and(|n| numbers.contains(&n)))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::private_tests::{git, project};

    fn until() -> Instant {
        Instant::now() + std::time::Duration::from_secs(30)
    }

    #[test]
    fn addresses_are_told_apart_as_git_does() {
        let folder = |path: &str| Remote::Folder(path.into());
        for (address, windows, kind) in [
            ("ssh://host/a", true, Remote::Ssh),
            ("git@host:team/a.git", false, Remote::Ssh),
            ("host:a", false, Remote::Ssh),
            ("[::1]:a", false, Remote::Ssh),
            ("C:/a", true, folder("C:/a")),
            ("C:/a", false, Remote::Ssh),
            ("./a:b", false, folder("./a:b")),
            ("../a", true, folder("../a")),
            ("file:///C:/a", true, folder("C:/a")),
            ("file:///a", false, folder("/a")),
            (r"\\host\share\a", true, folder(r"\\host\share\a")),
            ("//host/share/a", true, folder("//host/share/a")),
            ("inner.git", true, folder("inner.git")),
            ("./../a", true, folder("./../a")),
            ("E:inner.git", true, Remote::Unclear),
            ("///host/share/a", true, Remote::Unclear),
            ("//?/UNC/host/share/a", true, Remote::Unclear),
            ("//./UNC/host/share/a", true, Remote::Unclear),
            ("C:/a.", true, Remote::Unclear),
            ("C:/a /b", true, Remote::Unclear),
            ("../a.../b", true, Remote::Unclear),
            ("C:/a:b", true, Remote::Unclear),
            ("../a.", false, folder("../a.")),
            ("/e/work/inner.git", true, Remote::Unclear),
            ("/proc/cygdrive/e/inner.git", true, Remote::Unclear),
            ("file:///e/work/inner.git", true, Remote::Unclear),
            ("file://E:/work/inner.git", true, Remote::Unclear),
            ("file://word/full/path", false, Remote::Unclear),
            ("file:////host/a", false, Remote::Unclear),
            ("file:///a%2fb", false, folder("/a/b")),
            ("file:///a%20b/%C8%99", false, folder("/a b/\u{219}")),
            ("file:///C:/a%20b", true, folder("C:/a b")),
            ("file:///C%3A/in%2Egit", true, folder("C:/in.git")),
            ("file:///C:/a%2520b", true, folder("C:/a%20b")),
            ("file://host/share/a%20b", true, folder("//host/share/a b")),
            ("file:////host/share/a", true, folder("//host/share/a")),
            ("file://///host/share/a", true, Remote::Unclear),
            ("file:///C:/a%2E", true, Remote::Unclear),
            ("file:///C:/a%0Ab", true, Remote::Unclear),
            ("file:///C:/a%00", true, Remote::Unclear),
            ("file:///C:/a%2", true, Remote::Unclear),
            ("file:///C:/a%+2b", true, Remote::Unclear),
            ("file:///C:/a%FF", true, Remote::Unclear),
            ("~/inner.git", false, Remote::Unclear),
            ("https://host/a", true, Remote::Other),
            ("ext::sh -c x", true, Remote::Other),
        ] {
            assert_eq!(remote(address, windows), kind, "{address}");
        }
    }

    #[test]
    fn a_plain_ssh_command_is_built_again_and_any_other_is_refused() {
        let dir = project();
        let root = dir.path().join("work");
        for place in [dir.path(), root.as_path()] {
            std::fs::write(place.join("id"), "x").unwrap();
        }
        let key = git_path(&dir.path().join("id").canonicalize().unwrap()).replace('\\', "/");
        let own = git_path(&root.join("id").canonicalize().unwrap()).replace('\\', "/");
        assert_eq!(plain_ssh("ssh", &root, until()).as_deref(), Some("ssh"));
        // A folder name with a character the parser refuses proves nothing here.
        if !key.contains(['~', ' ']) {
            assert_eq!(plain_ssh(&format!("ssh -p 22 -i {key} -o IdentitiesOnly=yes"), &root, until()),
                Some(format!("ssh -i '{key}' -p 22 -o IdentitiesOnly=yes")));
        }
        for known in trusted_ssh() {
            let path = git_path(&known).replace(std::path::MAIN_SEPARATOR, "/");
            for quote in ['"', '\''] {
                assert_eq!(plain_ssh(&format!("{quote}{path}{quote} -p 22"), &root, until()), Some(format!("'{path}' -p 22")));
                assert_eq!(plain_ssh(&format!("{quote}{path}{quote}x"), &root, until()), None);
                assert_eq!(plain_ssh(&format!("{quote}{path}{quote} -p 22; other"), &root, until()), None);
                assert_eq!(plain_ssh(&format!("{quote}{path}.other{quote}"), &root, until()), None);
            }
        }
        for command in [format!("ssh -i {own}"), format!("ssh -i {key}.none"), "ssh; other".into(), "tools/ssh".into()] {
            assert_eq!(plain_ssh(&command, &root, until()), None, "{command}");
        }
        git(&root, &["remote", "add", "far", "ssh://127.0.0.1:1/a.git"]);
        git(&root, &["config", "core.sshCommand", "ssh; other"]);
        assert_eq!(rules(&root, &["fetch", "far"], until()).err().map(|e| e.code).as_deref(), Some(SSH_REFUSED));
        git(&root, &["config", "core.sshCommand", "ssh -p 22"]);
        let rules = rules(&root, &["fetch", "far"], until()).unwrap().unwrap();
        assert!(rules.environment().any(|(name, value)| name == "GIT_SSH_COMMAND" && value == "ssh -p 22"));
    }

    #[test]
    fn a_filter_of_a_nested_repository_stops_only_what_would_start_it() {
        let dir = project();
        let root = dir.path().join("work");
        let inner = root.join("a/in");
        super::super::private_tests::repository(&inner);
        git(&root, &["add", "a/in"]);
        git(&root, &["commit", "-qm", "nested"]);
        assert!(rules(&root, &["add", "-A"], until()).is_ok());
        git(&inner, &["config", "filter.f.clean", "false"]);
        assert_eq!(rules(&root, &["add", "-A"], until()).err().map(|e| e.code).as_deref(), Some("external_filter_blocked"));
        for args in [&["switch", "main"][..], &["commit", "-m", "x"], &["reset", "--quiet", "HEAD"]] {
            assert!(rules(&root, args, until()).is_ok(), "{args:?}");
        }
        std::fs::write(root.join("note.txt"), "changed\n").unwrap();
        // A push asks them only when the project says so.
        git(&inner, &["config", "remote.far.uploadpack", "x"]);
        git(dir.path(), &["init", "-q", "--bare", "elsewhere"]);
        git(&root, &["remote", "add", "folder", "../elsewhere"]);
        let push = ["push", "--porcelain", "folder", "main"];
        assert!(rules(&root, &push, until()).is_ok());
        git(&root, &["config", "push.recurseSubmodules", "on-demand"]);
        for address in ["../elsewhere", "https://example.invalid/a.git"] {
            git(&root, &["remote", "set-url", "folder", address]);
            assert_eq!(rules(&root, &push, until()).err().map(|e| e.code).as_deref(), Some(REFUSED), "{address}");
        }
        assert!(super::super::commit_initial_files(&root, "x", &["note.txt".into()]).unwrap().is_none());
    }

    #[test]
    fn what_cannot_be_turned_off_stops_the_command() {
        for (key, args) in [
            ("hook.a=b.command", &["commit", "-m", "x"][..]),
            ("filter.a=b.clean", &["add", "-A"][..]),
            ("includeIf.onbranch:other.path", &["switch", "other"][..]),
        ] {
            let dir = project();
            let root = dir.path().join("work");
            assert!(rules(&root, args, until()).is_ok());
            git(&root, &["config", key, "x"]);
            assert!(rules(&root, args, until()).is_err(), "{key}");
            assert!(rules(&root, &["status"], until()).unwrap().is_none());
        }
    }

    const COMMIT: [&str; 7] = ["-c", "user.useConfigOnly=true", "commit", "--no-verify", "--no-gpg-sign", "-m", "x"];
    const UNSTAGE: [&str; 3] = ["reset", "--quiet", "HEAD"];

    /// A project with a filter and a staged file, and its index and lock.
    fn staged() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let dir = project();
        let root = dir.path().join("work");
        for (key, value) in [("filter.f.clean", "cat"), ("user.name", "t"), ("user.email", "t@t"), ("core.autocrlf", "false")] {
            git(&root, &["config", key, value]);
        }
        std::fs::write(root.join("note.txt"), "staged\n").unwrap();
        git(&root, &["add", "note.txt"]);
        let (index, lock) = (root.join(".git/index"), root.join(".git/index.lock"));
        (dir, root, index, lock)
    }

    fn head(root: &Path) -> String {
        ask(root, &["rev-parse", "HEAD"], false, until()).unwrap()
    }
    fn go(root: &Path, args: &[&str], rules: &Rules, time: std::time::Duration) -> ProjectsResult<Vec<u8>> {
        let place = Place::Project { index: None, trusted: false, rules: Some(rules) };
        execute_index_capture(root, args, None, false, time, Keep::All, &BTreeMap::new(), &place)
    }

    #[test]
    fn another_commit_during_ours_fails_and_loses_nothing() {
        for args in [&COMMIT[..], &UNSTAGE[..]] {
            let (_dir, root, _, lock) = staged();
            let before = head(&root);
            let text = |at: &str| ask(&root, &["show", &format!("{at}:note.txt")], false, until()).unwrap();
            std::fs::write(root.join("note.txt"), "of the other\n").unwrap();
            let held = rules(&root, args, until()).unwrap().unwrap();
            assert!(lock.is_file());
            let other = crate::git::private_tests::plain(&root, &["commit", "-qam", "other"]);
            assert!(!other.status.success() && String::from_utf8_lossy(&other.stderr).contains("index.lock"));
            assert_eq!(head(&root), before);
            go(&root, args, &held, std::time::Duration::from_secs(30)).unwrap();
            held.finish().unwrap();
            assert!(!lock.exists());
            let ours = head(&root);
            if args == COMMIT {
                assert_eq!((text("HEAD"), text("HEAD~1")), ("staged\n".into(), "first\n".into()));
            } else {
                assert_eq!((&ours, text("HEAD"), text("")), (&before, "first\n".into(), "first\n".into()));
            }
            // The other one tries again, and has both.
            git(&root, &["commit", "-qam", "other"]);
            assert_eq!(text("HEAD"), "of the other\n");
            assert_eq!(ask(&root, &["rev-parse", "HEAD~1"], false, until()).unwrap(), ours);
        }
    }

    #[test]
    fn our_lock_goes_after_every_error_and_the_lock_of_another_stays() {
        for args in [&COMMIT[..], &UNSTAGE[..]] {
            let (_dir, root, index, lock) = staged();
            let was = (std::fs::read(&index).unwrap(), head(&root));
            let same = || (std::fs::read(&index).unwrap(), head(&root)) == was;
            std::fs::write(&lock, "another").unwrap();
            assert_eq!(crate::git::run(&root, args).err().map(|e| e.code).as_deref(), Some("git_command_failed"));
            assert!(same() && std::fs::read_to_string(&lock).unwrap() == "another");
            std::fs::remove_file(&lock).unwrap();

            let held = rules(&root, args, until()).unwrap().unwrap();
            let late = go(&root, args, &held, std::time::Duration::ZERO);
            assert_eq!(late.err().map(|e| e.code).as_deref(), Some("git_timed_out"));
            assert!(lock.exists());
            drop(held);
            assert!(!lock.exists() && same(), "out of time");

            let stopped = std::panic::catch_unwind(|| {
                let _held = rules(&root, args, until()).unwrap().unwrap();
                panic!("on purpose");
            });
            assert!(stopped.is_err() && !lock.exists() && same(), "a panic");

            // The project's index changed by something that asks for no lock.
            let held = rules(&root, args, until()).unwrap().unwrap();
            std::fs::write(&index, "x").unwrap();
            assert_eq!(held.finish().is_err(), args == UNSTAGE);
            assert!(!lock.exists() && std::fs::read(&index).unwrap() == b"x");
            std::fs::remove_file(&index).unwrap();
            assert!(rules(&root, args, until()).is_err() && !lock.exists(), "no index to copy");
        }
        // One that ends well, and one that Git refuses.
        let (_dir, root, _, lock) = staged();
        crate::git::run(&root, &UNSTAGE).unwrap();
        assert!(!lock.exists());
        assert!(crate::git::run(&root, &COMMIT).is_err() && !lock.exists(), "nothing is staged");
    }

    #[cfg(windows)]
    #[test]
    fn an_index_that_another_program_keeps_open_stays_as_it_was() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_dir, root, index, lock) = staged();
        let before = std::fs::read(&index).unwrap();
        let held = rules(&root, &UNSTAGE, until()).unwrap().unwrap();
        // Others may read it, and not replace it.
        let open = std::fs::File::options().read(true).share_mode(1).open(&index).unwrap();
        assert!(held.finish().is_err());
        assert!(!lock.exists() && std::fs::read(&index).unwrap() == before);
        drop(open);
        crate::git::run(&root, &UNSTAGE).unwrap();
        assert!(std::fs::read(&index).unwrap() != before);
    }

    #[test]
    fn an_address_that_can_mean_two_things_gets_no_push() {
        let dir = project();
        let root = dir.path().join("work");
        git(&root, &["init", "-q", "--bare", "in.git"]);
        git(dir.path(), &["init", "-q", "--bare", "out.git"]);
        let push = |address: &str| {
            git(&root, &["config", "remote.o.url", address]);
            rules(&root, &["push", "--porcelain", "o", "main"], until()).err().map(|e| e.code)
        };
        let out = git_path(&dir.path().join("out.git")).replace('\\', "/");
        let address = format!("file:///{}", out.trim_start_matches('/'));
        for good in ["../out.git", "../out", out.as_str(), &address, &address.replace("out", "%6Fut")] {
            assert_eq!(push(good), None, "{good}");
        }
        let inside = address.replace("out", "work/%69n");
        for bad in ["in.git", "./in", "x\nin.git", "~/in.git", &inside] {
            assert_eq!(push(bad).as_deref(), Some(REFUSED), "{bad:?}");
        }
    }

    #[test]
    fn a_question_without_an_answer_ends_in_time() {
        // Without the limit the question gives up by itself and is answered.
        let (never, answer) = std::sync::mpsc::channel::<()>();
        let asked = within(Instant::now() + std::time::Duration::from_millis(20), move || {
            let _ = answer.recv_timeout(std::time::Duration::from_secs(10));
        });
        assert_eq!(asked.err().map(|e| e.code).as_deref(), Some("git_timed_out"));
        drop(never);
        assert_eq!(within(until(), || 7).ok(), Some(7));
        // The key of ssh is looked for in the same way.
        let dir = project();
        let key = dir.path().join("id");
        std::fs::write(&key, "x").unwrap();
        let key = git_path(&key.canonicalize().unwrap()).replace('\\', "/");
        if !key.contains(['~', ' ']) {
            let command = format!("ssh -i {key}");
            assert!(plain_ssh(&command, &dir.path().join("work"), until()).is_some());
            assert_eq!(plain_ssh(&command, &dir.path().join("work"), Instant::now()), None);
        }
    }

    #[test]
    fn a_push_needs_a_folder_that_is_found_outside_the_project() {
        let dir = project();
        let root = dir.path().join("work");
        git(&root, &["init", "-q", "--bare", "in.git"]);
        git(dir.path(), &["init", "-q", "--bare", "out.git"]);
        git(&root, &["worktree", "add", "-q", "-b", "copy", "../copy"]);
        std::fs::create_dir(root.join("sub")).unwrap();
        let inside = git_path(&root.join("in.git")).replace('\\', "/");
        std::fs::create_dir(dir.path().join("door")).unwrap();
        std::fs::write(dir.path().join("door/.git"), format!("gitdir: {inside}\n")).unwrap();
        for (from, address, wanted) in [
            ("work", "../out.git", None),
            ("work", "../none.git", Some("git_command_failed")),
            ("work", "../door", Some(REFUSED)),
            ("work/sub", "in.git", Some(REFUSED)),
            ("work/sub", "../out.git", None),
            ("copy", "../out.git", None),
            ("copy", inside.as_str(), Some(REFUSED)),
        ] {
            git(&root, &["config", "remote.o.url", address]);
            let answer = rules(&dir.path().join(from), &["push", "--porcelain", "o", "main"], until());
            assert_eq!(answer.err().map(|e| e.code).as_deref(), wanted, "{from} {address}");
        }
    }

    #[test]
    fn only_full_paths_stay_in_path() {
        let full = if cfg!(windows) { r"C:\a" } else { "/a" };
        let list = |parts: &[&str]| std::env::join_paths(parts).unwrap();
        assert_eq!(absolute_path(list(&[full])).unwrap(), None);
        assert_eq!(absolute_path(list(&[".", full, "", "tools"])).unwrap(), Some(list(&[full])));
        assert!(absolute_path(list(&["."])).is_err());
    }
}
