//! Opt in with `"codevalanche": {"isolatedPreview": true}` in package.json.
//! The dev server binds PORT, stores its test data under CODEVALANCHE_PREVIEW_DATA_DIR
//! and serves APIs on its own origin (CODEVALANCHE_PREVIEW_URL). It may retain
//! results alongside its data. Stop discards the temporary home. Project code
//! must cooperate. Process, filesystem and network access remain unchanged.
//! Each directory has a fresh identifier, independent of the project path,
//! requested port and launch token. Reopening retains earlier results separately.
use super::{node_path, Context, Inner, ProjectsError, Uuid, WebResult};
use std::{collections::BTreeMap, fs, path::PathBuf};

pub(super) struct Space {
    pub id: String,
    path: PathBuf,
    scratch: tempfile::TempDir,
}

impl Space {
    pub fn create(inner: &Inner, ctx: &Context, workspace: &str, launch: &str) -> WebResult<Self> {
        if !cfg!(windows) {
            return Err(unavailable());
        }
        // Only first-use parent directory creation and its ACL are shared.
        // Never hold the sessions lock, or wait on another server's launch.
        let base = {
            let _guard = inner.preview_directory.lock().map_err(|_| unavailable())?;
            ctx.private_dir("preview-runs")?
        };
        let id = Uuid::new_v4().to_string();
        let path = base.join(&id);
        fs::create_dir(&path)?;
        let scratch = tempfile::Builder::new()
            .prefix("scratch-")
            .tempdir_in(&path)?;
        fs::create_dir(path.join("data"))?;
        fs::create_dir(scratch.path().join("home"))?;
        fs::create_dir(scratch.path().join("tmp"))?;
        let receipt = serde_json::json!({"workspaceId":workspace, "launchId":launch, "spaceId":id, "startedAt":ctx.now()});
        codevalanche_projects::fs::write_atomic(
            &path.join("launch.json"),
            receipt.to_string().as_bytes(),
        )?;
        Ok(Self { id, path, scratch })
    }

    pub fn environment(&self, env: &mut BTreeMap<String, String>, proxy: Option<u16>) {
        // Windows environment keys are case insensitive, BTreeMap keys are not.
        env.retain(|key, _| {
            !matches!(
                key.to_ascii_uppercase().as_str(),
                "HOME" | "HOSTNAME" | "PORT" | "VITE_APP_API_URL" | "VITE_APP_ENABLE_API_MOCKING"
            )
        });
        let home = node_path(&self.scratch.path().join("home"));
        let temp = node_path(&self.scratch.path().join("tmp"));
        for key in [
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "XDG_DATA_HOME",
            "XDG_CACHE_HOME",
        ] {
            env.insert(key.into(), home.clone());
        }
        for key in ["TEMP", "TMP", "TMPDIR"] {
            env.insert(key.into(), temp.clone());
        }
        if let Some(port) = proxy {
            let origin = format!("http://127.0.0.1:{port}");
            env.insert("CODEVALANCHE_PREVIEW_URL".into(), origin.clone());
            env.insert("VITE_APP_API_URL".into(), origin);
            env.insert(
                "CODEVALANCHE_PREVIEW_DATA_DIR".into(),
                node_path(&self.path.join("data")),
            );
        }
    }
}

pub(super) fn unavailable() -> ProjectsError {
    ProjectsError::new(
        409,
        "preview_isolation_unavailable",
        "Preview isolation is unavailable.",
    )
}
