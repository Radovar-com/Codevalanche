//! Raw OS host name for the resource monitor and pairing envelope. The callers
//! decide whether to omit, normalize or substitute a missing name.
pub fn computer_host_name() -> Option<String> {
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
