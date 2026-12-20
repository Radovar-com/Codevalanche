use super::{
    claude, codex_home,
    profiles::{self, Provider},
};
use crate::Context;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

pub(super) fn validate_source_home(ctx: &Context, home: &Path) -> Result<PathBuf, String> {
    let root = codex_home::lexical(&ctx.user_data);
    codex_home::validate_write_home(&root, home).map_err(|_| "source_home_invalid")?;
    let home = codex_home::lexical(home);
    // Old run copies and request staging are not native sign-in locations.
    let first = home.components().nth(root.components().count());
    if first.is_some_and(|part| {
        ["codex-run-homes", ".native-codex-metadata"].iter().any(|name| {
            part.as_os_str() == *name || cfg!(windows) && part.as_os_str().eq_ignore_ascii_case(*name)
        })
    }) {
        return Err("source_home_invalid".into());
    }
    Ok(home)
}

pub struct PreparedMetadataHome {
    pub context: Context,
    pub home: PathBuf,
    root: PathBuf,
    source: PathBuf,
    source_proof: String,
    auth_proof: String,
    pub account_ref: String,
}
struct StagingRoot {
    path: PathBuf,
    armed: bool,
}
impl Drop for StagingRoot {
    fn drop(&mut self) {
        if self.armed && profiles::directory(&self.path) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}
impl PreparedMetadataHome {
    pub fn prepare(ctx: &Context) -> Result<Self, String> {
        let source_home = Provider::Codex.home(ctx).ok_or("source_auth_absent")?;
        Self::prepare_from_home(ctx, &source_home)
    }

    pub(crate) fn prepare_from_home(ctx: &Context, home: &Path) -> Result<Self, String> {
        if !ctx.secret_authority_current() {
            return Err("codevalanche_desktop_secret_authority_stale".into());
        }
        assert_host_config(ctx)?;
        let source_home = validate_source_home(ctx, home)?;
        let source = source_home.join("auth.json");
        let source_proof = claude::fingerprint(&source).ok_or("source_auth_invalid")?;
        if profiles::codex_permission_error(&source_home).is_some() {
            return Err("source_auth_insecure_permissions".into());
        }
        let identity = profiles::inspect_codex_identity(&source_home, ctx.now_ms)
            .ok_or("source_auth_invalid")?;
        if identity["ready"] != true {
            return Err("source_auth_reconnect_required".into());
        }
        let bytes =
            crate::storage::read_bytes(&source, 1024 * 1024)?.ok_or("source_auth_absent")?;
        let document: serde_json::Value =
            crate::json_compat::from_slice(&bytes).map_err(|_| "source_auth_invalid")?;
        let root = ctx
            .user_data
            .join(".native-codex-metadata")
            .join(uuid::Uuid::new_v4().to_string());
        if !profiles::plain_path(&root) {
            return Err("request_isolation_failed".into());
        }
        fs::create_dir_all(&root).map_err(|_| "request_isolation_failed")?;
        let mut cleanup = StagingRoot {
            path: root.clone(),
            armed: true,
        };
        let home = root.join("codex-home");
        let cwd = root.join("workspace");
        let mut env = BTreeMap::new();
        // Only OS networking and TLS routing can enter the blank native environment.
        for key in [
            "SystemRoot",
            "SYSTEMROOT",
            "WINDIR",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        ] {
            if let Some(value) = ctx.env(key) {
                env.insert(key.to_string(), value.to_string());
            }
        }
        #[cfg(test)]
        for (key, value) in &ctx.env {
            if key.starts_with("FN2_") {
                env.insert(key.clone(), value.clone());
            }
        }
        for (key, segment) in [
            ("HOME", "os-home"),
            ("USERPROFILE", "os-home"),
            ("APPDATA", "app-data"),
            ("LOCALAPPDATA", "local-app-data"),
            ("TEMP", "temp"),
            ("TMP", "temp"),
            ("TMPDIR", "temp"),
            ("CODEX_HOME", "codex-home"),
        ] {
            let path = root.join(segment);
            fs::create_dir_all(&path).map_err(|_| "request_isolation_failed")?;
            env.insert(key.into(), path.display().to_string());
        }
        fs::create_dir(&cwd).map_err(|_| "request_isolation_failed")?;
        for (key, value) in [
            ("CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED", "1"),
            ("CODEX_EXEC_SERVER_URL", "none"),
            (
                "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
                "codevalanche-disabled://refresh.invalid",
            ),
            ("GIT_DISCOVERY_ACROSS_FILESYSTEM", "0"),
        ] {
            env.insert(key.into(), value.into());
        }
        env.insert("GIT_CEILING_DIRECTORIES".into(), root.display().to_string());
        for key in [
            "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH",
            "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH",
        ] {
            if let Some(value) = ctx.env(key) {
                env.insert(key.into(), value.into());
            }
        }
        env.insert(
            "CODEVALANCHE_NATIVE_CODEX_SOURCE_AUTH_PATH".into(),
            source.display().to_string(),
        );
        env.insert(
            "CODEVALANCHE_NATIVE_CODEX_SOURCE_AUTH_FINGERPRINT".into(),
            source_proof.clone(),
        );
        let sanitized = json!({"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":document["tokens"]["id_token"],"access_token":document["tokens"]["access_token"],"refresh_token":format!("codevalanche-disabled-refresh-{}",uuid::Uuid::new_v4()),"account_id":document["tokens"]["account_id"]},"last_refresh":super::iso(ctx.now_ms)});
        let bytes = serde_json::to_vec(&sanitized).map_err(|_| "request_isolation_failed")?;
        crate::storage::write_bytes_atomic(&home.join("auth.json"), &bytes)?;
        crate::storage::write_bytes_atomic(
            &home.join("environments.toml"),
            b"include_local = false\n",
        )?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for p in [&root, &home, &cwd] {
                fs::set_permissions(p, fs::Permissions::from_mode(0o700))
                    .map_err(|_| "request_isolation_failed")?;
            }
            fs::set_permissions(home.join("auth.json"), fs::Permissions::from_mode(0o600))
                .map_err(|_| "request_isolation_failed")?;
        }
        let prepared = Self {
            context: Context::new(
                cwd,
                env,
                ctx.now_ms,
                ctx.transport.clone(),
                ctx.custody.clone(),
            )?,
            home,
            root,
            source,
            source_proof,
            auth_proof: format!("{:x}", Sha256::digest(&bytes)),
            account_ref: identity["accountRef"]
                .as_str()
                .ok_or("source_auth_invalid")?
                .to_string(),
        };
        cleanup.armed = false;
        prepared.assert_current()?;
        Ok(prepared)
    }
    pub fn assert_current(&self) -> Result<(), String> {
        if !self.context.secret_authority_current() {
            return Err("codevalanche_desktop_secret_authority_stale".into());
        }
        assert_host_config(&self.context)?;
        if claude::fingerprint(&self.source).as_deref() != Some(&self.source_proof) {
            return Err("source_auth_reconnect_required".into());
        }
        if !profiles::directory(&self.root)
            || !profiles::directory(&self.home)
            || !profiles::directory(&self.context.user_data)
        {
            return Err("request_isolation_failed".into());
        }
        let bytes = crate::storage::read_bytes(&self.home.join("auth.json"), 1024 * 1024)?
            .ok_or("request_isolation_failed")?;
        if format!("{:x}", Sha256::digest(bytes)) != self.auth_proof {
            return Err("request_isolation_failed".into());
        }
        Ok(())
    }
}
impl Drop for PreparedMetadataHome {
    fn drop(&mut self) {
        if profiles::directory(&self.root)
            && self.home.starts_with(&self.root)
            && self.context.user_data.starts_with(&self.root)
        {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

fn assert_host_config(ctx: &Context) -> Result<(), String> {
    #[cfg(windows)]
    {
        #[cfg(test)]
        let declared = ctx.env("FN2_PROGRAMDATA").map(PathBuf::from);
        #[cfg(not(test))]
        let declared: Option<PathBuf> = None;
        let programdata = if let Some(declared) = declared {
            declared
        } else {
            use std::os::windows::ffi::OsStringExt;
            use windows_sys::Win32::{
                System::Com::CoTaskMemFree,
                UI::Shell::{FOLDERID_ProgramData, SHGetKnownFolderPath},
            };
            let mut pointer = std::ptr::null_mut();
            // SAFETY: known folder id is a fixed native constant; the API allocates one
            // null-terminated result which is freed on every successful return below.
            if unsafe {
                SHGetKnownFolderPath(&FOLDERID_ProgramData, 0, std::ptr::null_mut(), &mut pointer)
            } != 0
                || pointer.is_null()
            {
                return Err("host_config_isolation_failed".into());
            }
            let mut length = 0;
            while length < 32768 && unsafe { *pointer.add(length) } != 0 {
                length += 1;
            }
            let value = if length < 32768 {
                Some(PathBuf::from(std::ffi::OsString::from_wide(unsafe {
                    std::slice::from_raw_parts(pointer, length)
                })))
            } else {
                None
            };
            // SAFETY: SHGetKnownFolderPath returned this COM task allocation.
            unsafe {
                CoTaskMemFree(pointer.cast());
            }
            value.ok_or("host_config_isolation_failed")?
        };
        if !programdata.is_absolute() {
            return Err("host_config_isolation_failed".into());
        }
        for file in ["config.toml", "requirements.toml"] {
            if fs::symlink_metadata(programdata.join("OpenAI/Codex").join(file)).is_ok() {
                return Err("host_config_isolation_failed".into());
            }
        }
    }
    #[cfg(unix)]
    {
        let _ = ctx;
        for path in [
            "/etc/codex/config.toml",
            "/etc/codex/managed_config.toml",
            "/etc/codex/requirements.toml",
        ] {
            if fs::symlink_metadata(path).is_ok() {
                return Err("host_config_isolation_failed".into());
            }
        }
        #[cfg(target_os = "macos")]
        if fs::symlink_metadata("/Library/Application Support/OpenAI/Codex/config.toml").is_ok() {
            return Err("host_config_isolation_failed".into());
        }
    }
    Ok(())
}
