//! Which backend an installation carries (FN-8).
//!
//! The `full` installer ships the Next standalone server and `node.exe`; the
//! `native` installer ships neither, only the verified static export of every
//! page (`resources/app/studio-static`) and the data files native handlers
//! read (`resources/app/lib/desktop/*.json`). Both are described here, once,
//! so the boot, the static host and the handlers that resolve paths against
//! Next's old working directory agree on one answer.
use std::path::{Path, PathBuf};

/// Explicit static export directory (Astra 129 seam, kept).
pub const STATIC_STUDIO_DIR_ENV: &str = "CODEVALANCHE_DESKTOP_STATIC_STUDIO_DIR";
/// The allowlist every static export carries (`scripts/astra129/build-static-studio.mjs`).
pub const STATIC_STUDIO_MANIFEST: &str = "studio-static-manifest.json";
/// Where the native payload places the export, under the app root.
pub const NATIVE_STATIC_STUDIO_DIR: &str = "studio-static";
/// Why a Node backend cannot be woken in an installation that does not carry one.
pub const NODE_BACKEND_NOT_PACKAGED: &str = "node_backend_not_packaged";

/// `<app_root>/.next/standalone/server.js`, the Next server of a full payload.
pub fn standalone_server(app_root: &Path) -> PathBuf {
    app_root.join(".next").join("standalone").join("server.js")
}

/// A directory holding a native payload's static export.
pub fn carries_native_export(app_root: &Path) -> bool {
    app_root
        .join(NATIVE_STATIC_STUDIO_DIR)
        .join(STATIC_STUDIO_MANIFEST)
        .is_file()
}

/// Whether `app_root` is an application root of either payload.
pub fn is_app_root(app_root: &Path) -> bool {
    standalone_server(app_root).is_file() || carries_native_export(app_root)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackendPayload {
    pub app_root: PathBuf,
    /// The Next server, present only when this payload carries the Node backend.
    pub server_path: Option<PathBuf>,
}

impl BackendPayload {
    pub fn from_app_root(app_root: PathBuf) -> Self {
        let server = standalone_server(&app_root);
        Self {
            server_path: server.is_file().then_some(server),
            app_root,
        }
    }

    pub fn carries_node_backend(&self) -> bool {
        self.server_path.is_some()
    }

    /// The directory relative settings resolve against: Next's working
    /// directory (`.next/standalone`) when a Next server ships, else the app
    /// root, which holds the same `lib/desktop` data files in a native payload.
    pub fn working_directory(&self) -> PathBuf {
        self.server_path
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.app_root.clone())
    }

    /// The static export: the explicit seam, else the native payload's own
    /// copy, else the copy the full payload stages inside the standalone tree.
    pub fn static_studio_dir(&self, explicit: Option<PathBuf>) -> PathBuf {
        if let Some(explicit) = explicit {
            return explicit;
        }
        if carries_native_export(&self.app_root) {
            return self.app_root.join(NATIVE_STATIC_STUDIO_DIR);
        }
        standalone_server(&self.app_root)
            .parent()
            .expect("standalone server directory")
            .join("desktop")
            .join("studio-static")
    }
}

/// The packaged application root under `<resources>`: a full payload's Next
/// server or a native payload's static export.
pub fn packaged_app_root_in(payload_root: &Path) -> Option<PathBuf> {
    let candidate = payload_root.join("app");
    is_app_root(&candidate).then_some(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn native_payload() -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        let export = root.path().join("app").join(NATIVE_STATIC_STUDIO_DIR);
        fs::create_dir_all(&export).unwrap();
        fs::write(export.join(STATIC_STUDIO_MANIFEST), "{}").unwrap();
        root
    }

    #[test]
    fn a_native_payload_is_an_app_root_without_a_node_backend() {
        let root = native_payload();
        let app = packaged_app_root_in(root.path()).expect("native app root");
        let payload = BackendPayload::from_app_root(app.clone());
        assert!(!payload.carries_node_backend());
        assert_eq!(payload.working_directory(), app);
        assert_eq!(payload.static_studio_dir(None), app.join("studio-static"));
    }

    #[test]
    fn a_full_payload_keeps_next_working_directory_and_staged_export() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("app");
        let server = standalone_server(&app);
        fs::create_dir_all(server.parent().unwrap()).unwrap();
        fs::write(&server, "").unwrap();
        let payload = BackendPayload::from_app_root(packaged_app_root_in(root.path()).unwrap());
        assert!(payload.carries_node_backend());
        assert_eq!(payload.working_directory(), server.parent().unwrap());
        assert_eq!(
            payload.static_studio_dir(None),
            server.parent().unwrap().join("desktop").join("studio-static")
        );
        let explicit = root.path().join("explicit");
        assert_eq!(payload.static_studio_dir(Some(explicit.clone())), explicit);
    }

    #[test]
    fn neither_payload_is_not_an_app_root() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("app")).unwrap();
        assert_eq!(packaged_app_root_in(root.path()), None);
    }
}
