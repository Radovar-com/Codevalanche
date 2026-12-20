//! The documented IOKit idle-system-sleep assertion. This does not prevent
//! display sleep, lid-close sleep, manual sleep, or low-battery sleep.
//!
//! ABI and assertion scope: Apple's public IOPMLib.h,
//! https://github.com/apple-oss-distributions/IOKitUser/blob/main/pwr_mgt.subproj/IOPMLib.h

use super::assertion::{Assertion, AssertionApi};
use super::{HostCapabilities, LidCloseAction, PowerHold, PowerSource};
use std::ffi::c_void;
use std::ptr;

pub const NAME: &str = "macos";
pub(super) type MacAssertion = Assertion<NativeApi>;
pub(super) struct NativeApi;

type CFStringRef = *const c_void;
const UTF8_ENCODING: u32 = 0x0800_0100;
const ASSERTION_LEVEL_ON: u32 = 255;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithBytes(
        allocator: *const c_void,
        bytes: *const u8,
        count: isize,
        encoding: u32,
        external_representation: u8,
    ) -> CFStringRef;
    fn CFRelease(value: *const c_void);
    fn CFEqual(first: *const c_void, second: *const c_void) -> u8;
}

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPMAssertionCreateWithName(
        assertion_type: CFStringRef,
        level: u32,
        name: CFStringRef,
        assertion_id: *mut u32,
    ) -> i32;
    fn IOPMAssertionRelease(assertion_id: u32) -> i32;
    fn IOPSCopyPowerSourcesInfo() -> *const c_void;
    fn IOPSGetProvidingPowerSourceType(snapshot: *const c_void) -> CFStringRef;
}

struct OwnedString(CFStringRef);

impl OwnedString {
    fn new(value: &str) -> Result<Self, String> {
        // SAFETY: value is valid UTF-8 and its bytes stay live through this
        // copying CoreFoundation create call. The null allocator means default.
        let string = unsafe {
            CFStringCreateWithBytes(
                ptr::null(),
                value.as_ptr(),
                value.len() as isize,
                UTF8_ENCODING,
                0,
            )
        };
        if string.is_null() {
            Err("power_request_create_failed".to_string())
        } else {
            Ok(Self(string))
        }
    }
}

impl Drop for OwnedString {
    fn drop(&mut self) {
        // SAFETY: this is the non-null, uniquely owned create-rule reference.
        unsafe { CFRelease(self.0) };
    }
}

impl AssertionApi for NativeApi {
    fn create(&self, reason: &str) -> Result<u32, String> {
        // The public API limits the name to 128 characters. Count UTF-16 code
        // units, preserving complete Unicode scalars at the boundary.
        let mut remaining = 128;
        let reason: String = reason
            .chars()
            .take_while(|character| {
                let count = character.len_utf16();
                if count > remaining {
                    return false;
                }
                remaining -= count;
                true
            })
            .collect();
        let name = OwnedString::new(&reason)?;
        let kind = OwnedString::new("PreventUserIdleSystemSleep")?;
        let mut id = 0;
        // SAFETY: both immutable CFStrings are live, level is the public
        // kIOPMAssertionLevelOn value, and id is a writable IOPMAssertionID.
        let status =
            unsafe { IOPMAssertionCreateWithName(kind.0, ASSERTION_LEVEL_ON, name.0, &mut id) };
        if status != 0 {
            Err("power_request_create_failed".to_string())
        } else {
            Ok(id)
        }
    }

    fn release(&self, id: u32) {
        // SAFETY: Assertion owns this successfully created ID and takes it out
        // of its Option before release, so each ID is released at most once.
        unsafe { IOPMAssertionRelease(id) };
    }
}

pub fn capabilities() -> HostCapabilities {
    HostCapabilities {
        system_required_request: true,
        lid_policy_read: false,
    }
}

pub fn acquire(reason: &str) -> Result<PowerHold, String> {
    Assertion::acquire(NativeApi, reason).map(|assertion| PowerHold { assertion })
}

pub fn release(hold: &mut PowerHold) {
    hold.assertion.release();
}

pub fn read_power_source() -> PowerSource {
    // Copy-rule ownership is independent of the borrowed source string.
    let snapshot = unsafe { IOPSCopyPowerSourcesInfo() };
    if snapshot.is_null() { return PowerSource::Unknown; }
    let source = unsafe { IOPSGetProvidingPowerSourceType(snapshot) };
    let observed = (|| {
        if source.is_null() { return Ok::<_, String>(PowerSource::Unknown); }
        let ac = OwnedString::new("AC Power")?;
        let battery = OwnedString::new("Battery Power")?;
        Ok(if unsafe { CFEqual(source, ac.0) } != 0 { PowerSource::Ac }
            else if unsafe { CFEqual(source, battery.0) } != 0 { PowerSource::Dc }
            else { PowerSource::Unknown })
    })();
    unsafe { CFRelease(snapshot) };
    observed.unwrap_or(PowerSource::Unknown)
}

pub fn read_lid_close_action() -> LidCloseAction {
    // macOS has no equivalent of the Windows per-scheme lid action queried by
    // this wire contract. Never claim that a closed lid permits continued work.
    LidCloseAction::Unreadable
}
