//! Prepare a page in the numbered QA lane through the real store, without adding a publication route to the app.
use codevalanche_projects::{fs, pages, ProjectsContext};
use serde_json::json;
use std::{env, path::PathBuf};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [workspace, tenant, owner, conversation, run, title, version, previous] = args.as_slice() else {
        return Err("Expected a QA workspace, tenant, owner, conversation, fixture run, title, version and prior page id.".into());
    };
    let token = run.strip_prefix("qa-pages-").ok_or("Only QA fixture runs are accepted.")?;
    if uuid::Uuid::parse_str(token)?.to_string() != token || !matches!(version.as_str(), "1" | "2") {
        return Err("Invalid QA fixture identity or version.".into());
    }
    let base = PathBuf::from(env::var("STACHETA_APPDATA")?);
    if !base.is_absolute() || env::var("STACHETA_QA_PREPARED_LANE").as_deref() != Ok("1") {
        return Err("Only an explicitly prepared first QA lane may receive fixture pages.".into());
    }
    let live = base.join("creator-desktop-test-1/live");
    let storage = live.join("projects");
    fs::assert_physical_directory(&storage).map_err(|e| e.message)?;
    let ctx = ProjectsContext {
        storage_root: storage.canonicalize()?, profile_dir: live.clone(), home_dir: live,
        tenant_id: tenant.clone(), owner_id: owner.clone(), now: chrono::Utc::now().to_rfc3339(), authorization: None,
    };
    let manifest = ctx.manifest(workspace).map_err(|e| e.message)?;
    let cwd = ctx.root(&manifest).map_err(|e| e.message)?;
    if !cwd.starts_with(&ctx.storage_root) || !ctx.workspace_dir(workspace).map_err(|e| e.message)?.canonicalize()?.starts_with(&ctx.storage_root) {
        return Err("The fixture workspace and registry must both belong to the QA projects directory.".into());
    }
    let file = format!("{run}-v{version}.html");
    let mut args = json!({"path":file,"title":title,"summary":format!("Offline QA fixture, version {version}")});
    if version == "2" {
        args["page_id"] = json!(previous);
        args["base_version"] = json!(1);
    } else if previous != "-" {
        return Err("The first fixture version cannot replace a page.".into());
    }
    let receipt = pages::publish(&ctx, workspace, conversation, "Offline QA fixture", run, version, &cwd, args.as_object().unwrap()).map_err(|e| e.message)?;
    println!("{receipt}");
    Ok(())
}
