#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // The complete platform grammar is tested on each host.
pub(super) enum Platform {
    Windows,
    Linux,
    Macos,
}

impl Platform {
    pub(super) fn host() -> Self {
        #[cfg(windows)]
        {
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::Macos
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            Self::Linux
        }
    }
    pub(super) fn separator(self) -> char {
        if self == Self::Windows {
            ';'
        } else {
            ':'
        }
    }
    pub(super) fn identity(self, path: &str) -> String {
        if self == Self::Windows {
            path.replace('/', "\\").to_lowercase()
        } else {
            path.into()
        }
    }
    fn absolute(self, path: &str) -> bool {
        if path.len() > 32_768 || path.chars().any(char::is_control) {
            return false;
        }
        if self != Self::Windows {
            return path.starts_with('/');
        }
        let normal = path.replace('/', "\\");
        let normal = normal.strip_prefix(r"\\?\").unwrap_or(&normal);
        let normal = normal
            .strip_prefix("UNC\\")
            .map(|unc| format!(r"\\{unc}"))
            .unwrap_or_else(|| normal.into());
        let bytes = normal.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            return true;
        }
        normal.strip_prefix(r"\\").is_some_and(|unc| {
            let mut parts = unc.split('\\');
            [parts.next(), parts.next()].iter().all(|part| {
                part.is_some_and(|part| {
                    !part.is_empty() && part != "." && part != ".." && part != "?"
                })
            })
        })
    }
    pub(super) fn node_path(self, path: &str) -> bool {
        if !self.absolute(path) {
            return false;
        }
        if self == Self::Windows {
            path.rsplit(['/', '\\'])
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("node.exe"))
        } else {
            path.rsplit('/').next() == Some("node")
        }
    }
    pub(super) fn from_directory(self, directory: &str) -> Option<String> {
        let directory = if self == Self::Windows {
            // Quoted Windows PATH entries are conventional; no shell parses them.
            if directory.starts_with('"') && directory.ends_with('"') && directory.len() >= 2 {
                directory.get(1..directory.len() - 1)?
            } else {
                directory
            }
        } else {
            directory
        };
        if !self.absolute(directory) || directory.contains('"') {
            return None;
        }
        Some(if self == Self::Windows {
            format!("{}\\node.exe", directory.trim_end_matches(['/', '\\']))
        } else {
            format!("{}/node", directory.trim_end_matches('/'))
        })
    }
}

pub(super) fn executable(path: &str) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}
