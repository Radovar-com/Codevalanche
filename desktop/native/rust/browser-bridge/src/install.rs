//! Only fixed browser families and application-controlled executable paths can
//! be registered. No caller-supplied path, shell command, or extension origin.
use super::{HOST, ORIGIN};
use serde_json::{json, Value};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

#[cfg(windows)]
mod registry;
const BROWSERS: [&str; 3] = ["chrome", "edge", "brave"];
const CONFLICT: &str = "browser_host_conflict";
const WRITE: &str = "browser_host_write_failed";
const MISSING: &str = "browser_not_found";
const HOST_MISSING: &str = "browser_host_missing";
const UNSUPPORTED: &str = "unsupported_browser";

struct Registration {
    #[cfg(windows)]
    browser: &'static str,
    name: String,
    host: PathBuf,
    path: PathBuf,
}

fn family(browser: &str) -> Result<&'static str, String> {
    BROWSERS
        .into_iter()
        .find(|&b| b == browser)
        .ok_or_else(|| UNSUPPORTED.into())
}

#[cfg(all(test, windows))]
use registry::probe_tests::directory;

#[cfg(not(all(test, windows)))]
fn directory(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

#[cfg(windows)]
fn base() -> Option<PathBuf> {
    directory("LOCALAPPDATA")
}
#[cfg(target_os = "macos")]
fn base() -> Option<PathBuf> {
    directory("HOME").map(|p| p.join("Library/Application Support"))
}
#[cfg(all(unix, not(target_os = "macos")))]
fn base() -> Option<PathBuf> {
    directory("XDG_CONFIG_HOME").or_else(|| directory("HOME").map(|p| p.join(".config")))
}

fn directories(os: &str, browser: &str) -> Result<&'static str, String> {
    Ok(match (os, browser) {
        ("windows", _) => "Codevalanche",
        ("macos", "chrome") => "Google/Chrome",
        ("macos", "edge") => "Microsoft Edge",
        ("linux", "chrome") => "google-chrome",
        ("linux", "edge") => "microsoft-edge",
        ("macos" | "linux", "brave") => "BraveSoftware/Brave-Browser",
        _ => return Err(UNSUPPORTED.into()),
    })
}

fn executable(browser: &str) -> Option<PathBuf> {
    crate::chromium_settings::executable(browser, directory)
}

impl Registration {
    fn new(browser: &str) -> Result<Self, String> {
        #[cfg(not(all(test, windows)))]
        let host = env::current_exe().map_err(|_| MISSING)?;
        #[cfg(all(test, windows))]
        let host = registry::probe_tests::host();
        Self::at(browser, &base().ok_or(WRITE)?, host)
    }
    fn at(browser: &str, root: &Path, host: PathBuf) -> Result<Self, String> {
        let browser = family(browser)?;
        if !root.is_absolute() || !host.is_absolute() || host.to_str().is_none() {
            return Err(WRITE.into());
        }
        // On Windows Brave uses Chrome's registry location, and Edge falls
        // back to it. Separate host names keep the three choices independent.
        let name = if browser == "chrome" {
            HOST.to_owned()
        } else {
            format!("{HOST}.{browser}")
        };
        let path = root
            .join(directories(env::consts::OS, browser)?)
            .join("NativeMessagingHosts")
            .join(format!("{name}.json"));
        Ok(Self {
            #[cfg(windows)]
            browser,
            name,
            host,
            path,
        })
    }
    fn manifest(&self) -> Value {
        json!({"name":self.name,"description":"Codevalanche browser connection",
            "path":self.host,"type":"stdio","allowed_origins":[ORIGIN]})
    }
    fn owns_file(&self) -> Result<bool, String> {
        match fs::symlink_metadata(&self.path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Ok(m) if m.is_file() && m.len() < 65536 => {
                let bytes = fs::read(&self.path).map_err(|_| CONFLICT)?;
                let saved: Value = serde_json::from_slice(&bytes).map_err(|_| CONFLICT)?;
                if saved == self.manifest() {
                    Ok(true)
                } else {
                    Err(CONFLICT.into())
                }
            }
            _ => Err(CONFLICT.into()),
        }
    }
    fn ensure_file(&self) -> Result<bool, String> {
        use std::io::Write;
        if self.owns_file()? {
            return Ok(false);
        }
        let directory = self.path.parent().ok_or(WRITE)?;
        fs::create_dir_all(directory).map_err(|_| WRITE)?;
        if !fs::symlink_metadata(directory).map_err(|_| WRITE)?.is_dir() {
            return Err(CONFLICT.into());
        }
        // Write and flush a private same-directory file before exposing the
        // manifest. A concurrent installation must never be overwritten.
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| WRITE)?;
        let bytes = serde_json::to_vec_pretty(&self.manifest()).map_err(|_| WRITE)?;
        file.write_all(&bytes)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| WRITE)?;
        file.persist_noclobber(&self.path).map_err(|error| {
            if error.error.kind() == io::ErrorKind::AlreadyExists {
                CONFLICT
            } else {
                WRITE
            }
        })?;
        Ok(true)
    }
    fn remove_file(&self) -> Result<(), String> {
        if self.owns_file()? {
            fs::remove_file(&self.path).map_err(|_| WRITE)?;
        }
        Ok(())
    }
    fn verify(&self) -> Result<(), String> {
        let manifest = self.owns_file()?;
        #[cfg(windows)]
        if !registry::registered(self)? {
            return Err(HOST_MISSING.into());
        }
        if !manifest || !self.host.is_file() {
            return Err(HOST_MISSING.into());
        }
        Ok(())
    }
}

pub fn detect() -> Vec<Value> {
    BROWSERS
        .into_iter()
        .map(|browser| {
            let detected = executable(browser).is_some();
            let status = Registration::new(browser).and_then(|r| r.verify());
            let installed = status.is_ok();
            let diagnostic = if detected {
                status.err()
            } else {
                Some(MISSING.to_owned())
            };
            json!({
                "browser":browser,"detected":detected,
                "installed":installed,"diagnostic":diagnostic
            })
        })
        .collect()
}

pub fn install(browser: &str) -> Result<(), String> {
    let registration = Registration::new(browser)?;
    executable(browser).ok_or(MISSING)?;
    if !registration.host.is_file() {
        return Err(HOST_MISSING.into());
    }
    #[cfg(windows)]
    registry::registered(&registration)?;
    let created = registration.ensure_file()?;
    #[cfg(windows)]
    if let Err(error) = registry::write(&registration) {
        if created {
            let _ = registration.remove_file();
        }
        return Err(error);
    }
    #[cfg(unix)]
    let _ = created;
    registration.verify()
}

pub fn uninstall(browser: &str) -> Result<(), String> {
    let registration = Registration::new(browser)?;
    registration.owns_file()?;
    #[cfg(windows)]
    if registry::registered(&registration)? {
        registry::remove(&registration)?;
    }
    registration.remove_file()
}

pub fn open_extensions(
    browser: &str,
    open: impl FnOnce(&'static str) -> Result<(), ()>,
) -> Result<(), String> {
    let browser = family(browser)?;
    crate::chromium_settings::extension_page(browser).ok_or(UNSUPPORTED)?;
    executable(browser).ok_or(MISSING)?;
    open(browser).map_err(|_| "browser_launch_failed".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_origin_and_independent_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let host = env::current_exe().unwrap();
        for browser in BROWSERS {
            let item = Registration::at(browser, dir.path(), host.clone()).unwrap();
            assert!(item.ensure_file().unwrap());
            assert!(!item.ensure_file().unwrap());
            assert!(item.owns_file().unwrap());
            assert_eq!(item.manifest()["allowed_origins"], json!([ORIGIN]));
            assert!(item.path.is_absolute());
            assert!(!item.name.contains('*'));
        }
        for browser in BROWSERS {
            let item = Registration::at(browser, dir.path(), host.clone()).unwrap();
            assert!(item.owns_file().unwrap());
            item.remove_file().unwrap();
            item.remove_file().unwrap();
            assert!(!item.path.exists());
        }
    }
    #[test]
    fn neither_overwrites_nor_removes_foreign_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let item = Registration::at("chrome", dir.path(), env::current_exe().unwrap()).unwrap();
        item.ensure_file().unwrap();
        fs::write(&item.path, b"other").unwrap();
        assert_eq!(item.ensure_file().unwrap_err(), CONFLICT);
        assert_eq!(item.remove_file().unwrap_err(), CONFLICT);
        assert_eq!(fs::read(&item.path).unwrap(), b"other");
        assert!(family("../chrome").is_err());
    }
    #[test]
    fn platform_directories_are_explicit() {
        assert_eq!(directories("macos", "chrome").unwrap(), "Google/Chrome");
        assert_eq!(directories("macos", "edge").unwrap(), "Microsoft Edge");
        assert_eq!(
            directories("linux", "brave").unwrap(),
            "BraveSoftware/Brave-Browser"
        );
    }
}
