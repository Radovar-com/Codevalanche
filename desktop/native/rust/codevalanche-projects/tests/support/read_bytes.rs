#[cfg(windows)]
pub fn read_bytes() -> u64 {
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetProcessIoCounters, IO_COUNTERS,
    };
    let mut io = IO_COUNTERS::default();
    // SAFETY: the pseudo-handle is valid for this process and io is writable.
    assert_ne!(
        unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut io) },
        0
    );
    io.ReadTransferCount
}
