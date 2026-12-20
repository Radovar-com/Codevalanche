//! This PC's name for `HostLoadSnapshot.hostName`: the same rule as the
//! `hostName` the pairing QR carries (Node's `os.hostname()`; on Windows the
//! DNS host name), and "localhost" when the system gives none. Kept here so
//! the shell does not need the phone bridge to name the computer.

/// This PC's name, never empty.
pub fn system_host_name() -> String {
    computer_host_name().filter(|name| !name.trim().is_empty()).unwrap_or_else(|| "localhost".to_owned())
}

fn computer_host_name() -> Option<String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW};
        let mut buffer = [0u16; 256];
        let mut size = buffer.len() as u32;
        // SAFETY: the buffer and its length in UTF-16 units are valid for the call.
        if unsafe { GetComputerNameExW(ComputerNameDnsHostname, buffer.as_mut_ptr(), &mut size) } != 0 {
            let name = String::from_utf16_lossy(&buffer[..size as usize]);
            if !name.is_empty() {
                return Some(name);
            }
        }
        std::env::var("COMPUTERNAME").ok().filter(|name| !name.is_empty())
    }
    #[cfg(not(windows))]
    {
        ["/proc/sys/kernel/hostname", "/etc/hostname"]
            .iter()
            .find_map(|path| std::fs::read_to_string(path).ok().map(|text| text.trim().to_owned()).filter(|name| !name.is_empty()))
            .or_else(|| std::env::var("HOSTNAME").ok().filter(|name| !name.is_empty()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
