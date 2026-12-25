//! This PC's name for `HostLoadSnapshot.hostName`: the same rule as the
//! `hostName` the pairing QR carries (Node's `os.hostname()`; on Windows the
//! DNS host name), and "localhost" when the system gives none. Kept here so
//! the shell does not need the phone bridge to name the computer.

#[path = "../../shared/computer_host_name.rs"]
mod system;

/// This PC's name, never empty.
pub fn system_host_name() -> String {
    display_name(system::computer_host_name())
}

fn display_name(name: Option<String>) -> String {
    name.filter(|name| !name.trim().is_empty()).unwrap_or_else(|| "localhost".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_resource_monitor_substitutes_an_empty_name() {
        assert_eq!(display_name(None), "localhost");
        assert_eq!(display_name(Some("  ".into())), "localhost");
        assert_eq!(display_name(Some(" Demo ".into())), " Demo ");
    }

    #[test]
    fn the_computer_has_a_name_that_is_never_empty() {
        let name = system_host_name();
        assert!(!name.trim().is_empty());
        #[cfg(windows)]
        if let Ok(expected) = std::env::var("COMPUTERNAME") {
            assert!(name.eq_ignore_ascii_case(&expected) || name.to_ascii_lowercase().starts_with(&expected.to_ascii_lowercase()));
        }
    }
}
