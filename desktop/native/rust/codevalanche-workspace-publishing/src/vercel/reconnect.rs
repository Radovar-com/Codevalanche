//! A linked folder is an existing destination, never a request to create or relink it.
use super::*;

#[derive(serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Link {
    project_id: String,
    org_id: String,
    project_name: String,
    codevalanche_scope: String,
}

impl Link {
    fn read(root: &Path) -> Result<Option<Self>> {
        let invalid = || err("vercel_link_invalid");
        let directory = root.join(".vercel");
        match fs::symlink_metadata(&directory) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_dir() && !files::indirection(&m) => (),
            _ => return Err(invalid()),
        }
        single_file(&directory.join("project.json"))?;
        let raw = match files::read(root, ".vercel/project.json", 16384) {
            Ok(raw) => raw,
            Err(e) if e.code == "missing" => return Ok(None),
            Err(_) => return Err(invalid()),
        };
        let link: Self = serde_json::from_slice(&raw).map_err(|_| invalid())?;
        if !valid_name(&link.project_name)
            || !valid_name(&link.codevalanche_scope)
            || !matches(r"^prj_[A-Za-z0-9]+$", &link.project_id)
            || !matches(r"^[A-Za-z0-9_]+$", &link.org_id)
        {
            return Err(invalid());
        }
        Ok(Some(link))
    }

    // Only public destination metadata contributes to the review revision.
    // The client cannot choose IDs or confer authority with this value.
    fn revision(&self) -> String {
        let fields = json!([
            self.project_id,
            self.org_id,
            self.project_name,
            self.codevalanche_scope
        ]);
        format!("{:x}", Sha256::digest(fields.to_string().as_bytes()))
    }

    fn view(self) -> settings_view::VercelLinkView {
        let revision = self.revision();
        settings_view::VercelLinkView { project: self.project_name, scope: self.codevalanche_scope, revision }
    }
}

pub(super) fn valid_connection(body: &Value, fields: usize) -> bool {
    let shape = match text(body, "action") {
        "connect" => fields == 2,
        "reconnect" => {
            fields == 4
                && (1..=256).contains(&text(body, "workspaceId").chars().count())
                && matches(r"^[0-9a-f]{64}$", text(body, "revision"))
        }
        _ => false,
    };
    shape && (8..=4096).contains(&text(body, "token").chars().count())
}

pub(super) fn workspace(ctx: &Context, id: &str) -> Result<Value> {
    ctx.workspace(id, "workspace.read")
        .map_err(|_| err("vercel_request_failed"))
}

fn destination(manifest: &Value) -> Result<(PathBuf, Option<Link>)> {
    let root = local(Path::new(text(manifest, "rootDir")))?;
    let link = Link::read(&root)?;
    Ok((root, link))
}

pub(super) fn review(manifest: Option<&Value>) -> Result<Option<settings_view::VercelLinkView>> {
    let Some(manifest) = manifest else {
        return Ok(None);
    };
    let (_, link) = destination(manifest)?;
    Ok(link.map(|link| link.view()))
}

impl VercelPublisher {
    pub(super) fn reconnect(
        &self,
        ctx: &Context,
        body: &Value,
        cancelled: &AtomicBool,
    ) -> Result<()> {
        let id = text(body, "workspaceId");
        let token = text(body, "token");
        let (root, link) = destination(&workspace(ctx, id)?)?;
        let link = link.ok_or_else(|| err("vercel_link_required"))?;
        if link.revision() != text(body, "revision") {
            return Err(err("vercel_target_changed"));
        }
        let user = self.candidate(ctx, token, cancelled)?;
        let account = text(&user["user"], "id");
        let username = text(&user["user"], "username");
        if account.is_empty() || username.is_empty() {
            return Err(err("vercel_not_authenticated"));
        }
        let scope = self.scope(ctx, &link.codevalanche_scope, token, &user, cancelled)?;
        match scope.team.as_deref() {
            Some(id) if link.org_id == id => (),
            None if link.codevalanche_scope == username && link.org_id == account => (),
            _ => return Err(err("vercel_scope_unavailable")),
        }
        let project = self.project(ctx, &scope, &link.project_name, token, cancelled)?;
        if project["id"] != link.project_id || project["accountId"] != link.org_id {
            return Err(err("vercel_target_changed"));
        }
        write_token(ctx, token, cancelled, || {
            // Access, folder and IDs can all change during the remote reads or sealing.
            let (now, latest) = destination(&workspace(ctx, id)?)?;
            if now != root || latest.as_ref() != Some(&link) {
                return Err(err("vercel_target_changed"));
            }
            Ok(())
        })
    }
}
