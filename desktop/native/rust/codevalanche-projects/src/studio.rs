//! Studio project resource projections and durable per-conversation drafts.
use crate::files::reply::{self, Writer, Yes};
use crate::read_scope::unless_unreadable_in;
use crate::{compare, files, fs, snapshots, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{collections::BTreeMap, io::{BufRead, BufReader, Read}, path::Path, sync::LazyLock};
#[path = "studio_history.rs"]
pub mod history;
#[path = "studio_panels.rs"]
pub mod panels;
#[path = "studio_ui.rs"]
pub mod ui;
#[path = "studio_validation.rs"]
pub mod validation;
pub use panels::{durability, set_preview_session};
pub fn handle(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    tail: &str,
    query: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    match tail.trim_matches('/') {
        "studio-ui-state" => ui::handle_for_conversation(ctx, m, method, body, query.get("conversationId").map(String::as_str)),
        "studio-panels" if method == "GET" => panels::read(ctx, m),
        "studio-files" if method == "GET" => {
            if ["folder", "path"]
                .iter()
                .filter_map(|k| query.get(*k))
                .any(|s| s.chars().count() > 4096)
            {
                return Err(ProjectsError::new(
                    400,
                    "tree_folder_unavailable",
                    "codevalanche_workspace_tree_folder_unavailable",
                ));
            }
            if let Some(folder) = query.get("folder") {
                let mut tree = files::tree::tree(ctx, m, Some(folder)).map_err(|_| {
                    ProjectsError::new(
                        400,
                        "tree_folder_unavailable",
                        "codevalanche_workspace_tree_folder_unavailable",
                    )
                })?;
                return Ok(Writer::<reply::StudioFiles>::send(reply::Listing {
                    ok: Yes,
                    folder: reply::Folder {
                        path: folder.clone(), entries: tree["entries"].take().into(),
                        truncated: tree["truncated"] == true,
                    },
                }));
            }
            let details = read_files(ctx, m, query.get("path").filter(|s| !s.is_empty()).map(String::as_str))
                .map_err(|e| ProjectsError::new(500, e.code, e.message))?;
            Ok(Writer::<reply::StudioFiles>::send(reply::Selected {
                ok: Yes, details: reply::Selection(details),
            }))
        }
        _ => Err(ProjectsError::new(
            404,
            "route_not_found",
            "Projects route not found.",
        )),
    }
}
pub fn read_files(
    ctx: &ProjectsContext,
    m: &Value,
    requested: Option<&str>,
) -> ProjectsResult<Value> {
    let (root, mut snapshot) = files::tree::tree_with_root(ctx, m, None)?;
    let tree = snapshot["entries"].take();
    let entries = tree.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut read_index = snapshots::scoped_index_reader(ctx, m);
    let compare = compare::latest_with_index_reader(ctx, m, &mut read_index)?;
    let index = read_index()?;
    let mut paths = Vec::new();
    flatten(entries, &mut paths, true);
    let (selected, mut read) = match requested {
        Some(path) => (Some(path), read_selected(&root, path)?),
        None => first_readable(&root, &paths)?,
    };
    let run = index["snapshots"]
        .as_array()
        .and_then(|s| s.iter().find(|s| s["id"] == compare["base"]["snapshotId"]))
        .and_then(|s| s.get("turnId"))
        .cloned()
        .unwrap_or(Value::Null);
    let intake = intake(ctx, m, entries)?;
    let mut details = json!({
        "tree":null, "treeTruncated":snapshot["truncated"], "intakeReport":null,
        "selectedPath":selected, "latestReviewCompare":null, "latestReviewRunId":run,
        "selectedFileContent":null, "selectedFileUnsupported":null,
    });
    details["tree"] = tree;
    details["intakeReport"] = intake;
    details["latestReviewCompare"] = compare;
    if read["state"] == "present" {
        if read["kind"] == "text" {
            details["selectedFileContent"] = read["content"].take();
        } else {
            details["selectedFileUnsupported"] = json!({"kind":read["kind"],"sizeBytes":read["sizeBytes"]});
        }
    }
    Ok(details)
}
fn read_selected(root: &Path, path: &str) -> ProjectsResult<Value> {
    let path = files::tree::readable(path)?;
    files::tree::read_at(&fs::checked_path(root, &path, false)?, false)
}
/// The file to start with when none was asked for. One that cannot be read is
/// passed over, and without any the project opens with no file selected.
fn first_readable<'a>(root: &Path, paths: &'a [String]) -> ProjectsResult<(Option<&'a str>, Value)> {
    let preferred = ["app/page.tsx", "README.md", "app/globals.css"]
        .into_iter()
        .filter_map(|name| paths.iter().find(|path| *path == name));
    for path in preferred.chain(paths) {
        if let Some(read) = unless_unreadable_in(root, read_selected(root, path))? {
            return Ok((Some(path.as_str()), read));
        }
    }
    Ok((None, Value::Null))
}
fn flatten(tree: &[Value], paths: &mut Vec<String>, skip: bool) {
    for e in tree {
        if skip && e["ignored"] == true {
            continue;
        }
        if e["kind"] == "file" {
            if let Some(p) = e["path"].as_str() {
                paths.push(p.into());
            }
        } else if let Some(children) = e["children"].as_array() {
            flatten(children, paths, skip);
        }
    }
}
/// The brief may precede a large appendix. Preserve CRLF inside it, stop
/// on the next heading, and never publish a prefix as a complete brief.
fn document_brief(path: &std::path::Path) -> Option<String> {
    static HEADER: LazyLock<Result<regex::Regex, regex::Error>> =
        LazyLock::new(|| regex::Regex::new(r"(?i)## Project Brief\s+"));
    if !path.metadata().ok()?.is_file() {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(files::tree::MAX_BYTES + 1));
    let mut line = String::new();
    let mut brief: Option<String> = None;
    let mut bytes = 0u64;
    loop {
        crate::read_scope::check().ok()?;
        line.clear();
        let n = reader.read_line(&mut line).ok()?;
        if n == 0 || (brief.is_some() && line.starts_with("## ")) {
            return brief.map(|s| s.trim().to_owned());
        }
        bytes += n as u64;
        if bytes > files::tree::MAX_BYTES {
            return None;
        }
        if let Some(text) = &mut brief {
            text.push_str(&line);
        } else if let Some(header) = HEADER.as_ref().ok()?.find(&line) {
            brief = Some(line[header.end()..].to_owned());
        }
    }
}

fn is_route(name: &str) -> bool {
    matches!(
        name.split_once('.'),
        Some(("page" | "layout" | "loading" | "error" | "not-found" | "route", "tsx" | "ts" | "jsx" | "js"))
    )
}

fn intake(ctx: &ProjectsContext, m: &Value, tree: &[Value]) -> ProjectsResult<Value> {
    let mut paths = Vec::new();
    flatten(tree, &mut paths, false);
    paths.sort_by(|a, b| crate::recovery::locale_compare(a, b));
    let mut routes = Vec::new();
    let mut contracts = Vec::new();
    let mut components = 0;
    for path in &paths {
        let p = path.to_lowercase();
        let name = p.rsplit('/').next().unwrap_or("");
        if p.starts_with("app/") && is_route(name) {
            routes.push(path.clone());
        } else if p.starts_with("components/") {
            components += 1;
        } else if p.starts_with("lib/contracts/")
            || p.contains("/contracts/")
            || p.contains("schema")
            || p.contains("validation")
        {
            contracts.push(path.clone());
        }
    }
    let manifest_brief = m["brief"].as_str().unwrap_or("").trim();
    let root = ctx.root(m)?;
    let brief = if !manifest_brief.is_empty() {
        manifest_brief.to_owned()
    } else {
        let document_brief = fs::checked_path(&root, "docs/codevalanche-intake.md", false)
            .ok()
            .and_then(|path| document_brief(&path))
            .unwrap_or_default();
        crate::read_scope::check()?;
        if !document_brief.is_empty() {
            document_brief
        } else {
            "No user brief recorded. Use the next prompt as the project goal.".into()
        }
    };
    let name = m["name"].as_str().unwrap_or("");
    Ok(
        json!({"workspaceId":m["id"],"workspaceName":m["name"],"templateId":m["templateId"],"sourceOfTruth":"tier2_code","intakeRole":"creation_brief","brief":{"value":brief,"suppliedByUser":!manifest_brief.is_empty(),"storedInManifest":!m["brief"].is_null(),"documentPath":"docs/codevalanche-intake.md"},"generationPlan":{"objective":format!("Build {name} according to the user's request and the current project source."),"templateDirection":"General-purpose codebase; choose the stack and structure from the task and existing files.","primaryRouteTargets":routes.iter().take(8).collect::<Vec<_>>(),"expectedContractTargets":contracts.iter().take(8).collect::<Vec<_>>(),"acceptanceCriteria":["Source changes are inspectable and reviewable.","Local imports resolve and safety checks pass.","Stack-native checks run, or skipped verification is explicit.","The export bundle contains source and review evidence."],"recommendedNextPrompts":["Implement the requested behavior using the current project conventions.","Run the project's checks and repair any real failures.","Review the changed files and summarize remaining risks."]},"currentProjectShape":{"fileCount":paths.len(),"routeCount":routes.len(),"componentCount":components,"contractCount":contracts.len(),"routeFiles":routes,"contractFiles":contracts},"guardrails":["Current source code is the implementation authority.","Do not infer a framework or file layout that the task and project do not require.","Do not hide failed or skipped verification behind success language."],"generatedAt":ctx.timestamp()?}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intake_keeps_manifest_precedence_and_document_fallback() {
        let parent = std::env::var_os("FN1_TEST_ROOT").expect("synthetic projects fixture root");
        std::fs::create_dir_all(&parent).unwrap();
        let fixture = tempfile::tempdir_in(parent).unwrap();
        let root = fixture.path();
        let ctx = ProjectsContext {
            storage_root: root.join("storage"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "fixture".into(),
            owner_id: "owner".into(),
            now: "2026-10-28T00:00:00.000Z".into(),
            authorization: None,
        };
        let manifest = json!({"id":"fixture","rootDir":root,"name":"Fixture","brief":" Manifest plan "});
        let report = |manifest: &Value| intake(&ctx, manifest, &[]).unwrap()["brief"]["value"].clone();
        assert_eq!(report(&manifest), "Manifest plan");
        let mut fallback = manifest.clone();
        fallback.as_object_mut().unwrap().remove("brief");
        assert_eq!(
            report(&fallback),
            "No user brief recorded. Use the next prompt as the project goal.",
        );
        let docs = root.join("docs");
        std::fs::create_dir(&docs).unwrap();
        std::fs::write(docs.join("codevalanche-intake.md"), "## Project Brief\nFile plan").unwrap();
        assert_eq!(report(&manifest), "Manifest plan");
        assert_eq!(report(&fallback), "File plan");
        fallback["brief"] = json!(" \t ");
        assert_eq!(report(&fallback), "File plan");
        let mut unavailable = manifest;
        unavailable["rootDir"] = json!(root.join("missing"));
        assert!(intake(&ctx, &unavailable, &[]).is_err());
    }
}

#[cfg(test)]
#[test]
fn intake_route_requires_an_exact_stem_and_extension() {
    for stem in ["page", "layout", "loading", "error", "not-found", "route"] {
        for ext in ["tsx", "ts", "jsx", "js"] {
            assert!(is_route(&format!("{stem}.{ext}")));
        }
    }
    for name in ["page", "mypage.tsx", "layout.ts.bak", "page..ts", "page.mjs"] {
        assert!(!is_route(name));
    }
}
