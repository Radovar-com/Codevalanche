use crate::{
    err,
    static_site::{self, File, Site},
    PublishingService, Result,
};
use base64::Engine;
use codevalanche_workspace_web_core::{CommandSpec, Context, Request};
use rand::RngCore;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
#[derive(Clone)]
pub(crate) struct Plan {
    token: String,
    repo: String,
    visibility: String,
    site: Site,
    expires: i64,
}
fn random() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn now(ctx: &Context) -> i64 {
    chrono::DateTime::parse_from_rfc3339(&ctx.now())
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}
fn root(m: &Value) -> Result<PathBuf> {
    codevalanche_workspace_web_core::workspace_root(m).map_err(|_| err("publishFailed"))
}
fn state_path(ctx: &Context, m: &Value) -> Result<PathBuf> {
    let metadata = ctx.metadata(m).map_err(|_| err("stateInvalid"))?;
    codevalanche_projects::fs::checked_path(&metadata, ".creator/pages.json", true)
        .map_err(|_| err("stateInvalid"))
}
fn load(ctx: &Context, m: &Value) -> Result<Option<Value>> {
    let file = state_path(ctx, m)?;
    let value = match codevalanche_projects::fs::read_json(&file) {
        Ok(v) => v,
        Err(_) if !file.exists() => return Ok(None),
        Err(_) => return Err(err("stateInvalid")),
    };
    if !valid_repo(value["repo"].as_str().unwrap_or(""))
        || !matches!(value["visibility"].as_str(), Some("public" | "private"))
        || !safe_integer(&value["repoId"])
    {
        return Err(err("stateInvalid"));
    }
    Ok(Some(value))
}
fn save(ctx: &Context, m: &Value, state: &Value) -> Result<()> {
    let file = state_path(ctx, m)?;
    codevalanche_projects::fs::write_atomic(&file, state.to_string().as_bytes())
        .map_err(|_| err("stateInvalid"))
}
fn gh(ctx: &Context, req: &Request, args: &[String], body: Option<Value>) -> Result<(i32, Value)> {
    let access = ctx.github.as_ref().ok_or_else(|| err("ghMissing"))?;
    let cwd = ctx
        .private_dir("github-pages")
        .map_err(|_| err("githubFailed"))?;
    let mut spec = CommandSpec::new(&access.executable, cwd);
    spec.args = args.to_vec();
    spec.env = ctx.github_env().map_err(|_| err("ghLogin"))?;
    spec.timeout_ms = 60_000;
    spec.max_output = 8 * 1024 * 1024;
    if let Some(body) = body {
        spec.args.extend(["--input".into(), "-".into()]);
        spec.input = body.to_string().into_bytes()
    }
    let result = ctx
        .processes
        .run(&spec, &req.cancelled)
        .map_err(|_| err("githubFailed"))?;
    let data = serde_json::from_str(&result.stdout).unwrap_or(json!({}));
    let code = if result.exit_code == Some(0) {
        0
    } else {
        regex::Regex::new(r"HTTP (\d{3})")
            .unwrap()
            .captures(&result.stderr)
            .and_then(|c| c[1].parse().ok())
            .unwrap_or(1)
    };
    Ok((code, data))
}
fn request(
    ctx: &Context,
    req: &Request,
    endpoint: &str,
    method: &str,
    body: Option<Value>,
) -> Result<(i32, Value)> {
    gh(
        ctx,
        req,
        &[
            "api".into(),
            endpoint.into(),
            "--method".into(),
            method.into(),
        ],
        body,
    )
}
fn api(
    ctx: &Context,
    req: &Request,
    endpoint: &str,
    method: &str,
    body: Option<Value>,
) -> Result<Value> {
    let (code, value) = request(ctx, req, endpoint, method, body)?;
    if code != 0 {
        return Err(err(if code == 403 {
            "rights"
        } else if code == 422 {
            "occupied"
        } else {
            "githubFailed"
        }));
    }
    Ok(value)
}
/// The published site's Pages facts: a site GitHub no longer has is a failed deployment, to be published again.
fn pages_api(ctx: &Context, req: &Request, endpoint: &str) -> Result<Value> {
    match request(ctx, req, endpoint, "GET", None)? {
        (0, value) => Ok(value),
        (404, _) => Err(err("deployFailed")),
        (403, _) => Err(err("rights")),
        _ => Err(err("githubFailed")),
    }
}
fn account(ctx: &Context, req: &Request) -> Result<Value> {
    if gh(
        ctx,
        req,
        &[
            "auth".into(),
            "status".into(),
            "--hostname".into(),
            "github.com".into(),
        ],
        None,
    )?
    .0 != 0
    {
        return Err(err("ghLogin"));
    }
    let user = api(ctx, req, "user", "GET", None)?;
    if !regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")
        .unwrap()
        .is_match(user["login"].as_str().unwrap_or(""))
    {
        return Err(err("githubFailed"));
    }
    Ok(user)
}
fn valid_repo(repo: &str) -> bool {
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    regex::Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
        .unwrap()
        .is_match(owner)
        && valid_name(name)
}
fn valid_name(name: &str) -> bool {
    !name.starts_with(['-', '.'])
        && regex::Regex::new(r"^[A-Za-z0-9_.-]{1,100}$")
            .unwrap()
            .is_match(name)
}
fn scan(root: &Path) -> Result<Vec<File>> {
    let scanned = static_site::scan(root, true)?;
    if !scanned.findings.is_empty() {
        return Err(crate::PublishError {
            code: "secrets".into(),
            findings: scanned.findings,
        });
    }
    Ok(scanned.files)
}
fn check_repo(ctx: &Context, req: &Request, state: &Value) -> Result<()> {
    let value = api(
        ctx,
        req,
        &format!("repos/{}", state["repo"].as_str().unwrap_or("")),
        "GET",
        None,
    )?;
    if value["id"].as_f64() != state["repoId"].as_f64()
        || value["full_name"] != state["repo"]
        || value["private"] != json!(state["visibility"] == "private")
    {
        return Err(err("destinationChanged"));
    }
    Ok(())
}
pub(crate) fn inspect(
    service: &PublishingService,
    ctx: &Context,
    req: &Request,
    m: &Value,
) -> Result<Value> {
    let Some(site) = static_site::detect(&root(m)?)? else {
        return Ok(json!({"available":false}));
    };
    if gh(
        ctx,
        req,
        &[
            "auth".into(),
            "status".into(),
            "--hostname".into(),
            "github.com".into(),
        ],
        None,
    )?
    .0 != 0
    {
        return Err(err("ghLogin"));
    }
    let mut value = status(service, ctx, req, m)?;
    value["available"] = json!(true);
    value["kind"] = json!(site.kind);
    Ok(value)
}
pub(crate) fn prepare(
    ctx: &Context,
    req: &Request,
    m: &Value,
    body: &Value,
) -> Result<(Plan, Value)> {
    let name = body["name"].as_str().unwrap_or("");
    let visibility = body["visibility"].as_str().unwrap_or("");
    if !valid_name(name) {
        return Err(err("invalidName"));
    }
    let root = root(m)?;
    let site = static_site::detect(&root)?.ok_or_else(|| err("notStatic"))?;
    scan(&root)?;
    let user = account(ctx, req)?;
    let state = load(ctx, m)?;
    let repo = state
        .as_ref()
        .and_then(|s| s["repo"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{}/{name}", user["login"].as_str().unwrap()));
    let visibility = state
        .as_ref()
        .and_then(|s| s["visibility"].as_str())
        .unwrap_or(visibility)
        .to_owned();
    if repo.split('/').next() != user["login"].as_str() {
        return Err(err("accountChanged"));
    }
    if visibility == "private"
        && !matches!(
            user["plan"]["name"].as_str(),
            Some("pro" | "team" | "business" | "enterprise")
        )
    {
        return Err(err("privatePlan"));
    }
    if let Some(state) = &state {
        check_repo(ctx, req, state)?
    } else {
        let code = request(ctx, req, &format!("repos/{repo}"), "GET", None)?.0;
        if code == 0 {
            return Err(err("occupied"));
        }
        if code != 404 {
            return Err(err("rights"));
        }
    }
    let plan = Plan {
        token: random(),
        repo,
        visibility,
        site,
        expires: now(ctx) + 600_000,
    };
    let result = json!({"token":plan.token,"repo":plan.repo,"visibility":plan.visibility,"site":plan.site,"expires":plan.expires,"update":state.is_some(),"build":plan.site.command.as_ref().map(|c|c.join(" "))});
    Ok((plan, result))
}
fn status(service: &PublishingService, ctx: &Context, req: &Request, m: &Value) -> Result<Value> {
    let Some(state) = load(ctx, m)? else {
        return Ok(json!({"published":false}));
    };
    let mut result = json!({"published":true,"repo":state["repo"],"visibility":state["visibility"],"pending":false});
    let (Some(commit), Some(proof)) = (
        state["commit"].as_str().filter(|s| !s.is_empty()),
        state["proof"].as_str().filter(|s| !s.is_empty()),
    ) else {
        return Ok(result);
    };
    let inner = (|| -> Result<bool> {
        check_repo(ctx, req, &state)?;
        let repo = state["repo"].as_str().unwrap();
        let pages = pages_api(ctx, req, &format!("repos/{repo}/pages"))?;
        let build = pages_api(ctx, req, &format!("repos/{repo}/pages/builds/latest"))?;
        let (owner, name) = repo.split_once('/').unwrap();
        let expected = format!(
            "https://{}.github.io/{}",
            owner.to_lowercase(),
            if name.to_lowercase() == format!("{}.github.io", owner.to_lowercase()) {
                String::new()
            } else {
                format!("{name}/")
            }
        );
        if build["status"] == "errored" && build["commit"] == commit {
            return Err(err("deployFailed"));
        }
        let live = build["status"] == "built"
            && build["commit"] == commit
            && pages["html_url"] == expected
            && pages["source"]["branch"] == "gh-pages"
            && pages["source"]["path"] == "/"
            && service.verification.proof(
                &format!("{expected}.publish-proof.txt?v={proof}"),
                proof,
                &req.cancelled,
            );
        if live {
            result["url"] = json!(expected)
        }
        Ok(live)
    })();
    match inner {
        Ok(live) => result["pending"] = json!(!live),
        Err(e) if e.code == "destinationChanged" => return Err(e),
        Err(e) => result["code"] = json!(e.code),
    };
    Ok(result)
}
fn build_env(
    ctx: &Context,
    runtime: &std::collections::BTreeMap<String, String>,
    node_dir: &Path,
) -> std::collections::BTreeMap<String, String> {
    let allowed = [
        "APPDATA",
        "COMSPEC",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "LANG",
        "LC_ALL",
        "LOCALAPPDATA",
        "NODE",
        "NUMBER_OF_PROCESSORS",
        "OS",
        "PATH",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
        "SHELL",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "USER",
        "USERNAME",
        "USERPROFILE",
        "WINDIR",
    ];
    let mut env = ctx
        .environment
        .iter()
        .chain(runtime.iter())
        .filter(|(k, _)| allowed.contains(&k.to_ascii_uppercase().as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect::<std::collections::BTreeMap<_, _>>();
    let paths = env
        .remove("PATH")
        .or_else(|| env.remove("Path"))
        .unwrap_or_default();
    let paths = std::iter::once(PathBuf::from(crate::files::native_path_text(node_dir)))
        .chain(std::env::split_paths(&paths))
        .collect::<Vec<_>>();
    env.insert(
        "PATH".into(),
        std::env::join_paths(paths)
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
    );
    env.insert("NODE_ENV".into(), "production".into());
    env.insert("NEXT_TELEMETRY_DISABLED".into(), "1".into());
    env
}
fn build(ctx: &Context, req: &Request, root: &Path, site: &Site, repo: &str) -> Result<Vec<File>> {
    let (owner, name) = repo.split_once('/').unwrap();
    let base = if name.to_lowercase() == format!("{}.github.io", owner.to_lowercase()) {
        "/".to_owned()
    } else {
        format!("/{name}/")
    };
    if site.kind == "next" && site.base_path.as_deref().unwrap_or("") != base.trim_end_matches('/')
    {
        return Err(err("basePath"));
    }
    let runtime = ctx
        .nodes
        .resolve(
            codevalanche_workspace_web_core::NodePurpose::SiteBuild,
            &req.cancelled,
        )
        .map_err(|_| err("buildFailed"))?;
    let node_dir = runtime
        .executable
        .parent()
        .ok_or_else(|| err("buildFailed"))?;
    let candidates = [
        node_dir.join("node_modules/npm/bin/npm-cli.js"),
        node_dir.join("../lib/node_modules/npm/bin/npm-cli.js"),
    ];
    let npm = candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| err("buildFailed"))?;
    let output = root.join(&site.output);
    let before = std::fs::metadata(output.join("index.html"))
        .ok()
        .and_then(|m| m.modified().ok());
    let started = SystemTime::now();
    let mut spec = CommandSpec::new(&runtime.executable, root);
    spec.args = vec![
        crate::files::native_path_text(&npm),
        "run".into(),
        "build".into(),
    ];
    if site.kind != "next" {
        spec.args
            .extend(["--", "--base", &base, "--outDir", "dist", "--emptyOutDir"].map(str::to_owned))
    }
    spec.env = build_env(ctx, &runtime.env, node_dir);
    spec.timeout_ms = 600_000;
    spec.max_output = 2 * 1024 * 1024;
    if ctx
        .processes
        .run(&spec, &req.cancelled)
        .map_err(|_| err("buildFailed"))?
        .exit_code
        != Some(0)
    {
        return Err(err("buildFailed"));
    }
    let after = std::fs::metadata(output.join("index.html"))
        .ok()
        .and_then(|m| m.modified().ok())
        .ok_or_else(|| err("buildFailed"))?;
    if Some(after) == before || after + Duration::from_secs(1) < started {
        return Err(err("buildFailed"));
    }
    let built = static_site::scan(&output, false)?;
    if !built.findings.is_empty() {
        return Err(crate::PublishError {
            code: "secrets".into(),
            findings: built.findings,
        });
    }
    scan(root)?;
    Ok(built.files)
}
pub(crate) fn publish(
    service: &PublishingService,
    ctx: &Context,
    req: &Request,
    m: &Value,
    body: &Value,
    plan: Option<Plan>,
) -> Result<Value> {
    let plan = plan.ok_or_else(|| err("confirmation"))?;
    let repo = body["repo"].as_str().unwrap_or("");
    let visibility = body["visibility"].as_str().unwrap_or("");
    if plan.token != body["token"]
        || plan.repo != repo
        || plan.visibility != visibility
        || plan.expires < now(ctx)
    {
        return Err(err("confirmation"));
    }
    if account(ctx, req)?["login"].as_str() != repo.split('/').next() {
        return Err(err("accountChanged"));
    }
    let root = root(m)?;
    if static_site::detect(&root)?.as_ref() != Some(&plan.site) {
        return Err(err("projectChanged"));
    }
    let mut files = scan(&root)?;
    if plan.site.command.is_some() {
        files = build(ctx, req, &root, &plan.site, repo)?
    }
    files = if plan.site.kind == "html" {
        static_site::select_assets(files)
    } else {
        files
            .into_iter()
            .filter(|f| ![".nojekyll", ".publish-proof.txt"].contains(&f.name.as_str()))
            .collect()
    };
    let (owner, name) = repo.split_once('/').unwrap();
    if plan.site.kind == "html"
        && name.to_lowercase() != format!("{}.github.io", owner.to_lowercase())
    {
        let prefix = format!("/{name}/");
        let quoted = regex::Regex::new(r#"["'`](\/(?:[^/"'`\s<>][^"'`\s<>]*)?)["'`]"#).unwrap();
        let css = regex::Regex::new(r"url\(\s*(/[^/\s)][^\s)]*)\s*\)").unwrap();
        let ext = regex::Regex::new(r"(?i)\.(?:html?|css|m?js|json|webmanifest)$").unwrap();
        for file in &files {
            if ext.is_match(&file.name) {
                let text = String::from_utf8_lossy(&file.content);
                if quoted
                    .captures_iter(&text)
                    .chain(css.captures_iter(&text))
                    .any(|c| !c[1].starts_with(&prefix))
                {
                    return Err(err("assetPaths"));
                }
            }
        }
    }
    if !files.iter().any(|f| f.name == "index.html") {
        return Err(err("notStatic"));
    }
    if files
        .iter()
        .any(|f| f.name == "CNAME" || f.name.starts_with(".github/"))
    {
        return Err(err("scanBlocked"));
    }
    let mut state = if let Some(state) = load(ctx, m)? {
        if state["repo"] != repo || state["visibility"] != visibility {
            return Err(err("destinationChanged"));
        }
        check_repo(ctx, req, &state)?;
        state
    } else {
        let created = api(
            ctx,
            req,
            "user/repos",
            "POST",
            Some(json!({"name":name,"private":visibility=="private","auto_init":true})),
        )?;
        if created["full_name"] != repo
            || created["private"] != json!(visibility == "private")
            || !safe_integer(&created["id"])
        {
            return Err(err("destinationChanged"));
        }
        let state = json!({"repo":repo,"visibility":visibility,"repoId":created["id"]});
        save(ctx, m, &state)?;
        state
    };
    let proof = random();
    files.extend([
        File {
            name: ".nojekyll".into(),
            content: vec![],
        },
        File {
            name: ".publish-proof.txt".into(),
            content: proof.as_bytes().to_vec(),
        },
    ]);
    let mut tree = vec![];
    for file in files {
        let blob = api(
            ctx,
            req,
            &format!("repos/{repo}/git/blobs"),
            "POST",
            Some(
                json!({"content":base64::engine::general_purpose::STANDARD.encode(file.content),"encoding":"base64"}),
            ),
        )?;
        tree.push(json!({"path":file.name,"mode":"100644","type":"blob","sha":blob["sha"]}))
    }
    let tree = api(
        ctx,
        req,
        &format!("repos/{repo}/git/trees"),
        "POST",
        Some(json!({"tree":tree})),
    )?;
    let (previous_code, previous) = request(
        ctx,
        req,
        &format!("repos/{repo}/git/ref/heads/gh-pages"),
        "GET",
        None,
    )?;
    if previous_code != 0 && previous_code != 404 {
        return Err(err("rights"));
    }
    let commit = api(
        ctx,
        req,
        &format!("repos/{repo}/git/commits"),
        "POST",
        Some(
            json!({"message":"Publish static site","tree":tree["sha"],"parents":if previous_code==0{vec![previous["object"]["sha"].clone()]}else{vec![]} }),
        ),
    )?;
    let endpoint = format!(
        "repos/{repo}/git/refs{}",
        if previous_code == 0 {
            "/heads/gh-pages"
        } else {
            ""
        }
    );
    let body = if previous_code == 0 {
        json!({"sha":commit["sha"],"force":false})
    } else {
        json!({"ref":"refs/heads/gh-pages","sha":commit["sha"]})
    };
    api(
        ctx,
        req,
        &endpoint,
        if previous_code == 0 { "PATCH" } else { "POST" },
        Some(body),
    )?;
    state["commit"] = commit["sha"].clone();
    state["proof"] = json!(proof);
    save(ctx, m, &state)?;
    let pages = request(ctx, req, &format!("repos/{repo}/pages"), "GET", None)?.0;
    if pages != 0 && pages != 404 {
        return Err(err("rights"));
    }
    api(
        ctx,
        req,
        &format!("repos/{repo}/pages"),
        if pages == 0 { "PUT" } else { "POST" },
        Some(json!({"source":{"branch":"gh-pages","path":"/"},"build_type":"legacy"})),
    )?;
    api(
        ctx,
        req,
        &format!("repos/{repo}/pages/builds"),
        "POST",
        None,
    )?;
    status(service, ctx, req, m)
}

fn safe_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
}
