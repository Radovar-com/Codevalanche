use super::*;
use crate::manifest_validation::JsTrim;
use crate::project_folder::project_folder;
fn initialize_automatically(root: &std::path::Path) -> bool {
    initialize_with(root, crate::git::initialize_repository)
}
fn initialize_with(
    root: &std::path::Path,
    initialize: impl FnOnce(&std::path::Path) -> ProjectsResult<bool>,
) -> bool {
    if std::env::var("CODEVALANCHE_WORKSPACE_GIT_INIT").as_deref() == Ok("0") {
        return false;
    }
    initialize(root).unwrap_or(false)
}

#[cfg(test)]
mod auto_git_policy_test {
    #[test]
    fn automatic_git_flag_precedes_initializer_side_effects() {
        let parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
        std::fs::create_dir_all(&parent).unwrap();
        let dir = tempfile::tempdir_in(parent).unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "--quiet"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        let previous = std::env::var_os("CODEVALANCHE_WORKSPACE_GIT_INIT");
        std::env::set_var("CODEVALANCHE_WORKSPACE_GIT_INIT", "0");
        let marker = dir.path().join("git-started");
        let automatic = super::initialize_with(dir.path(), |_| {
            std::fs::write(&marker, b"called")?;
            Ok(true)
        });
        assert!(!automatic);
        assert!(!marker.exists());
        std::env::set_var("CODEVALANCHE_WORKSPACE_GIT_INIT", "1");
        let enabled = super::initialize_with(dir.path(), |_| {
            std::fs::write(&marker, b"called")?;
            Ok(true)
        });
        if let Some(value) = previous {
            std::env::set_var("CODEVALANCHE_WORKSPACE_GIT_INIT", value)
        } else {
            std::env::remove_var("CODEVALANCHE_WORKSPACE_GIT_INIT")
        }
        assert!(enabled);
        assert_eq!(std::fs::read(marker).unwrap(), b"called");
    }
}
use uuid::Uuid;
pub fn create_route(
    ctx: &ProjectsContext,
    body: &Value,
    settings: &dyn crate::preferences::ProjectsSettingsService,
    published_reuse: &mut bool,
) -> ProjectsResult<Value> {
    validation::validate(body, false)?;
    let name = valid_name(&body["name"])?;
    validate_request(body)?;
    let start = text(body, "startRequestId").js_trim();
    if !start.is_empty() {
        if let Some(mut m) = find_start_request(ctx, start)? {
            // Re-enter the canonical authority after ingress root
            // checks and before artifacts/publication or reuse.
            ctx.authorize_workspace(&m, "workspace.read")?;
            *published_reuse = published(&m);
            if !published(&m) {
                if let Some(s) = body.get("startScreenshot") {
                    attachments::validate(s)?;
                }
                attachments::ensure(ctx, &m, body.get("startScreenshot"))?;
                m["lifecycle"] = json!("ready");
                m["updatedAt"] = json!(ctx.timestamp()?);
                write_manifest(ctx, &m)?;
            }
            return Ok(registry_wire::created_project(m, None));
        }
        if let Some(s) = body.get("startScreenshot") {
            attachments::validate(s)?;
        }
    }
    if text(body, "reservedRole") == "tasks_home" && start.is_empty() {
        let mut laps = crate::answer_steps::Laps::start();
        let listed = list(ctx)?;
        laps.lap("list_projects");
        let mut candidates = listed
            .into_iter()
            .filter(|m| m["reservedRole"] == "tasks_home")
            .collect::<Vec<_>>();
        candidates.sort_by(|a, b| {
            text(a, "createdAt")
                .cmp(text(b, "createdAt"))
                .then(text(a, "id").cmp(text(b, "id")))
        });
        if let Some(m) = candidates.first() {
            return Ok(registry_wire::created_project(m.clone(), Some(true)));
        }
        let mut body = body.clone();
        body["name"] = json!("Tasks");
        body["brief"] = json!(if text(&body, "brief").is_empty() {
            "Standalone tasks that live outside any project."
        } else {
            text(&body, "brief")
        });
        return Ok(registry_wire::created_project(summary(&create(ctx, &body)?), Some(true)));
    }
    let folder = text(body, "rootDir").js_trim();
    if !folder.is_empty() && !text(body, "restoreWorkspaceId").is_empty() {
        let requested = project_folder(Path::new(folder))?;
        let found = super::moved::choose_new_place(ctx, text(body, "restoreWorkspaceId"), &requested, body["confirmFolder"].as_str())?;
        let _ = settings.remember_add_project_directory(ctx, &requested);
        return Ok(registry_wire::created_project(found, Some(true)));
    }
    // "Open folder" sends a start id too since 28 Nov 2026, and with it a moved project's own folder
    // made a second, empty project. A start alone (the New project window) still makes a new one.
    if !folder.is_empty() && (start.is_empty() || body["reopen"] == true) {
        let requested = project_folder(Path::new(folder))?;
        if let Some(mut existing) = restore(ctx, &requested, None)? {
            if text(&existing, "name") == "New project" && name != "New project" {
                existing["name"] = json!(name);
                existing["slug"] = json!(slug(&name));
                existing["updatedAt"] = json!(ctx.timestamp()?);
                write_manifest(ctx, &existing)?;
            }
            let _ = settings.remember_add_project_directory(ctx, &requested);
            return Ok(registry_wire::created_project(existing, Some(true)));
        }
        let mut body = body.clone();
        body["rootDir"] = json!(path_text(&requested));
        let m = create(ctx, &body)?;
        let _ = settings.remember_add_project_directory(ctx, &requested);
        return Ok(registry_wire::created_project(m, Some(false)));
    }
    let mut body = body.clone();
    if start.is_empty() && body["reservedRole"].is_null() {
        let taken = list(ctx)?
            .into_iter()
            .map(|m| text(&m, "name").to_lowercase())
            .collect::<BTreeSet<_>>();
        let mut available = name.clone();
        for i in 2.. {
            if !taken.contains(&available.to_lowercase()) {
                break;
            }
            let suffix = format!(" {i}");
            let mut base = name.clone();
            while base.chars().count() + suffix.chars().count() > WORKSPACE_NAME_SCALARS {
                base.pop();
            }
            available = format!("{}{suffix}", base.trim_end());
        }
        body["name"] = json!(available);
    }
    Ok(registry_wire::created_project(create(ctx, &body)?, None))
}
fn validate_request(b: &Value) -> ProjectsResult<()> {
    let invalid = || {
        error(
            400,
            "invalid_workspace_request",
            "Invalid workspace request",
        )
    };
    if !b.is_object() {
        return Err(invalid());
    }
    if b.get("templateId")
        .is_some_and(|v| v != "general_code_project")
        || b.get("fidelityMode")
            .is_some_and(|v| !matches!(v.as_str(), Some("close" | "exact" | "inspired")))
    {
        return Err(invalid());
    }
    if b.get("brief").is_some_and(|v| !v.is_string())
        || b.get("rootDir")
            .is_some_and(|v| !v.is_string() || text(b, "rootDir").js_trim().is_empty())
    {
        return Err(invalid());
    }
    if b.get("primarySource").is_some_and(|v| {
        !matches!(
            v.as_str(),
            Some(
                "src_prompt"
                    | "src_template"
                    | "src_demo"
                    | "src_image"
                    | "src_figma"
                    | "src_github"
            )
        )
    }) {
        return Err(invalid());
    }
    if b.get("reservedRole")
        .is_some_and(|v| !matches!(v.as_str(), Some("tasks_home" | "projectless_task")))
    {
        return Err(invalid());
    }
    if b.get("startRequestId").is_some_and(|v| {
        !v.as_str().is_some_and(|s| {
            regex::Regex::new(r"^csr_[A-Za-z0-9_-]{8,64}$")
                .unwrap()
                .is_match(s.js_trim())
        })
    }) {
        return Err(invalid());
    }
    for (key, max) in [
        ("selectedDemoReference", 1000),
        ("imageReference", 1000),
        ("figmaReference", 2000),
    ] {
        if b.get(key).is_some_and(|v| {
            !v.as_str()
                .is_some_and(|s| s.js_trim().chars().count() <= max)
        }) {
            return Err(invalid());
        }
    }
    if let Some(spec) = b.get("specDocument") {
        if !spec.is_object()
            || spec.as_object().unwrap().len() != 2
            || text(spec, "fileName").js_trim().is_empty()
            || text(spec, "fileName").js_trim().chars().count() > 240
            || text(spec, "content").is_empty()
            || text(spec, "content").chars().count() > 64000
        {
            return Err(invalid());
        }
    }
    Ok(())
}
/// The project this folder belongs to, by the folder itself and never by its name; `only` looks at that project alone.
pub fn restore(ctx: &ProjectsContext, root: &Path, only: Option<&str>) -> ProjectsResult<Option<Value>> {
    let chosen = identity::capture(root)?;
    for id in ids(ctx)? {
        if only.is_some_and(|only| only != id) {
            continue;
        }
        // A project being deleted is never the one a new project reopens.
        if super::is_being_deleted(ctx, &id) {
            continue;
        }
        let d = ctx.workspace_dir(&id)?;
        let mut candidate = None;
        if let Ok(m) = read_manifest(ctx, &id) {
            if published(&m) && equal_path(Path::new(text(&m, "rootDir")), root) {
                candidate = Some(m)
            }
        } else if let Some(p) = super::moved::readable_link(ctx, &id)? {
            if p["schemaVersion"] == 2 && identity::same_physical(&chosen, &p["rootIdentity"]) {
                let m = disk::read_json(&metadata_file(&d, "workspace.json", false)?)?;
                if text(&m, "id") != id
                    || !equal_path(
                        Path::new(text(&m, "rootDir")),
                        Path::new(text(&p, "rootDir")),
                    )
                {
                    return Err(error(
                        500,
                        "workspace_root_mismatch",
                        "Codevalanche moved workspace recovery found a registry root mismatch.",
                    ));
                }
                if !equal_path(Path::new(text(&p, "rootDir")), root) {
                    super::moved::leave_turns_of_others(ctx, root)?;
                }
                let m = bind(ctx, &id, &m, root, &chosen)?;
                super::moved::repair_agent_copies(ctx, &m, Path::new(text(&p, "rootDir")), root);
                candidate = Some(m);
            } else if only.is_none() && equal_path(Path::new(text(&p, "rootDir")), root) {
                return Err(error(409, "folder_replaced", identity::REPLACED));
            }
        }
        if let Some(m) = candidate {
            if !published(&m) {
                continue;
            }
            clear_markers(&d)?;
            return Ok(Some(m));
        }
    }
    if only.is_none() && super::moved::is_place_of_lost_project(ctx, root, None)? {
        return Err(error(409, "folder_replaced", identity::REPLACED));
    }
    Ok(None)
}
/// From here on `root`, seen as `identity`, is the folder of project `id`.
pub(super) fn bind(ctx: &ProjectsContext, id: &str, manifest: &Value, root: &Path, identity: &Value) -> ProjectsResult<Value> {
    let registry = ctx.workspace_dir(id)?;
    let mut m = normalize(ctx, id, root, true, manifest)?;
    m["updatedAt"] = json!(ctx.timestamp()?);
    disk::write_json(
        &metadata_file(&registry, "workspace-root.json", true)?,
        &json!({"schemaVersion":2,"rootDir":path_text(root),"rootIdentity":identity}),
    )?;
    disk::write_json(&metadata_file(&registry, "workspace.json", true)?, &m)?;
    Ok(m)
}
/// A project whose folder is known again is no longer marked as missing, unreadable or removed.
pub(super) fn clear_markers(registry: &Path) -> ProjectsResult<()> {
    for marker in ["registry-removed.json", ".creator/registry-missing.json", ".creator/registry-unreadable.json"] {
        let path = disk::checked_path(registry, marker, true)?;
        if path.exists() {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}
fn create(ctx: &ProjectsContext, b: &Value) -> ProjectsResult<Value> {
    let name = valid_name(&b["name"])?;
    let id = format!("cws_{}", crate::identity_source::next_uuid()?);
    let registry = ctx.workspace_dir(&id)?;
    let external = text(b, "rootDir").js_trim();
    let root = if external.is_empty() {
        registry.clone()
    } else {
        project_folder(Path::new(external))?
    };
    if !external.is_empty() && registry.starts_with(&root) {
        return Err(error(
            400,
            "folder_invalid",
            "Codevalanche workspace metadata sidecar must stay outside the adopted project root.",
        ));
    }
    fs::create_dir_all(ctx.tenant_root()?)?;
    physical(&ctx.tenant_root()?)?;
    fs::create_dir(&registry)?;
    let owned_identity = identity::capture(&registry)?;
    let result = (|| {
        let adopted = !external.is_empty();
        let metadata = registry.join(".creator");
        fs::create_dir(&metadata)?;
        if adopted {
            super::moved::leave_turns_of_others(ctx, &root)?;
            let identity = identity::capture(&root)?;
            disk::write_json(
                &metadata_file(&registry, "workspace-root.json", true)?,
                &json!({"schemaVersion":2,"rootDir":path_text(&root),"rootIdentity":identity}),
            )?;
        }
        let files = if adopted { vec![] } else { templates(b, &name) };
        for (path, content) in &files {
            disk::write_atomic(&disk::checked_path(&root, path, true)?, content.as_bytes())?;
        }
        let (git_initialized, latest) = if adopted {
            crate::git::inspect_repository(&root).unwrap_or((false, None))
        } else {
            (initialize_automatically(&root), None)
        };
        let now = ctx.timestamp()?;
        let spec = if files
            .iter()
            .any(|(p, _)| p == "docs/codevalanche-start-spec.md")
        {
            b["specDocument"]["fileName"].clone()
        } else {
            Value::Null
        };
        let m = json!({"id":id,"tenantId":ctx.tenant_id,"ownerId":ctx.owner_id,"name":name,"slug":slug(&name),"templateId":"general_code_project","fidelityMode":b.get("fidelityMode").cloned().unwrap_or(json!("close")),"brief":if text(b,"brief").is_empty(){Value::Null}else{b["brief"].clone()},"intakeCreatedAt":now,"createdAt":now,"updatedAt":now,"rootDir":path_text(&root),"gitInitialized":git_initialized,"gitManagement":if adopted{"external_read_only"}else{"codevalanche"},"latestCommitSha":latest,"projectContextId":null,"primarySource":b.get("primarySource").cloned().unwrap_or(json!("src_prompt")),"selectedDemoReference":b.get("selectedDemoReference").map(|v|json!(v.as_str().unwrap_or("").js_trim())).unwrap_or(Value::Null),"imageReference":b.get("startScreenshot").map(|s|s["fileName"].clone()).or_else(||b.get("imageReference").cloned()).as_ref().map(|v|json!(v.as_str().unwrap_or("").js_trim())).unwrap_or(Value::Null),"figmaReference":b.get("figmaReference").map(|v|json!(v.as_str().unwrap_or("").js_trim())).unwrap_or(Value::Null),"specReference":spec,"startRequestId":b.get("startRequestId").map(|v|json!(v.as_str().unwrap_or("").js_trim())).unwrap_or(Value::Null),"lifecycle":if text(b,"startRequestId").is_empty(){"ready"}else{"creating"},"reservedRole":b.get("reservedRole").cloned().unwrap_or(Value::Null)});
        disk::write_json(&metadata_file(&registry, "workspace.json", true)?, &m)?;
        let changes = changes(&files);
        let summary = if adopted {
            "Adopted existing local workspace."
        } else {
            "Scaffolded general_code_project workspace."
        };
        activity(ctx, &m, "system", summary, &changes)?;
        if !files.is_empty() {
            crate::snapshots::record(
                ctx,
                &m,
                "workspace_create",
                "system",
                summary,
                changes,
                None,
            )?;
        }
        let mut m = m;
        if git_initialized && !adopted {
            if let Some(sha) = crate::git::commit_initial_files(
                &root,
                "Scaffold general_code_project workspace",
                &files.iter().map(|(p, _)| p.clone()).collect::<Vec<_>>(),
            )? {
                m["latestCommitSha"] = json!(sha);
                write_manifest(ctx, &m)?;
            }
        }
        if !text(b, "startRequestId").is_empty() {
            attachments::ensure(ctx, &m, b.get("startScreenshot"))?;
            m["lifecycle"] = json!("ready");
            write_manifest(ctx, &m)?;
        }
        Ok(m)
    })();
    if result.is_err() && !external.is_empty() {
        remove_own(&registry, &owned_identity);
    }
    result
}
/// Only the newly-created UUID directory belongs to this attempt.
fn remove_own(registry: &Path, owned: &Value) {
    if identity::capture(registry).is_ok_and(|current| identity::same_physical(&current, owned)) {
        let _ = fs::remove_dir_all(registry);
    }
}
#[cfg(test)]
#[test]
fn a_failed_attempt_removes_its_own_folder_and_never_one_that_took_its_place() {
    let temp = tempfile::tempdir().unwrap();
    let registry = temp.path().canonicalize().unwrap().join("cws_new");
    fs::create_dir(&registry).unwrap();
    let owned = identity::capture(&registry).unwrap();
    let aside = registry.with_extension("aside");
    fs::rename(&registry, &aside).unwrap();
    fs::create_dir(&registry).unwrap();
    fs::write(registry.join("theirs.txt"), "stays").unwrap();
    remove_own(&registry, &owned);
    assert_eq!(fs::read(registry.join("theirs.txt")).unwrap(), b"stays");
    assert!(aside.is_dir());
    fs::remove_dir_all(&registry).unwrap();
    fs::rename(&aside, &registry).unwrap();
    remove_own(&registry, &owned);
    assert!(!registry.exists());
}
pub fn activity(
    ctx: &ProjectsContext,
    m: &Value,
    actor: &str,
    summary: &str,
    changes: &[Value],
) -> ProjectsResult<()> {
    let root = metadata_root(ctx, m)?;
    let p = metadata_file(&root, "activity.json", true)?;
    let mut old = if p.exists() {
        disk::read_json(&p)?
    } else {
        json!({"workspaceId":m["id"],"entries":[]})
    };
    let mut entry = json!({"id":format!("cwae_{}",crate::identity_source::next_uuid()?),"workspaceId":m["id"],"source":"workspace_create","actor":actor,"summary":summary,"fileChanges":changes.iter().map(|v|{let mut v=v.clone();v.as_object_mut().unwrap().remove("content");v}).collect::<Vec<_>>(),"turnId":null,"createdAt":ctx.timestamp()?,"actorUserId":ctx.owner_id,"actorTenantId":ctx.tenant_id,"requestId":"legacy:unknown","authProvider":"legacy:unknown","entitlementSource":"legacy:unknown"});
    for (key, value) in crate::files::actor_metadata(ctx).as_object().unwrap() {
        entry[key] = value.clone();
    }
    let entries = old["entries"]
        .as_array_mut()
        .ok_or_else(|| error(500, "invalid_activity", "Invalid workspace activity"))?;
    entries.push(entry.take());
    if entries.len() > 80 {
        entries.drain(0..entries.len() - 80);
    }
    disk::write_json(&p, &old)
}
fn changes(files: &[(String, String)]) -> Vec<Value> {
    files.iter().map(|(p,c)|{let count=if c.is_empty(){0}else{c.split('\n').count()-usize::from(c.ends_with('\n'))};json!({"path":p,"changeType":"created","previousLineCount":0,"nextLineCount":count,"lineDelta":count,"content":c})}).collect()
}
fn templates(b: &Value, name: &str) -> Vec<(String, String)> {
    let brief = text(b, "brief").js_trim();
    let brief = if brief.is_empty() {
        "No user brief was supplied at project creation. Use the next prompt as the project goal."
    } else {
        brief
    };
    let fidelity = b
        .get("fidelityMode")
        .and_then(Value::as_str)
        .unwrap_or("close");
    let mut files = vec![];
    if let Some(spec) = b.get("specDocument") {
        if !text(spec, "content").js_trim().is_empty() {
            files.push((
                "docs/codevalanche-start-spec.md".into(),
                format!(
                    "# Project specification\n\nSupplied at project start as `{}`.\n\n{}\n",
                    text(spec, "fileName").js_trim(),
                    text(spec, "content").js_trim()
                ),
            ));
        }
    }
    files.push((
        ".gitignore".into(),
        ".creator\n.env*\nnode_modules\ndist\nbuild\n.next\n.venv\n__pycache__\n.DS_Store\n".into(),
    ));
    files.push(("README.md".into(),format!("# {name}\n\nGeneral code project created by Codevalanche.\n\n## Purpose\n\n{brief}\n\n## Notes\n\n- Add the stack, package manager, build scripts, and tests that fit the requested product.\n- Use reviewed diffs for dependency and configuration changes.\n")));
    files.push(("docs/codevalanche-intake.md".into(),format!("# Codevalanche Intake: {name}\n\nThis document captures the creation-time project brief for a general code workspace.\nIt is not Tier 1 and it is not a duplicate implementation spec. Tier 2 source code remains the source of truth.\n\n## Project Brief\n\n{brief}\n\n## Template Direction\n\n- Template: `general_code_project`\n- Fidelity mode: `{fidelity}`\n- Direction: General-purpose codebase. The implementation may be backend, CLI, native, service, library, web, or mixed stack.\n\n## Generation Rules\n\n- Choose the stack and project structure that fit the requested product.\n- Keep changes small, reviewable, and backed by runnable checks when the stack provides them.\n- Add tests or executable verification close to the behavior being changed.\n- Record skipped verification honestly when the requested stack cannot run in the current environment.\n\n## Acceptance Gate\n\n- Source files are inspectable in Studio Code tab.\n- Dependency/config changes are proposed through reviewed diffs.\n- Checks/tests are real for the chosen stack, or explicitly skipped with a reason.\n- Export contains source files plus handoff artifacts.\n")));
    files
}
pub fn duplicate(ctx: &ProjectsContext, id: &str, b: &Value) -> ProjectsResult<Value> {
    let name = valid_name(&b["name"])?;
    let source = get(ctx, id)?;
    let root = PathBuf::from(text(&source, "rootDir"));
    let files = collect(&root, "")?;
    let new_id = format!("cws_{}", Uuid::new_v4());
    let new_root = ctx.workspace_dir(&new_id)?;
    fs::create_dir_all(&new_root)?;
    fs::create_dir_all(new_root.join(".creator"))?;
    for (p, bytes) in &files {
        disk::write_atomic(&disk::checked_path(&new_root, p, true)?, bytes)?;
    }
    let mut m = source.clone();
    for (k, v) in [
        ("id", json!(new_id)),
        ("tenantId", json!(ctx.tenant_id)),
        ("ownerId", json!(ctx.owner_id)),
        ("name", json!(name)),
        ("slug", json!(slug(&name))),
        ("createdAt", json!(ctx.timestamp()?)),
        ("updatedAt", json!(ctx.timestamp()?)),
        ("rootDir", json!(path_text(&new_root))),
        ("gitInitialized", json!(initialize_automatically(&new_root))),
        ("gitManagement", json!("codevalanche")),
        ("latestCommitSha", Value::Null),
        ("projectContextId", Value::Null),
    ] {
        m[k] = v;
    }
    disk::write_json(&metadata_file(&new_root, "workspace.json", true)?, &m)?;
    let text_files = files
        .iter()
        .filter_map(|(p, b)| {
            if !b.contains(&0) {
                std::str::from_utf8(b)
                    .ok()
                    .map(|c| (p.clone(), c.to_string()))
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    let mut all_changes = changes(&text_files);
    for (p, b) in &files {
        if b.contains(&0) || std::str::from_utf8(b).is_err() {
            all_changes.push(json!({"path":p,"changeType":"created","previousLineCount":0,"nextLineCount":0,"lineDelta":0}));
        }
    }
    let note = format!("Duplicated workspace from {}.", text(&source, "name"));
    activity(ctx, &m, "user", &note, &all_changes)?;
    if !text_files.is_empty() {
        crate::snapshots::record(
            ctx,
            &m,
            "workspace_create",
            "user",
            &note,
            changes(&text_files),
            None,
        )?;
    }
    if m["gitInitialized"] == true {
        if let Some(sha) = crate::git::commit_initial_files(
            &new_root,
            &format!("Duplicate workspace from {}", text(&source, "name")),
            &files.iter().map(|(p, _)| p.clone()).collect::<Vec<_>>(),
        )? {
            m["latestCommitSha"] = json!(sha);
            write_manifest(ctx, &m)?;
        }
    }
    Ok(m)
}
fn collect(root: &Path, rel: &str) -> ProjectsResult<Vec<(String, Vec<u8>)>> {
    let mut out = vec![];
    #[allow(unused_mut)]
    let mut entries = fs::read_dir(root.join(rel))?.collect::<Result<Vec<_>, _>>()?;
    // Node's fs.readdir (libuv scandir) yields names sorted bytewise (strcmp)
    // on Unix; on Windows it yields the file system's order, as read_dir does.
    #[cfg(not(windows))]
    entries.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        let p = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let t = e.file_type()?;
        let lower = name.to_lowercase();
        if t.is_symlink() {
            continue;
        }
        if t.is_dir()
            && ([
                ".angular",
                ".cache",
                ".creator",
                ".creator-worktrees",
                ".codex-run",
                ".git",
                ".next",
                ".nuxt",
                ".parcel-cache",
                ".pytest_cache",
                ".svelte-kit",
                ".turbo",
                ".venv",
                ".vite",
                "__pycache__",
                "node_modules",
                "venv",
            ]
            .contains(&lower.as_str())
                || (rel.is_empty()
                    && ["build", "coverage", "dist", "out", "target"].contains(&lower.as_str())))
        {
            continue;
        }
        if crate::files::is_protected_path(&p) {
            continue;
        }
        let safe = disk::checked_path(root, &p, false)?;
        if t.is_dir() {
            out.extend(collect(root, &p)?)
        } else if t.is_file() {
            out.push((p, fs::read(safe)?));
        }
    }
    Ok(out)
}
