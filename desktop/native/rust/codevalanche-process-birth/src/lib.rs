//! The process birth stamp of the borrowed-handle protocol, in one place.
//!
//! The share-lease offer carries `senderBirth` and `receiverBirth`.
//! `codevalanche-share-lease-addon` (the sender, inside Node) writes both;
//! `codevalanche-native-host` (the receiver) recomputes both and refuses the
//! offer on any difference (`receiver_identity_mismatch`,
//! `sender_identity_mismatch`), and the host's own birth is compared again by
//! the TypeScript pool. Those are byte-for-byte string comparisons ACROSS two
//! crates, so the string must come from one function. With two copies, either
//! side could change the format while its own suite stayed green: each crate's
//! tests only ever compare a stamp with ANOTHER STAMP FROM THE SAME COPY.
//!
//! Birth-stamp scope is deliberately narrow: read the creation time of a process from a
//! handle the caller already holds. The callers still decide how to open the
//! process (which access mask), whether an exited process is acceptable, and
//! what a mismatch means. The sender requires a live receiver, and the receiver
//! needs DUPLICATE_HANDLE on the sender. Other creation-time readers in the
//! fleet are NOT callers here, because their contracts differ:
//! cli-update persists its stamp in a pending-recovery record across upgrades,
//! the process supervisor's `--process-start-ticks` emits .NET ticks for the
//! sidecar's leases, and engine-control checks its own suspended child before
//! resume. Coupling a persisted format to this wire format would widen the
//! blast radius of a change instead of narrowing it.
//!
//! A separate read-only liveness query lets the unsafe-free filesystem journal
//! recognize exited Windows turn owners. It does not alter the birth format.

#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

/// A raw Win32 `HANDLE`: the representation both callers' own FFI (and
/// windows-sys) already use, so a handle passes through without conversion.
pub type Handle = *mut core::ffi::c_void;

/// The refusal both callers already returned for an unreadable birth. It is
/// part of the contract, so callers surface it unchanged.
pub const BIRTH_UNAVAILABLE: &str = "process_birth_unavailable";

/// The wire form of a FILETIME creation stamp: the unsigned 64-bit value
/// `high << 32 | low`, written in decimal with no padding.
#[cfg_attr(not(windows), allow(dead_code))]
fn render(low: u32, high: u32) -> String {
    ((u64::from(high) << 32) | u64::from(low)).to_string()
}

#[cfg(windows)]
mod ffi {
    use super::Handle;

    #[repr(C)]
    #[derive(Default)]
    pub struct FileTime {
        pub low: u32,
        pub high: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn GetCurrentProcess() -> Handle;
        pub fn GetProcessTimes(
            handle: Handle,
            created: *mut FileTime,
            exited: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
    }
}

/// The birth stamp of the process behind `handle`. The handle needs
/// `PROCESS_QUERY_LIMITED_INFORMATION`. A stamp is still readable after the
/// process exits while the handle stays open; refusing an exited process is
/// the caller's rule.
///
/// Safe for any `handle` value: a HANDLE is an index into this process's kernel
/// handle table, which the OS validates; nothing here dereferences it in user mode.
/// An invalid value is the reported refusal, never undefined behaviour.
#[cfg(windows)]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub fn birth_from_handle(handle: Handle) -> Result<String, String> {
    let (mut created, mut exited, mut kernel, mut user) = (
        ffi::FileTime::default(),
        ffi::FileTime::default(),
        ffi::FileTime::default(),
        ffi::FileTime::default(),
    );
    // SAFETY: four valid out-pointers to FILETIME-shaped storage; an invalid
    // handle makes the call fail, which is reported, never read through.
    if unsafe { ffi::GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) }
        == 0
    {
        return Err(BIRTH_UNAVAILABLE.into());
    }
    Ok(render(created.low, created.high))
}

/// The birth stamp of the calling process.
#[cfg(windows)]
pub fn own_birth() -> Result<String, String> {
    // SAFETY: GetCurrentProcess returns a pseudo-handle that is always valid
    // in the calling process and needs no closing.
    birth_from_handle(unsafe { ffi::GetCurrentProcess() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wire_format_is_the_decimal_u64_of_high_then_low() {
        assert_eq!(render(0x89AB_CDEF, 0x0123_4567), "81985529216486895");
        assert_eq!(render(0, 0), "0");
        assert_eq!(render(u32::MAX, u32::MAX), u64::MAX.to_string());
        assert_eq!(render(1, 0), "1", "low is the low half, never swapped");
        assert_eq!(render(0, 1), "4294967296", "high is shifted by 32");
    }

    #[cfg(windows)]
    #[test]
    fn own_birth_is_stable_nonzero_and_canonical_decimal() {
        let first = own_birth().expect("own birth");
        assert_eq!(own_birth().expect("own birth again"), first);
        let value: u64 = first.parse().expect("decimal u64");
        assert!(value > 0, "a real process has a real creation time");
        assert_eq!(value.to_string(), first, "no padding, sign or whitespace");
    }

    #[cfg(windows)]
    #[test]
    fn a_child_has_its_own_birth_and_keeps_it_after_exit() {
        use std::os::windows::io::AsRawHandle;
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn child");
        let handle = child.as_raw_handle() as Handle;
        let born = birth_from_handle(handle).expect("child birth");
        let born_value: u64 = born.parse().unwrap();
        let own_value: u64 = own_birth().unwrap().parse().unwrap();
        assert!(
            born_value >= own_value,
            "a child cannot be born before its parent"
        );
        child.wait().expect("child exits");
        assert_eq!(
            birth_from_handle(handle).expect("birth of an exited child"),
            born,
            "the stamp is identity, not liveness"
        );
    }

    #[cfg(windows)]
    #[test]
    fn an_unusable_handle_is_the_unchanged_refusal() {
        assert_eq!(
            birth_from_handle(std::ptr::null_mut()),
            Err(BIRTH_UNAVAILABLE.to_string())
        );
        assert_eq!(BIRTH_UNAVAILABLE, "process_birth_unavailable");
    }
}

#[cfg(windows)]
mod liveness;
#[cfg(windows)]
pub use liveness::{birth, process_alive};
mod write_through;
pub use write_through::{move_no_replace_write_through, replace_write_through};
#[cfg(windows)]
pub use write_through::{delete_open_entry, file_change_ms};
