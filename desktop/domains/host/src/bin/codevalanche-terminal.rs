use codevalanche_desktop_host_domain::terminal;
use std::path::PathBuf;

fn main() {
    let mut args: Vec<_> = std::env::args().skip(1).collect();
    let profile = if args.first().map(String::as_str) == Some("--profile") && args.len() >= 2 {
        PathBuf::from(args.drain(..2).nth(1).unwrap())
    } else if let Some(profile) = std::env::var_os("CODEVALANCHE_DESKTOP_USER_DATA_DIR") {
        PathBuf::from(profile)
    } else if cfg!(windows) {
        PathBuf::from(
            std::env::var_os("APPDATA")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .unwrap_or_default(),
        )
        .join("creator-desktop")
    } else if cfg!(target_os = "macos") {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
            .join("Library/Application Support/creator-desktop")
    } else {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".creator-desktop")
    };
    let system = system_locale();
    let language = terminal::locale(&profile, &system);
    let result = std::env::current_dir()
        .map_err(|_| terminal::Failure::Failed)
        .and_then(|cwd| terminal::run(&profile, &args, &cwd, &language));
    match result {
        Ok(output) => print!("{output}"),
        Err(error) => {
            eprintln!("{}", terminal::error_message(&language, error));
            std::process::exit(1);
        }
    }
}
fn system_locale() -> String {
    #[cfg(windows)]
    {
        let mut locale = [0u16; 85];
        let length = unsafe {
            windows_sys::Win32::Globalization::GetUserDefaultLocaleName(
                locale.as_mut_ptr(),
                locale.len() as i32,
            )
        };
        if length > 1 {
            return String::from_utf16_lossy(&locale[..length as usize - 1]);
        }
    }
    std::env::var("LANG")
        .unwrap_or_else(|_| "en".into())
        .split('.')
        .next()
        .unwrap_or("en")
        .replace('_', "-")
}
