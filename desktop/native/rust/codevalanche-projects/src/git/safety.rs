//! Executable filters, path validation and discard boundaries.
use super::{
    BTreeSet, CONFIG_READ_TIMEOUT, Path, PathBuf, ProjectsError, ProjectsResult, Value, comparable,
    error, execute, filter_refusal, inspect_config, json, run, trusted_executable,
};

pub(super) fn executable_filters(root: &Path) -> bool {
    // Settings that cannot be read are not settings without a filter.
    let Ok(names) = trusted_executable()
        .and_then(|exe| inspect_config(&exe, root, r"^filter\..*\.(clean|smudge|process)$", CONFIG_READ_TIMEOUT))
    else {
        return true;
    };
    if names.trim().is_empty() {
        return false;
    }
    if run(
        root,
        &[
            "config",
            "--includes",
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
pub(super) fn external_filter_refusal(root: &Path) -> ProjectsError {
    let names = (|| -> ProjectsResult<Vec<String>> {
        let local = run(
            root,
            &[
                "config",
                "--includes",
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

pub(super) fn path_arg(v: &Value) -> ProjectsResult<String> {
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
            super::texts::INVALID_CHANGE_PATH,
        ));
    }
    Ok(p)
}

/// A folder as Git reads it in `GIT_CEILING_DIRECTORIES`: without Windows'
/// verbatim prefix (`\\?\C:\..`, `\\?\UNC\..`), which Git does not match.
pub(super) fn ceiling_text(path: &Path) -> String {
    let s = path.to_string_lossy();
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        git_path(path)
    }
}
pub(super) fn git_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\")
        .map(str::to_string)
        .unwrap_or_else(|| s.into_owned())
}

pub(super) fn file_signature(file:&std::fs::File)->Option<String>{
    let (dev,ino,mode,size,mtime,ctime,birth)=crate::file_identity::file_signature_parts(file)?;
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
