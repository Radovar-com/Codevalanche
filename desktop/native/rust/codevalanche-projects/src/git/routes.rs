//! Dispatch workspace Git requests after validation and scope selection.
use super::{
    BTreeMap, CopyClaim, ProjectsContext, ProjectsError, ProjectsResult, Value, activity_state,
    branches, commit_arg, commits, compare_base, create_owned_worktree, diff, history, hunks,
    json, mutate_activity, mutate_changes, numstat, path_arg, remove_worktree, run,
    scoped_to_agent_copy, settings, settings_owner, status, summary, validation,
};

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
            super::texts::NATIVE_OWNER_REQUIRED,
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
            Some("history") => history::answer(&root, q),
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
                        super::texts::INVALID_DIFF_GROUP,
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
                let (_, hs) = hunks::hunks(raw.as_bytes());
                let binary = raw.contains("GIT binary patch") || raw.contains("Binary files ");
                let control = json!({"label":"Ignore whitespace","pressed":ws["ignoreWhitespace"],"nextOverrideParam":if ws["ignoreWhitespace"]==true{"0"}else{"1"},"overrideNotice":if ws["source"]=="override"{Some(format!("{} whitespace for this diff only. The saved default stays {}.",if ws["ignoreWhitespace"]==true{"Ignoring"}else{"Showing"},if ws["persistedDefault"]==true{"on"}else{"off"}))}else{None}});
                let mut result = json!({"ok":true,"diff":{"patch":null,"whitespace":ws,"whitespaceControl":control,"binary":binary,"hunksShown":!ignore || raw == patch,"hunks":hs.iter().enumerate().map(|(i,h)|json!({"index":i,"header":h.0,"added":h.2,"deleted":h.3})).collect::<Vec<_>>()}});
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
        let (_repository, _guard) = (CopyClaim::take([CopyClaim::repository(&root)]), crate::files::MutationGuard::for_git_activity(ctx, m)?);
        return mutate_activity(&root, body, &read_settings).map(with_scope);
    }
    if !body["surface"].is_null() {
        return Err(ProjectsError::new(
            400,
            "surface_invalid",
            super::texts::MUTATION_SURFACE_REQUIRED,
        ));
    }
    if body["action"] == "worktree-create" {
        return create_owned_worktree(m, &root, &root, body, None, read_settings);
    }
    if body["action"] == "worktree-remove" {
        return remove_worktree(&root, &root, body);
    }
    let index_only = match body["action"].as_str() {
        Some("stage" | "unstage" | "stage-hunk" | "unstage-hunk") => !scoped_to_agent_copy(m),
        Some("discard" | "discard-hunk" | "commit") => false,
        _ => return Err(ProjectsError::new(400,"action_invalid",super::texts::GIT_ACTION_REQUIRED)),
    };
    // Keep both status reads and the index write under the same Git writer.
    // A draft in a different project can proceed throughout.
    let (_repository, _guard) = (CopyClaim::take([CopyClaim::repository(&root)]), if index_only {
        crate::files::MutationGuard::for_git_activity(ctx, m)?
    } else {
        crate::files::mutation_lock()
    });
    mutate_changes(&root, body).map(with_scope)
}
