//! The same fixed browser and page mapping for host detection and the platform launcher.
//! Neither a program path nor a URL is supplied by the UI or the agent.
#[cfg(all(unix, not(target_os = "macos")))]
use std::path::Path;
use std::path::PathBuf;

pub fn extension_page(browser: &str) -> Option<&'static str> {
    match browser {
        "chrome" => Some("chrome://extensions/"),
        "brave" => Some("brave://extensions/"),
        "edge" => Some("edge://extensions/"),
        _ => None,
    }
}

pub fn executable(browser: &str, directory: impl Fn(&str) -> Option<PathBuf>) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let suffix = match browser {
            "chrome" => "Google/Chrome/Application/chrome.exe",
            "edge" => "Microsoft/Edge/Application/msedge.exe",
            "brave" => "BraveSoftware/Brave-Browser/Application/brave.exe",
            _ => return None,
        };
        [
            "ProgramW6432",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "LOCALAPPDATA",
        ]
        .into_iter()
        .filter_map(directory)
        .map(|p| p.join(suffix))
        .find(|p| p.is_file())
    }
    #[cfg(target_os = "macos")]
    {
        let app = match browser {
            "chrome" => "Google Chrome",
            "edge" => "Microsoft Edge",
            "brave" => "Brave Browser",
            _ => return None,
        };
        [
            Some(PathBuf::from("/Applications")),
            directory("HOME").map(|p| p.join("Applications")),
        ]
        .into_iter()
        .flatten()
        .map(|p| p.join(format!("{app}.app/Contents/MacOS/{app}")))
        .find(|p| p.is_file())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = directory;
        let names: &[&str] = match browser {
            "chrome" => &["google-chrome", "google-chrome-stable"],
            "edge" => &["microsoft-edge", "microsoft-edge-stable"],
            "brave" => &["brave-browser", "brave-browser-stable"],
            _ => return None,
        };
        names
            .iter()
            .map(|name| Path::new("/usr/bin").join(name))
            .find(|p| p.is_file())
    }
}
