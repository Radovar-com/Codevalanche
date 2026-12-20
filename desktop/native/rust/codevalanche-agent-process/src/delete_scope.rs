//! Scope check for delete commands observed before a mediated shell launch.

use std::{
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

fn name(token: &str) -> String {
    let name = token.rsplit(['\\', '/']).next().unwrap_or(token).to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_owned()
}

fn known_path(cwd: &Path, value: &str) -> Option<PathBuf> {
    if value.is_empty() || value.starts_with('~') || value.contains(['\0', '$', '%', '*', '?', '{', '}']) {
        return None;
    }
    let path = Path::new(value);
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

fn targets(args: &[String]) -> Vec<&str> {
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

fn inline_shell_tokens(program: &str, args: &[String]) -> Option<Vec<String>> {
    let posix = matches!(program, "sh" | "bash" | "zsh");
    let flags: &[&str] = match program {
        "sh" | "bash" | "zsh" => &["-c", "-lc", "-cl"],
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

/// Refuse a recognized delete when its target is the workspace root, lies
/// outside it, or cannot be resolved with the observed working directory.
/// This is a command check, not a filesystem restriction on external tools.
pub fn refuses_delete_outside(command: &str, workspace: &Path, cwd: &Path) -> bool {
    refuses_delete_with_cwd(command, workspace, Some(cwd))
}

fn refuses_robocopy_mirror(args: &[String], workspace: &Path, cwd: Option<&Path>) -> bool {
    if args.iter().any(|token| matches!(token.as_str(), "$(" | ")" | "`" | ">" | ">>")) {
        return false;
    }
    if args.iter().any(|arg| arg.eq_ignore_ascii_case("/l")) || !args.iter().any(|arg| {
        arg.eq_ignore_ascii_case("/mir") || arg.eq_ignore_ascii_case("/purge")
    }) {
        return false;
    }
    let Some(destination) = args.get(1) else { return true };
    let Some(root) = physical_path(workspace) else { return true };
    let path = cwd.and_then(|cwd| known_path(cwd, destination)).and_then(|path| physical_path(&path));
    path.is_none_or(|path| !path.starts_with(&root))
}

pub(crate) fn refuses_delete_with_cwd(
    command: &str,
    workspace: &Path,
    cwd: Option<&Path>,
) -> bool {
    let cwd = cwd.map(|cwd| workspace.join(cwd));
    refuses_delete_tokens(command_tokens(command, true), workspace, cwd)
}

fn refuses_delete_tokens(tokens: Vec<String>, workspace: &Path, cwd: Option<PathBuf>) -> bool {
    let mut scopes = vec![(tokens, cwd)];
    while let Some((tokens, mut cwd)) = scopes.pop() {
        for segment in tokens.split(|token| matches!(token.as_str(), ";" | "|" | "&" | "&&" | "||")) {
            let Some((program, args)) = segment.split_first() else {
                continue;
            };
            let program = name(program);
            if matches!(program.as_str(), "cd" | "chdir" | "set-location" | "pushd" | "popd") {
                let path = targets(args);
                cwd = cwd.as_deref()
                    .zip(path.first())
                    .and_then(|(cwd, path)| known_path(cwd, path));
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
            if !matches!(program.as_str(), "rm" | "rmdir" | "del" | "erase" | "rd" | "remove-item" | "ri" | "unlink") {
                continue;
            }
            let Some(root) = physical_path(workspace) else { return true };
            let Some(cwd) = cwd.as_deref() else { return true };
            let paths = targets(args);
            if paths.is_empty() || paths.iter().any(|target| {
                let path = known_path(cwd, target).and_then(|path| physical_path(&path));
                path.is_none_or(|path| path == root || !path.starts_with(&root))
            }) {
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
            refuses_delete_tokens(tokens, &workspace, cwd.map(Path::to_path_buf))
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
