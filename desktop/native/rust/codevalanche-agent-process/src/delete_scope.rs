//! Scope check for delete commands observed before a mediated shell launch.

use crate::delete_blocks;
use std::{
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

/// A lone `\` that ends a line outside Windows: Bash goes on with the next
/// line, for PowerShell it is the root folder.
const NEXT_LINE: &str = "\\\n";

pub(crate) fn name(token: &str) -> String {
    let name = token.rsplit(['\\', '/']).next().unwrap_or(token).to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_owned()
}

/// Outside Windows `\` divides folders in PowerShell and escapes in Bash, and
/// the text does not say which shell reads it. It divides here; `None` when
/// going up depends on it.
fn divided(value: &str) -> Option<String> {
    let Some(at) = value.find('\\') else { return Some(value.to_owned()) };
    let part = &value[value[..at].rfind('/').map_or(0, |slash| slash + 1)..];
    let up = |text: String| text.split('/').any(|part| part == "..");
    (!up(part.replace('\\', "/")) && !up(part.replace('\\', ""))).then(|| value.replace('\\', "/"))
}

/// A space inside a name, for the time a command is read; private to Unicode.
const SPACE: &str = "\u{e000}";

/// The path `value` names from `cwd`; `None` when it cannot be known, or when
/// the two readings of `\` name one in the project and one outside that exists:
/// in Bash `/work/app\ old` is the project's neighbour, not a folder in it.
pub(crate) fn known_path(workspace: &ProjectFolders, cwd: &Path, value: &str) -> Option<PathBuf> {
    let value = &value.replace(SPACE, " ");
    let path = divided_path(cwd, value)?;
    if cfg!(windows) || !value.contains('\\') {
        return Some(path);
    }
    let covered = |path: &Path| physical_path(path).is_some_and(|path| workspace.covers(&path));
    let escaped = cwd.join(value.replace('\\', ""));
    let beside = || escaped.ancestors().any(|folder| !path.starts_with(folder) && std::fs::symlink_metadata(folder).is_ok());
    (covered(&path) == covered(&escaped) || !beside()).then_some(path)
}

fn divided_path(cwd: &Path, value: &str) -> Option<PathBuf> {
    if value.is_empty() || value.starts_with('~') || value.contains(['\0', '$', '%', '*', '?', '{', '}']) {
        return None;
    }
    let value = if cfg!(windows) { value.to_owned() } else { divided(value)? };
    let path = Path::new(&value);
    if path.is_absolute() {
        return Some(path.to_path_buf());
    }
    if path.has_root() || matches!(path.components().next(), Some(Component::Prefix(_))) {
        return None;
    }
    Some(cwd.join(path))
}

/// Resolve the physical path of an existing target or of its closest existing
/// ancestor. The remaining components cannot change directories.
fn physical_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    for ancestor in path.ancestors() {
        match std::fs::canonicalize(ancestor) {
            Ok(resolved) => {
                let tail = path.strip_prefix(ancestor).ok()?;
                return tail.components()
                    .all(|part| matches!(part, Component::Normal(_)))
                    .then(|| resolved.join(tail));
            }
            // P23: an entry that exists but does not resolve is a dangling link;
            // it would lead outside the moment its target appears.
            Err(_) if std::fs::symlink_metadata(ancestor).is_ok() => return None,
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    None
}

pub(crate) fn targets(args: &[String]) -> Vec<&str> {
    let mut positional = false;
    let mut paths = Vec::new();
    for token in args {
        if matches!(token.as_str(), ">" | ">>") {
            break;
        }
        if !positional && token == "--" {
            positional = true;
            continue;
        }
        if !positional {
            if let Some((key, value)) = token.split_once([':', '=']) {
                if matches!(key.to_ascii_lowercase().as_str(), "-path" | "-literalpath" | "-literal-path") {
                    paths.push(value);
                    continue;
                }
            }
            if token.starts_with('-')
                || (cfg!(windows) && matches!(token.to_ascii_lowercase().as_str(), "/s" | "/f" | "/q" | "/p" | "/a"))
            {
                continue;
            }
        }
        paths.push(token);
    }
    paths
}

/// Shells, and `su`, which hands `-c` to one.
pub(crate) fn posix(program: &str) -> bool {
    matches!(program, "sh" | "bash" | "zsh" | "dash" | "ash" | "ksh" | "mksh" | "fish" | "su" | "runuser")
}

fn inline_shell_tokens(program: &str, args: &[String]) -> Option<Vec<String>> {
    let posix = posix(program);
    let flags: &[&str] = match program {
        _ if posix => &["-c", "-lc", "-cl"],
        "powershell" | "pwsh" => &["-c", "-command"],
        "cmd" => &["/c", "/k"],
        _ => return None,
    };
    let start = args
        .iter()
        .position(|arg| flags.iter().any(|flag| arg.eq_ignore_ascii_case(flag)))?
        + 1;
    let script = args.get(start)?;
    if posix || args.len() == start + 1 {
        return Some(command_tokens(script, true));
    }
    Some(args[start..].to_vec())
}

/// As [`inline_shell_tokens`], as text and with every spelling of the flag.
pub(crate) fn inline_script(program: &str, args: &[String]) -> Option<String> {
    let flag = |arg: &str| match program {
        _ if posix(program) => arg.starts_with('-') && !arg.starts_with("--") && arg.contains('c'),
        "powershell" | "pwsh" => arg.starts_with("-c") && "-command".starts_with(arg),
        "cmd" => matches!(arg, "/c" | "/k" | "//c" | "//k"),
        _ => false,
    };
    let start = args.iter().position(|arg| flag(&arg.to_ascii_lowercase()))? + 1;
    let end = if posix(program) { start + 1 } else { args.len() };
    Some(args.get(start..end)?.join(" "))
}

pub(crate) fn deletes(program: &str) -> bool {
    matches!(program, "rm" | "rmdir" | "del" | "erase" | "rd" | "remove-item" | "ri" | "unlink")
}

/// `del /s *.log` goes through every folder below, and through the links in
/// them: which files that finds is not known.
pub(crate) fn searches_below(program: &str, args: &[String]) -> bool {
    matches!(program, "del" | "erase") && args.iter().any(|arg| arg.to_ascii_lowercase().split('/').skip(1).any(|option| option == "s")) && targets(args).iter().any(|path| path.contains(['*', '?']))
}

pub(crate) fn moves(program: &str) -> bool {
    matches!(program, "cd" | "chdir" | "set-location" | "pushd" | "popd")
}

/// Whether `word` alone, as `D:`, leads from `here` to another drive.
pub(crate) fn another_drive<'a>(word: &str, mut here: impl Iterator<Item = &'a PathBuf>) -> bool {
    let mut chars = word.chars();
    let (Some(drive), Some(':'), None) = (chars.next(), chars.next(), chars.next()) else { return false };
    drive.is_ascii_alphabetic() && !here.next().is_some_and(|here| here.to_string_lossy().trim_start_matches(r"\\?\").to_ascii_lowercase().starts_with(&word.to_ascii_lowercase()))
}

/// Where a delete may take place: the project, and the folders the person
/// added to it, which have the same limits.
#[derive(Clone, Debug)]
pub struct ProjectFolders {
    root: PathBuf,
    /// The real folders, the project's first. None when that one is not known.
    folders: Vec<PathBuf>,
}

impl ProjectFolders {
    pub fn new(root: &Path, added: impl IntoIterator<Item = PathBuf>) -> Self {
        let mut folders: Vec<_> = physical_path(root).into_iter().collect();
        if !folders.is_empty() {
            for added in added.into_iter().filter_map(|added| physical_path(&added)) {
                // One inside the project is part of it.
                if !folders.iter().any(|folder| added.starts_with(folder)) {
                    folders.push(added);
                }
            }
        }
        Self { root: root.to_path_buf(), folders }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn refuses_delete(&self, command: &str, cwd: &Path) -> bool {
        refuses_delete_with_cwd(command, self, Some(cwd))
    }

    /// As [`Self::refuses_delete`], for a command known to be read by PowerShell.
    pub fn refuses_powershell_delete(&self, command: &str, cwd: &Path) -> bool {
        self.refuses_delete(command, cwd) || delete_blocks::refuses(command, self, Some(self.root.join(cwd)), true)
    }

    /// Whether `path`, a real one, is one of the folders or lies below one. A
    /// folder that has the project in it is not: the project would go with it.
    pub(crate) fn covers(&self, path: &Path) -> bool {
        self.folders.iter().any(|folder| path.starts_with(folder)) && !self.folders.iter().any(|folder| folder != path && folder.starts_with(path))
    }

    pub(crate) fn is_a_folder(&self, path: &Path) -> bool {
        self.folders.iter().any(|folder| folder == path)
    }
}

/// Whether a delete of `paths` is refused: one is the workspace root, lies
/// outside it, or cannot be resolved, or none is named.
pub(crate) fn outside(paths: &[&str], workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    let Some(cwd) = cwd else { return true };
    paths.is_empty() || paths.iter().any(|target| known_path(workspace, cwd, target).is_none_or(|path| !holds(workspace, &path)))
}

/// Whether `path`, once links are followed, lies below the workspace root.
pub(crate) fn holds(workspace: &ProjectFolders, path: &Path) -> bool {
    physical_path(path).is_some_and(|path| workspace.covers(&path) && !workspace.is_a_folder(&path))
}

/// Refuse a recognized delete when its target is the workspace root, lies
/// outside it, or cannot be resolved with the observed working directory.
/// This is a command check, not a filesystem restriction on external tools.
pub fn refuses_delete_outside(command: &str, workspace: &Path, cwd: &Path) -> bool {
    ProjectFolders::new(workspace, []).refuses_delete(command, cwd)
}

pub(crate) fn refuses_robocopy_mirror(args: &[String], workspace: &ProjectFolders, cwd: Option<&Path>) -> bool {
    if args.iter().any(|token| matches!(token.as_str(), "$(" | ")" | "`" | ">" | ">>")) {
        return false;
    }
    if args.iter().any(|arg| arg.eq_ignore_ascii_case("/l")) || !args.iter().any(|arg| {
        arg.eq_ignore_ascii_case("/mir") || arg.eq_ignore_ascii_case("/purge")
    }) {
        return false;
    }
    let Some(destination) = args.get(1) else { return true };
    let path = cwd.and_then(|cwd| known_path(workspace, cwd, destination)).and_then(|path| physical_path(&path));
    path.is_none_or(|path| !workspace.covers(&path))
}

pub(crate) fn refuses_delete_with_cwd(
    command: &str,
    workspace: &ProjectFolders,
    cwd: Option<&Path>,
) -> bool {
    let cwd = cwd.map(|cwd| workspace.root().join(cwd));
    let refused = |command: &str| {
        refuses_delete_tokens(command_tokens(command, true), workspace, cwd.clone())
            || delete_blocks::refuses(command, workspace, cwd.clone(), false)
    };
    // Bash reads `app\ old` as one name, PowerShell as two words.
    refused(command) || !cfg!(windows) && (command.contains(SPACE) || command.contains("\\ ") && refused(&command.replace("\\ ", SPACE)))
}

fn refuses_delete_tokens(tokens: Vec<String>, workspace: &ProjectFolders, cwd: Option<PathBuf>) -> bool {
    let mut scopes = vec![(tokens, cwd)];
    while let Some((tokens, mut cwd)) = scopes.pop() {
        for segment in tokens.split(|token| matches!(token.as_str(), ";" | "|" | "&" | "&&" | "||")) {
            let Some((program, args)) = segment.split_first() else {
                continue;
            };
            if args.is_empty() && another_drive(program, cwd.iter()) {
                cwd = None;
                continue;
            }
            let program = name(program);
            if moves(&program) {
                let path = targets(args);
                cwd = cwd.as_deref()
                    .zip(path.first())
                    .and_then(|(cwd, path)| known_path(workspace, cwd, path));
                continue;
            }
            if let Some(tokens) = inline_shell_tokens(&program, args) {
                // A child shell inherits this directory. Its changes are local.
                scopes.push((tokens, cwd.clone()));
                continue;
            }
            if program == "robocopy" && refuses_robocopy_mirror(args, workspace, cwd.as_deref()) {
                return true;
            }
            let mut paths = targets(args);
            // Not PowerShell's own there. The other reading joins the lines.
            if matches!(program.as_str(), "rm" | "rmdir" | "unlink") && paths.last() == Some(&NEXT_LINE) {
                paths.pop();
                if paths.is_empty() {
                    continue;
                }
            }
            if deletes(&program) && (searches_below(&program, args) || delete_blocks::reaches_outside(&paths, workspace, cwd.as_deref())) {
                return true;
            }
        }
    }
    false
}

pub fn command_tokens(command: &str, shell: bool) -> Vec<String> {
    let chars: Vec<char> = command.chars().collect();
    let (mut out, mut current, mut quote) = (Vec::new(), String::new(), None);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        if let Some(q) = quote {
            if c == q {
                quote = None
            } else {
                current.push(c)
            }
            continue;
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
            continue;
        }
        if cfg!(not(windows)) && shell && c == '\n' && current == "\\" {
            current.push(c); // [`NEXT_LINE`]: which shell reads it decides.
        }
        let special = if shell && c == '$' && chars.get(i) == Some(&'(') {
            i += 1;
            Some("$(".to_owned())
        } else if shell && c == '\n' {
            Some(";".to_owned())
        } else if shell && (c == ')' || c == '`') {
            Some(c.to_string())
        } else if matches!(c, ';' | '|' | '&' | '>') {
            if matches!(c, '&' | '>') && chars.get(i) == Some(&c) {
                i += 1;
                Some(format!("{c}{c}"))
            } else {
                Some(c.to_string())
            }
        } else {
            None
        };
        if c.is_whitespace() || special.is_some() {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            if let Some(s) = special {
                out.push(s)
            }
        } else {
            current.push(c)
        }
    }
    if !current.is_empty() {
        out.push(current)
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_backslash_outside_windows_never_hides_a_folder_above() {
        for (value, read) in [
            ("a.txt", Some("a.txt")),
            ("../a.txt", Some("../a.txt")),
            ("sub\\a.txt", Some("sub/a.txt")),
            ("../project/my\\", Some("../project/my/")),
            ("\\logs", Some("/logs")),
            ("\\", Some("/")),
            ("..\\a.txt", None),
            ("sub\\..\\..\\a.txt", None),
            ("a\\b/../../x", None),
            (".\\./a.txt", None),
        ] {
            assert_eq!(divided(value).as_deref(), read, "{value}");
        }
    }

    /// Read as a divider, the escape would put a neighbour of the project in it.
    #[cfg(not(windows))]
    #[test]
    fn an_escaped_name_beside_the_project_is_outside_it() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("app");
        for folder in ["app/sub", "app/my dir", "app/sub old", "app old", "app-old"] {
            std::fs::create_dir_all(root.path().join(folder)).unwrap();
            std::fs::write(root.path().join(folder).join("f"), "probe").unwrap();
        }
        let app = project.display();
        for refused in [
            format!(r"cd {app}\ old && rm f"), format!(r"(cd {app}\ old; rm f)"), format!(r"pushd {app}\ old && rm f"),
            r"cd ../app\ old && rm f".into(), format!(r"rm {app}\-old/f"), format!(r"cd {app}\-old && rm f"),
            format!(r"find {app}\ old -name f -delete"), format!(r"find {app}\-old -delete"),
            format!(r"ls {app}\-old | xargs rm"), format!(r"ln -s {app}\-old l && rm l/f"),
        ] {
            assert!(refuses_delete_outside(&refused, &project, &project), "{refused}");
        }
        for runs in [
            r"rm my\ dir/f".into(), format!(r"rm {app}/my\ dir/f"), r"cd my\ dir && rm f".into(), format!(r"cd {app}/sub\ old && rm f"),
            r"find sub\ old -name f -delete".into(), r"cd sub && rm a\ b.txt".into(), r"rm sub\\f".into(),
        ] {
            assert!(!refuses_delete_outside(&runs, &project, &project), "{runs}");
        }
    }

    /// PowerShell runs on Linux and macOS too, where `\` still goes up.
    #[cfg(not(windows))]
    #[test]
    fn a_backslash_path_is_judged_outside_windows() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        std::fs::create_dir_all(project.join("sub")).unwrap();
        for file in [project.join("a.txt"), root.path().join("a.txt")] {
            std::fs::write(file, "probe").unwrap();
        }
        let refused = |command: &str| refuses_delete_outside(command, &project, &project);
        for command in [
            "Remove-Item ..\\a.txt",
            "Remove-Item '..\\a.txt'",
            "Remove-Item \"..\\a.txt\"",
            "Remove-Item .\\..\\a.txt",
            "if (Test-Path ..\\a.txt) { Remove-Item ..\\a.txt }",
            "pwsh -c \"Remove-Item ..\\a.txt\"",
            "pwsh -NoProfile -Command \"Remove-Item ..\\a.txt\"",
            "[IO.File]::Delete('..\\a.txt')",
            "Get-ChildItem ..\\*.txt | Remove-Item",
            "Remove-Item sub\\..\\..\\a.txt",
            "Remove-Item \\logs -Recurse",
            "Remove-Item \\",
            "Set-Location ..\\; Remove-Item a.txt",
            "pwsh -c 'if (1) { Remove-Item ..\\a.txt }'",
            "Get-ChildItem ..\\*.log | % { Remove-Item $_.FullName }",
            "rm \\../a.txt",
            "rm -f a.txt \\\n ../a.txt",
            "rm \\\n ../a.txt",
            "rm -f \\\n a.txt \\\n ../a.txt",
            "rm -rf \\\n  sub \\\n  ..\\a.txt",
            "rm \\\n",
            "Remove-Item \\\n",
            "Remove-Item \\\nWrite-Output a.txt",
            "Write-Output \\\nRemove-Item ../a.txt",
            "cd \\\n ..; rm a.txt",
        ] {
            assert!(refused(command), "outside: {command}");
        }
        for command in [
            "Remove-Item sub\\a.txt",
            "Get-ChildItem sub\\*.log | % { Remove-Item $_.FullName }",
            "rm my\\ file.txt",
            "rm -rf sub/my\\ folder/old",
            "rm -f a.txt \\\n sub/b.txt",
            "rm \\\n a.txt",
            "rm -f \\\n  a.txt \\\n  sub/b.txt",
            "rm -rf \\\n  sub \\\n  && echo done",
            "bash -c 'rm -f \\\n a.txt'",
            "cd sub && rm ../my\\ file.txt",
        ] {
            assert!(!refused(command), "inside: {command}");
        }
    }

    #[test]
    fn p23_checks_mirror_destination_in_the_observed_scope() {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("selected");
        let nested = workspace.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let decide = |prefix: &[&str], destination: &str, options: &[&str], cwd: Option<&Path>| {
            let tokens = prefix.iter().copied()
                .chain(["robocopy", "fixture-source", destination])
                .chain(options.iter().copied())
                .map(str::to_owned)
                .collect();
            refuses_delete_tokens(tokens, &ProjectFolders::new(&workspace, []), cwd.map(Path::to_path_buf))
        };
        let mirror = ["/MIR"];
        let preview = ["/MIR", "/L"];
        let composed = ["fixture-readonly", ";"];

        assert!(decide(&[], "../sibling", &mirror, Some(&workspace)));
        assert!(decide(&composed, "../sibling", &mirror, Some(&workspace)));
        assert!(decide(&composed, "child", &mirror, None));
        assert!(!decide(&composed, "child", &mirror, Some(&workspace)));
        assert!(!decide(&composed, "../sibling", &preview, Some(&workspace)));
        assert!(!decide(&composed, "../sibling", &[], Some(&workspace)));
        assert!(!decide(&composed, "..", &mirror, Some(&nested)));
        assert!(!decide(&["cd", "nested", ";"], "..", &mirror, Some(&workspace)));
        assert!(decide(&["cd", "nested", ";"], "../..", &mirror, Some(&workspace)));
    }
}
