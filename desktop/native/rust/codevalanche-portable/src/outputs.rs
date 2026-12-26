//! A produced file lives in a project, outside .creator. Only transfer files
//! actually named by messages. Never follow a pointer into an external checkout.
use crate::{
    archive, check,
    paths::{self, WORK},
    Result,
};
use codevalanche_conversations::{attachments, Context};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

pub fn allowed(name: &str) -> bool {
    let mut parts = name.splitn(4, '/');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("outputs"), Some(tenant), Some(wid), Some(relative)) => {
            codevalanche_projects::context::valid_tenant(tenant)
                && codevalanche_projects::context::valid_workspace_id(wid)
                && relative.split('/').all(|s| !s.starts_with('.'))
                && !codevalanche_projects::files::is_protected_path(relative)
                && !codevalanche_projects::fs::climbs(relative)
                && relative.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "png"
                            | "jpeg"
                            | "jpg"
                            | "webp"
                            | "gif"
                            | "svg"
                            | "pdf"
                            | "txt"
                            | "csv"
                            | "md"
                            | "markdown"
                            | "json"
                            | "webm"
                            | "mp4"
                            | "m4v"
                            | "mov"
                            | "ogv"
                            | "mp3"
                            | "m4a"
                            | "wav"
                            | "ogg"
                            | "oga"
                            | "opus"
                    )
                })
        }
        _ => false,
    }
}

#[derive(Default)]
pub struct Files {
    supplied: BTreeSet<String>,
    required: BTreeSet<String>,
}

impl Files {
    pub fn path(&mut self, root: &Path, name: &str) -> Result<PathBuf> {
        let relative = name.strip_prefix("outputs/").ok_or("output")?;
        check(self.supplied.insert(name.to_owned()))?;
        Ok(root.join(WORK).join(relative))
    }

    pub fn require(&mut self, ctx: &Context, wid: &str, relative: &str, size: u64) -> Result<()> {
        let name = format!("outputs/{}/{wid}/{relative}", ctx.projects.tenant_id);
        check(paths::allowed(&name))?;
        if self.supplied.contains(&name) {
            let folder = ctx.projects.workspace_dir(wid).map_err(|_| "project")?;
            check(folder.join(relative).metadata()?.len() == size)?;
            attachments::read_produced(ctx, wid, relative, None).map_err(|_| "produced")?;
        }
        self.required.insert(name);
        Ok(())
    }

    pub fn complete(&self) -> Result<()> {
        check(self.supplied == self.required)
    }

    pub fn export(&self, source: &Path, writer: &mut archive::Writer) -> Result<()> {
        for name in &self.required {
            let mut fields = name.splitn(4, '/').skip(1);
            let folder = source
                .join(WORK)
                .join(fields.next().ok_or("tenant")?)
                .join(fields.next().ok_or("project")?);
            let relative = fields.next().ok_or("relative")?;
            check(!paths::exists(
                &folder.join(".creator/workspace-root.json"),
            )?)?;
            let path = codevalanche_projects::fs::checked_path(&folder, relative, false)
                .map_err(|_| "output")?;
            let bytes = archive::bytes(&path)?;
            crate::profile::inspect_content(&bytes)?;
            writer.add(name, &bytes)?;
        }
        Ok(())
    }
}

#[test]
fn a_produced_file_with_dots_in_its_name_travels_and_a_climb_does_not() {
    for path in ["report.pdf", "out/raport..final.pdf", "app/[...slug]/image.png"] {
        assert!(allowed(&format!("outputs/local/project/{path}")), "{path}");
    }
    for path in ["../x.png", "a/../x.png", "a\\..\\x.png", "a/.. /x.png", "a/.../x.png"] {
        assert!(!allowed(&format!("outputs/local/project/{path}")), "{path}");
    }
}
