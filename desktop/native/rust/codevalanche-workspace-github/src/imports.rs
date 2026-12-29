use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{
    fs,
    path::{Path, PathBuf},
};
#[path = "import_reply.rs"]
mod import_reply;

fn failure(code: &str, detail: impl AsRef<str>) -> Response {
    let status = match code {
        "destination_exists" | "github_auth_required" => 409,
        "clone_failed" | "checkout_verification_failed" | "origin_verification_failed" => 502,
        "github_import_unavailable" => 500,
        _ => 400,
    };
    Response::json(
        status,
        import_reply::refused(Some(code), if code == "github_import_unavailable" {
            detail.as_ref().to_owned()
        } else {
            format!("codevalanche_github_project_import_{code}: {}", detail.as_ref())
        }),
    )
}
pub(super) const INVALID_REQUEST: &str = "Invalid GitHub import request";
pub(super) const INVALID_JSON: &str = "Request body is not valid JSON.";
pub(crate) fn handle(service: &GithubService, ctx: &Context, req: &Request) -> Response {
    let body = match req.json() {
        Ok(v) if v.is_object() => v,
        Ok(_) => {
            return Response::json(
                400,
                import_reply::refused(None, INVALID_REQUEST),
            )
        }
        Err(_) => {
            return Response::json(
                400,
                import_reply::invalid_json(),
            )
        }
    };
    let valid = |k: &str, min, max| {
        body[k]
            .as_str()
            .is_some_and(|s| boundary::text(&json!(boundary::trim(s)), min, max))
    };
    if !valid("source", 1, 512)
        || !valid("destinationParent", 1, 2000)
        || !valid("startRequestId", 1, 128)
        || body
            .get("targetDirectoryName")
            .is_some_and(|_| !valid("targetDirectoryName", 1, 100))
    {
        return Response::json(
            400,
            import_reply::refused(Some("import_request_invalid"), "Invalid GitHub import request."),
        );
    }
    let parent = match destination(
        ctx,
        req,
        boundary::trim(body["destinationParent"].as_str().unwrap()),
    ) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let lock = match service.mutation_lock(format!(
        "github-import:{}:{}",
        ctx.projects.tenant_id,
        boundary::trim(body["startRequestId"].as_str().unwrap())
    )) {
        Ok(lock) => lock,
        Err(e) => return failure("github_import_unavailable", e.detail),
    };
    let _lock = match lock.lock() {
        Ok(g) => g,
        Err(_) => {
            return failure(
                "github_import_unavailable",
                "GitHub import lock is unavailable.",
            )
        }
    };
    match complete(ctx, req, &body, &parent) {
        Ok(workspace) => Response::json(201, import_reply::created(workspace)),
        Err((code, message)) => failure(&code, message),
    }
}
fn destination(ctx: &Context, req: &Request, requested: &str) -> Result<PathBuf, Response> {
    let refuse =
        |code, message| Response::json(403, import_reply::refused(Some(code), message));
    let token = ctx.desktop_launch_token.trim();
    let actual = req
        .header("x-codevalanche-desktop-launch-token")
        .unwrap_or("")
        .trim();
    if token.is_empty() || !constant_equal(token.as_bytes(), actual.as_bytes()) {
        return Err(refuse(
            "github_import_desktop_required",
            "GitHub imports that write a local checkout require Codevalanche.",
        ));
    }
    if let Some(root) = &ctx.github_import_root {
        if !root.is_absolute() || root.to_string_lossy().contains('\0') {
            return Err(refuse(
                "github_import_picker_proof_invalid",
                "The configured GitHub import root is invalid.",
            ));
        }
        return Ok(root.clone());
    }
    let proof = req
        .header("x-codevalanche-desktop-workspace-picker-proof")
        .unwrap_or("");
    let parts = proof.split('.').collect::<Vec<_>>();
    let valid = (|| -> Option<()> {
        if proof.len() > 8192
            || parts.len() != 2
            || parts.iter().any(|s| {
                s.is_empty()
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            })
        {
            return None;
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(token.as_bytes()).ok()?;
        mac.update(parts[0].as_bytes());
        mac.verify_slice(&URL_SAFE_NO_PAD.decode(parts[1]).ok()?)
            .ok()?;
        let value: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).ok()?).ok()?;
        if !boundary::strict(
            &value,
            &["version", "purpose", "destinationParent", "expiresAt"],
        ) || value.as_object()?.len() != 4
            || value["version"] != 1
            || value["purpose"] != "github-import"
            || value["destinationParent"] != requested
            || !boundary::text(&value["destinationParent"], 1, 2000)
        {
            return None;
        }
        let expires = value["expiresAt"].as_f64()?;
        let now = chrono::DateTime::parse_from_rfc3339(&ctx.now())
            .ok()?
            .timestamp_millis();
        if !expires.is_finite()
            || expires.fract() != 0.0
            || expires <= now as f64
            || expires > (now + 120000) as f64
        {
            return None;
        }
        Some(())
    })();
    if valid.is_none() {
        return Err(refuse(
            "github_import_picker_proof_invalid",
            "Choose a clone folder using the Codevalanche picker.",
        ));
    }
    Ok(PathBuf::from(requested))
}
fn constant_equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |n, (a, b)| n | (a ^ b)) == 0
}
type ImportResult<T> = Result<T, (String, String)>;
fn err(code: &str, message: impl Into<String>) -> (String, String) {
    (code.into(), message.into())
}
fn complete(ctx: &Context, req: &Request, body: &Value, parent: &Path) -> ImportResult<Value> {
    let parsed = codevalanche_github::source::parse(&body["source"]);
    if parsed["ok"] != true {
        return Err(err(
            "source_invalid",
            parsed["detail"]
                .as_str()
                .unwrap_or("Invalid GitHub source."),
        ));
    }
    let mut options = json!({"startRequestId":body["startRequestId"]});
    if let Some(v) = body.get("targetDirectoryName") {
        options["targetDirectoryName"] = v.clone()
    }
    let plan = codevalanche_github::source::import_plan(&parsed["source"], &options);
    if plan["ok"] != true {
        return Err(err(
            "source_invalid",
            plan["detail"].as_str().unwrap_or("Invalid GitHub source."),
        ));
    }
    let plan = &plan["plan"];
    let start = plan["startRequestId"].as_str().unwrap();
    if let Some(existing) =
        codevalanche_projects::registry::find_start_request(&ctx.projects, start)
            .map_err(|e| err("github_import_unavailable", e.message))?
    {
        let root = workspace_root(&existing).map_err(|_| {
            err(
                "checkout_verification_failed",
                "The unfinished import has no verifiable checkout path.",
            )
        })?;
        ctx.root_guard
            .check(&ctx.projects, &root, existing["id"].as_str())
            .map_err(|e| err("github_import_unavailable", e.message))?;
        if existing["lifecycle"] == "ready" || existing["lifecycle"].is_null() {
            return Ok(existing);
        }
        verify(
            ctx,
            req,
            root.parent().ok_or_else(|| {
                err(
                    "checkout_verification_failed",
                    "The unfinished import's parent folder is unavailable.",
                )
            })?,
            &root,
            plan["cloneUrl"].as_str().unwrap(),
        )?;
        return register(ctx, &root, plan);
    }
    if !parent.is_absolute() {
        return Err(err(
            "destination_parent_invalid",
            "Choose an existing absolute folder for the clone.",
        ));
    }
    codevalanche_projects::fs::assert_physical_directory(parent).map_err(|_| {
        err(
            "destination_parent_invalid",
            "The chosen clone folder is unavailable.",
        )
    })?;
    ctx.root_guard
        .check(&ctx.projects, parent, None)
        .map_err(|e| err("destination_parent_invalid", e.message))?;
    let parent = parent.canonicalize().map_err(|_| {
        err(
            "destination_parent_invalid",
            "The chosen clone folder is unavailable.",
        )
    })?;
    let parent_identity = same_file::Handle::from_path(&parent)
        .map_err(|e| err("destination_parent_invalid", e.to_string()))?;
    let checkout = parent.join(plan["targetDirectoryName"].as_str().unwrap());
    if fs::symlink_metadata(&checkout).is_ok() {
        return Err(err(
            "destination_exists",
            "A folder with that repository name already exists in the chosen location.",
        ));
    }
    let repository = plan["nameWithOwner"].as_str().unwrap();
    let inspection =
        transport::client(ctx, req, &parent, repository).and_then(|mut c| c.inspect(30000));
    let private = inspection
        .as_ref()
        .is_ok_and(|v| v["visibility"] == "private");
    let authentication_unavailable = inspection.as_ref().is_err_and(|e| {
        ["provider_unauthenticated", "provider_unavailable"].contains(&e.code.as_str())
    });
    fs::create_dir(&checkout).map_err(|e| {
        err(
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "destination_exists"
            } else {
                "destination_parent_invalid"
            },
            e.to_string(),
        )
    })?;
    let owned = same_file::Handle::from_path(&checkout)
        .map_err(|e| err("destination_parent_invalid", e.to_string()))?;
    let args: Vec<&str> = plan["argv"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let clone = transport::git(
        ctx,
        req,
        &parent,
        &args,
        if private { Some(repository) } else { None },
        120000,
    );
    let outcome = (|| {
        let clone = clone.map_err(|e| {
            err(
                if private {
                    "github_auth_required"
                } else {
                    "github_import_unavailable"
                },
                e.to_string(),
            )
        })?;
        if clone.exit_code != Some(0) {
            return Err(err(
                if private || authentication_unavailable {
                    "github_auth_required"
                } else {
                    "clone_failed"
                },
                if clone.stderr.is_empty() {
                    clone.stdout
                } else {
                    clone.stderr
                },
            ));
        }
        verify(
            ctx,
            req,
            &parent,
            &checkout,
            plan["cloneUrl"].as_str().unwrap(),
        )?;
        register(ctx, &checkout, plan)
    })();
    if outcome.is_err()
        && codevalanche_projects::registry::find_start_request(&ctx.projects, start)
            .is_ok_and(|v| v.is_none())
    {
        cleanup(&parent, &parent_identity, &checkout, &owned)
    }
    outcome
}
fn register(ctx: &Context, root: &Path, plan: &Value) -> ImportResult<Value> {
    let branch = plan["branch"]
        .as_str()
        .map(|s| format!(" ({s})"))
        .unwrap_or_default();
    let body = json!({"name":plan["targetDirectoryName"],"templateId":"general_code_project","fidelityMode":"close","primarySource":"src_github","brief":format!("Imported from GitHub: {}{branch}.",plan["nameWithOwner"].as_str().unwrap()),"rootDir":root.to_string_lossy(),"startRequestId":plan["startRequestId"]});
    let mut projects = ctx.projects.clone();
    projects.now = ctx.now();
    let guard = |root: &Path, id: Option<&str>| ctx.root_guard.check(&projects, root, id);
    let value = codevalanche_projects::registry::handle_with_root_guard(
        &projects,
        "POST",
        None,
        &BTreeMap::new(),
        &body,
        &codevalanche_projects::preferences::ExistingProjectsSettings,
        &codevalanche_projects::registry::NoScheduledProjectAuthorities,
        &codevalanche_projects::registry::NoProjectAgentState,
        Some(&guard),
    )
    .map_err(|e| err("github_import_unavailable", e.message))?;
    Ok(value["workspace"].clone())
}
fn verify(
    ctx: &Context,
    req: &Request,
    parent: &Path,
    root: &Path,
    expected: &str,
) -> ImportResult<()> {
    codevalanche_projects::fs::assert_physical_directory(root).map_err(|_| {
        err(
            "checkout_verification_failed",
            "Git reported a clone but its checkout folder is missing.",
        )
    })?;
    let physical = root.canonicalize().map_err(|_| {
        err(
            "checkout_verification_failed",
            "Git reported a clone but its checkout folder is missing.",
        )
    })?;
    let parent = parent.canonicalize().map_err(|_| {
        err(
            "checkout_verification_failed",
            "The unfinished import's parent folder is unavailable.",
        )
    })?;
    if physical == parent || !physical.starts_with(&parent) {
        return Err(err(
            "checkout_verification_failed",
            "The clone resolved outside the chosen folder.",
        ));
    }
    ctx.root_guard
        .check(&ctx.projects, &physical, None)
        .map_err(|e| err("checkout_verification_failed", e.message))?;
    let valid = transport::checked_git(
        ctx,
        req,
        &physical,
        &["rev-parse", "--is-inside-work-tree"],
        None,
        90000,
    )
    .map_err(|e| err("checkout_verification_failed", e.to_string()))?;
    if valid.trim() != "true" {
        return Err(err(
            "checkout_verification_failed",
            "The clone is not a Git work tree.",
        ));
    }
    let remotes = transport::checked_git(ctx, req, &physical, &["remote", "-v"], None, 90000)
        .map_err(|e| err("origin_verification_failed", e.to_string()))?;
    if !remotes
        .lines()
        .any(|line| line.trim() == format!("origin\t{expected} (fetch)"))
    {
        return Err(err(
            "origin_verification_failed",
            "The cloned checkout does not have the expected GitHub origin.",
        ));
    }
    let _ = transport::git(
        ctx,
        req,
        &physical,
        &["rev-parse", "--verify", "HEAD"],
        None,
        90000,
    );
    Ok(())
}
fn cleanup(
    parent: &Path,
    parent_identity: &same_file::Handle,
    checkout: &Path,
    owned: &same_file::Handle,
) {
    let cleanup = (|| -> std::io::Result<()> {
        codevalanche_projects::fs::assert_physical_directory(parent)
            .map_err(std::io::Error::other)?;
        codevalanche_projects::fs::assert_physical_directory(checkout)
            .map_err(std::io::Error::other)?;
        if same_file::Handle::from_path(parent)? != *parent_identity
            || same_file::Handle::from_path(checkout)? != *owned
        {
            return Ok(());
        }
        let real = checkout.canonicalize()?;
        if real == parent || !real.starts_with(parent) {
            return Ok(());
        }
        let quarantine = parent.join(format!(".creator-import-cleanup-{}", uuid::Uuid::new_v4()));
        codevalanche_fs_atomic::atomic::move_entry(checkout, &quarantine)?;
        if same_file::Handle::from_path(&quarantine)? != *owned {
            return Ok(());
        }
        codevalanche_projects::fs::assert_physical_directory(&quarantine)
            .map_err(std::io::Error::other)?;
        fs::remove_dir_all(quarantine)
    })();
    let _ = cleanup;
}
