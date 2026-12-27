//! Desktop OS boundary. Reuse the shipped Job Object/process group and profile
//! custody implementations; neither a second supervisor nor a new store.
pub use codevalanche_platform_core as core_os;
#[cfg(windows)]
#[path = "cache_file_windows.rs"]
pub mod cache_file;
#[cfg(not(windows))]
#[path = "cache_file_unavailable.rs"]
pub mod cache_file;
#[cfg(windows)]
#[path = "file_revision_windows.rs"]
pub mod file_revision;
#[cfg(not(windows))]
pub mod file_revision {
    use std::{fs::File, path::Path};
    pub type Revision = ();
    pub fn inspect(_: &Path) -> Option<(File, Revision)> { None }
    // A name-based unlink could remove a replacement.
    pub fn remove_exact(_: &Path, _: impl FnOnce(Revision) -> bool) -> bool { false }
}
pub mod child_exit;
pub mod editor;
pub mod external;
pub mod launch;
pub use codevalanche_process_supervisor::bounded_exchange::OwnedProcess as ProcessTree;
pub mod paths;
pub mod pty;
#[cfg(feature = "secrets")]
pub use codevalanche_native_secret_store::{
    connections_store, platform::secrets, private_acl, secrets_custody, secrets_store,
};
pub use codevalanche_process_supervisor::{bounded_exchange, bounded_probe, spawn_background};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DesktopPlatform {
    Windows,
    MacOs,
    Linux,
    Other,
}

pub trait PlatformAdapter {
    fn executable_name(self, stem: &str) -> String;
    fn require_secret_custody(self) -> Result<(), &'static str>;
}

impl DesktopPlatform {
    pub const fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else {
            Self::Other
        }
    }
}

impl PlatformAdapter for DesktopPlatform {
    fn executable_name(self, stem: &str) -> String {
        match self {
            Self::Windows => format!("{stem}.exe"),
            Self::MacOs | Self::Linux | Self::Other => stem.to_owned(),
        }
    }

    fn require_secret_custody(self) -> Result<(), &'static str> {
        match self {
            Self::Windows | Self::MacOs | Self::Linux => Ok(()),
            Self::Other => Err("encryption_unavailable"),
        }
    }
}

pub const CURRENT: DesktopPlatform = DesktopPlatform::current();
pub use core_os::{WINDOWS, WINDOWS_ARM64, WINDOWS_PACKS_SUPPORTED, WINDOWS_PACKAGE_ARCH};
pub const HOME_KEY: &str = if WINDOWS { "USERPROFILE" } else { "HOME" };
pub const NULL_DEVICE: &str = if WINDOWS { "NUL" } else { "/dev/null" };
pub const PATH_SEPARATOR: char = if WINDOWS { ';' } else { ':' };

/// Node conventions used by package manifests and the renderer bridge.
pub fn node_platform() -> &'static str {
    match CURRENT {
        DesktopPlatform::Windows => "win32",
        DesktopPlatform::MacOs => "darwin",
        _ => std::env::consts::OS,
    }
}

pub fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

pub fn platform_triple() -> String {
    format!("{}-{}", node_platform(), node_arch())
}

/// For packaged names in constants and APIs returning static strings.
#[macro_export]
macro_rules! executable {
    ($stem:literal) => {
        if $crate::WINDOWS {
            concat!($stem, ".exe")
        } else {
            $stem
        }
    };
}

#[cfg(test)]
mod tests;

/// Only the system Git for Windows distribution. Never resolve a credential
/// manager relative to a checkout, the incoming request or the shell PATH.
pub fn git_for_windows_manager() -> Option<&'static str> {
    if !cfg!(windows) { return None; }
    [
        "C:/Program Files/Git/ucrt64/bin/git-credential-manager.exe",
        "C:/Program Files/Git/mingw64/bin/git-credential-manager.exe",
    ].into_iter().find(|path| std::path::Path::new(path).is_file())
}
