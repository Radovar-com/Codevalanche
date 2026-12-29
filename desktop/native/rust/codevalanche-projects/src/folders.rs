//! Directory-only picker discovery, with lexical and resolved containment checks.
use crate::{preferences, registry, ProjectsContext, ProjectsResult};
use crate::files::reply::{self, No, Writer, Yes};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
const FOLDER_PATH_KEY: &str = "path";
const FOLDER_PATH_SCALARS: usize = 32768;
const FOLDER_LIST_LIMIT: usize = 400;
const FOLDER_GROUP_KINDS: [&str; 3] = ["pc", "mac", "system"];

fn inside(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| path == r || path.starts_with(r))
}
fn refuse(reason: &str, message: &str) -> Value {
    Writer::<reply::BrowseFolders>::send(reply::FolderRefusal {
        ok: No, reason: reason.into(), message: message.into(),
    })
}
fn compare_names(a: &str, b: &str) -> std::cmp::Ordering {
    use icu_collator::options::{CollatorOptions, Strength};
    static COLLATOR: std::sync::OnceLock<icu_collator::CollatorBorrowed<'static>> =
        std::sync::OnceLock::new();
    COLLATOR
        .get_or_init(|| {
            let mut options = CollatorOptions::default();
            options.strength = Some(Strength::Primary);
            icu_collator::Collator::try_new(Default::default(), options)
                .expect("compiled ICU collation data")
        })
        .compare(a, b)
}
fn absolute(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => (),
            std::path::Component::ParentDir => {
                output.pop();
            }
            _ => output.push(part),
        }
    }
    output
}
fn listing(ctx: &ProjectsContext, path: Option<&str>, roots: &[PathBuf], cwd: &Path) -> Value {
    let requested = path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or(ctx.home_dir.clone());
    let requested = absolute(&if requested.is_absolute() {
        requested
    } else {
        cwd.join(requested)
    });
    if !inside(&requested, roots) {
        return refuse(
            "outside_allowed_roots",
            "That folder is outside the places Codevalanche may browse. Use Open folder to pick it.",
        );
    }
    let resolved = match fs::canonicalize(&requested) {
        Ok(p) => PathBuf::from(registry::path_text(&p)),
        Err(_) => return refuse("unreadable", "That folder could not be opened."),
    };
    if !inside(&resolved, roots) {
        return refuse(
            "outside_allowed_roots",
            "That folder resolves outside the places Codevalanche may browse.",
        );
    }
    if !resolved.is_dir() {
        return refuse("not_a_directory", "That path is not a folder.");
    }
    let entries = match fs::read_dir(&resolved) {
        Ok(e) => e,
        Err(_) => return refuse("unreadable", "That folder could not be read."),
    };
    let mut folders = vec![];
    let mut candidates = entries.filter_map(Result::ok).collect::<Vec<_>>();
    candidates.sort_by_key(|e| e.file_name());
    for e in candidates {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.')
            || [
                "node_modules",
                "$RECYCLE.BIN",
                "System Volume Information",
                "AppData",
                "Library",
            ]
            .contains(&name.as_str())
            || !e.file_type().is_ok_and(|t| t.is_dir())
        {
            continue;
        }
        let path = e.path();
        let marker = path.join(".git");
        let git = marker.is_dir() || marker.is_file();
        folders.push(reply::DesktopFolder { name, path: registry::path_text(&path), git });
        if folders.len() >= FOLDER_LIST_LIMIT {
            break;
        }
    }
    folders.sort_by(|a, b| {
        b.git.cmp(&a.git).then_with(|| compare_names(&a.name, &b.name))
    });
    let parent = resolved.parent().filter(|p| inside(p, roots));
    let sample = registry::path_text(&resolved);
    Writer::<reply::BrowseFolders>::send(reply::DesktopFolders {
        ok: Yes, parent: parent.map(registry::path_text), group: machine_kind(&sample).into(),
        path: sample, entries: folders,
    })
}
/// Which machine the folder list is on, from the shape of its path: the
/// Studio words the heading in the user's language ("pc", "mac", "system").
pub fn machine_kind(path: &str) -> &'static str {
    let [pc, mac, system] = FOLDER_GROUP_KINDS;
    if path.as_bytes().get(1) == Some(&b':') || path.starts_with(r"\\") {
        pc
    } else if path.starts_with("/Users/") || path == "/Users" {
        mac
    } else {
        system
    }
}

pub fn handle(ctx: &ProjectsContext, query: &BTreeMap<String, String>) -> ProjectsResult<Value> {
    handle_with_cwd(ctx, query, &std::env::current_dir()?)
}
pub fn handle_with_cwd(
    ctx: &ProjectsContext,
    query: &BTreeMap<String, String>,
    cwd: &Path,
) -> ProjectsResult<Value> {
    handle_with_cwd_and_settings(ctx, query, cwd, &preferences::ExistingProjectsSettings)
}

pub(crate) fn handle_with_cwd_and_settings(
    ctx: &ProjectsContext,
    query: &BTreeMap<String, String>,
    cwd: &Path,
    settings: &dyn preferences::ProjectsSettingsService,
) -> ProjectsResult<Value> {
    if query
        .get(FOLDER_PATH_KEY)
        .is_some_and(|s| s.chars().count() > FOLDER_PATH_SCALARS)
    {
        return Err(registry::error(
            400,
            "folders_query_invalid",
            "folders_query_invalid",
        ));
    }
    let mut roots = vec![absolute(&ctx.home_dir)];
    for m in registry::list(ctx)? {
        let root = absolute(Path::new(registry::text(&m, "rootDir")));
        if let Some(parent) = root.parent() {
            roots.push(parent.into());
        }
        roots.push(root);
    }
    roots.sort();
    roots.dedup();
    let explicit = query.get(FOLDER_PATH_KEY).filter(|s| !s.is_empty());
    let remembered = if explicit.is_none() {
        settings.remembered_add_project_directory(ctx)
    } else {
        None
    };
    let result = listing(
        ctx,
        explicit.map(String::as_str).or(remembered.as_deref()),
        &roots,
        cwd,
    );
    if result["ok"] == false && remembered.is_some() {
        Ok(listing(ctx, None, &roots, cwd))
    } else {
        Ok(result)
    }
}

#[cfg(test)]
mod machine_kind_tests {
    use super::machine_kind;

    #[test]
    fn the_heading_kind_comes_from_the_path_shape_never_as_english_text() {
        assert_eq!(machine_kind(r"C:\Users\a"), "pc");
        assert_eq!(machine_kind(r"\\server\share"), "pc");
        assert_eq!(machine_kind("/Users/a"), "mac");
        assert_eq!(machine_kind("/Users"), "mac");
        assert_eq!(machine_kind("/home/a"), "system");
    }
}
