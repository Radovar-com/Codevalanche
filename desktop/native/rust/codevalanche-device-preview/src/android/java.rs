//! `codevalancheAndroidJava.ts`.
use super::deps::{Cancel, Env};
use crate::js;
use regex::Regex;
use std::path::{Path, PathBuf};

pub const MINIMUM_VERSION: u32 = 17;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Java {
    pub executable: String,
    pub version: u32,
    pub source: &'static str,
}

pub struct Options<'a> {
    pub env: &'a std::collections::HashMap<String, String>,
    pub home: &'a Path,
    pub platform: &'a str,
}

/// The places Node looks, in its order.
pub fn candidates(options: &Options<'_>) -> Vec<(String, &'static str)> {
    let windows = options.platform == "win32";
    let binary = if windows { "java.exe" } else { "java" };
    let mut found: Vec<(String, &'static str)> = Vec::new();
    let mut add_home = |root: Option<PathBuf>, source: &'static str| {
        if let Some(root) = root.filter(|root| root.is_absolute()) {
            found.push((root.join("bin").join(binary).to_string_lossy().into_owned(), source));
        }
    };
    let env = |key: &str| options.env.get(key).filter(|v| !v.is_empty()).cloned();
    add_home(env("JAVA_HOME").map(|v| PathBuf::from(v.trim_start_matches('"').trim_end_matches('"'))), "java_home");
    if windows {
        let program_files = env("ProgramFiles").unwrap_or_else(|| "C:\\Program Files".into());
        let bases = [Some(PathBuf::from(program_files).join("Android")), env("LOCALAPPDATA").map(|v| PathBuf::from(v).join("Programs"))];
        for base in bases.into_iter().flatten() {
            for name in ["Android Studio", "Android Studio Preview"] {
                add_home(Some(base.join(name).join("jbr")), "android_studio");
            }
        }
    } else if options.platform == "darwin" {
        for base in [PathBuf::from("/Applications"), options.home.join("Applications")] {
            for name in ["Android Studio.app", "Android Studio Preview.app"] {
                add_home(Some(base.join(name).join("Contents").join("jbr").join("Contents").join("Home")), "android_studio");
            }
        }
    } else {
        for base in [PathBuf::from("/opt/android-studio"), PathBuf::from("/usr/local/android-studio"), options.home.join("android-studio")] {
            add_home(Some(base.join("jbr")), "android_studio");
        }
    }
    let path = env("PATH").or_else(|| env("Path")).unwrap_or_default();
    for entry in path.split(if windows { ';' } else { ':' }) {
        let directory = entry.trim_start_matches('"').trim_end_matches('"');
        if !directory.is_empty() && Path::new(directory).is_absolute() {
            found.push((Path::new(directory).join(binary).to_string_lossy().into_owned(), "path"));
        }
    }
    found
}

/// The major version in `java -version`'s output.
pub fn version_of(output: &str) -> Option<u32> {
    let pattern = Regex::new(r#"(?i)\b(?:openjdk|java)\s+version\s+"([0-9]+)(?:[.\-"])"#).unwrap();
    pattern.captures(output)?.get(1)?.as_str().parse().ok().filter(|v| *v >= MINIMUM_VERSION)
}

/// `detectAndroidJava`; `run` is `runAndroidCommand`.
pub fn detect(
    options: &Options<'_>,
    cancel: &Cancel,
    child_env: &Env,
    run: &dyn Fn(&str, &[String], &Env, &Cancel, &str, u64) -> Result<String, ()>,
) -> super::contracts::Result<Option<Java>> {
    let mut seen: Vec<String> = Vec::new();
    for (executable, source) in candidates(options) {
        cancel.check()?;
        let key = if options.platform == "win32" { executable.to_lowercase() } else { executable.clone() };
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        if !std::fs::metadata(&executable).is_ok_and(|meta| meta.is_file()) {
            continue;
        }
        match run(&executable, &["-version".to_owned()], child_env, cancel, "", 5000) {
            Ok(output) => {
                if let Some(version) = version_of(&output) {
                    return Ok(Some(Java { executable, version, source }));
                }
            }
            Err(()) => cancel.check()?,
        }
    }
    let _ = js::trim("");
    Ok(None)
}
