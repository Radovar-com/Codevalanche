//! Public Quartz idle-time and IOKit power-source APIs. Runtime proof requires
//! macOS; a cross-check verifies these signatures and ownership paths only.
//!
//! Keys and ownership: Apple's IOPowerSources.h / IOPSKeys.h,
//! https://github.com/apple-oss-distributions/IOKitUser/tree/main/ps.subproj

use super::policy;
use std::ffi::c_void;
use std::ptr;

type CFRef = *const c_void;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
}

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPSCopyPowerSourcesInfo() -> CFRef;
    fn IOPSCopyPowerSourcesList(snapshot: CFRef) -> CFRef;
    fn IOPSGetProvidingPowerSourceType(snapshot: CFRef) -> CFRef;
    fn IOPSGetPowerSourceDescription(snapshot: CFRef, source: CFRef) -> CFRef;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: CFRef);
    fn CFGetTypeID(value: CFRef) -> usize;
    fn CFEqual(first: CFRef, second: CFRef) -> u8;
    fn CFStringGetTypeID() -> usize;
    fn CFStringCreateWithBytes(
        allocator: CFRef,
        bytes: *const u8,
        count: isize,
        encoding: u32,
        external_representation: u8,
    ) -> CFRef;
    fn CFArrayGetCount(array: CFRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFRef, index: isize) -> CFRef;
    fn CFDictionaryGetValue(dictionary: CFRef, key: CFRef) -> CFRef;
    fn CFNumberGetTypeID() -> usize;
    fn CFNumberGetValue(number: CFRef, number_type: isize, value: *mut c_void) -> u8;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(boolean: CFRef) -> u8;
}

/// Owns one non-null create/copy-rule reference. Accessor (Get) results stay
/// borrowed and are never placed into this owner.
struct Owned(CFRef);

impl Owned {
    fn new(value: CFRef) -> Option<Self> {
        if value.is_null() {
            None
        } else {
            Some(Self(value))
        }
    }

    fn string(value: &str) -> Option<Self> {
        // SAFETY: these valid UTF-8 bytes remain live during the copying call;
        // the null allocator selects the default and 0x08000100 means UTF-8.
        Self::new(unsafe {
            CFStringCreateWithBytes(
                ptr::null(),
                value.as_ptr(),
                value.len() as isize,
                0x0800_0100,
                0,
            )
        })
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: only non-null create/copy references enter Owned; it has no
        // Clone and each value is released exactly once.
        unsafe { CFRelease(self.0) };
    }
}

fn string_equals(value: CFRef, expected: &str) -> bool {
    if value.is_null() {
        return false;
    }
    // SAFETY: value is a live borrowed CoreFoundation object from IOKit.
    if unsafe { CFGetTypeID(value) != CFStringGetTypeID() } {
        return false;
    }
    let Some(expected) = Owned::string(expected) else {
        return false;
    };
    // SAFETY: both references are live CFStrings for this synchronous compare.
    unsafe { CFEqual(value, expected.0) != 0 }
}

fn dictionary_value(dictionary: CFRef, name: &str) -> Option<CFRef> {
    let key = Owned::string(name)?;
    // SAFETY: dictionary is a live IOPSGetPowerSourceDescription result, and
    // the key stays live through this non-owning accessor.
    let value = unsafe { CFDictionaryGetValue(dictionary, key.0) };
    (!value.is_null()).then_some(value)
}

fn number(dictionary: CFRef, name: &str) -> Option<i64> {
    let value = dictionary_value(dictionary, name)?;
    // SAFETY: value belongs to the still-live snapshot's dictionary.
    if unsafe { CFGetTypeID(value) != CFNumberGetTypeID() } {
        return None;
    }
    let mut result = 0_i64;
    // SAFETY: result is a writable i64, matching kCFNumberSInt64Type (4).
    (unsafe { CFNumberGetValue(value, 4, (&mut result as *mut i64).cast()) } != 0).then_some(result)
}

fn is_present(dictionary: CFRef) -> bool {
    let Some(value) = dictionary_value(dictionary, "Is Present") else {
        return false;
    };
    // SAFETY: validate the borrowed value's type before using the boolean API.
    unsafe { CFGetTypeID(value) == CFBooleanGetTypeID() && CFBooleanGetValue(value) != 0 }
}

pub(super) fn system_idle_seconds() -> u64 {
    // SAFETY: both scalars are public constants: combined-session state (0),
    // any input event (u32::MAX). This observes events; it installs no event tap.
    policy::idle_seconds(unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) })
}

pub(super) fn read_power_status() -> Option<(u8, u8)> {
    // SAFETY: no input; the copy-rule snapshot is owned until all Get accessors
    // and the separately owned source list have finished.
    let snapshot = Owned::new(unsafe { IOPSCopyPowerSourcesInfo() })?;
    // SAFETY: snapshot is a live IOPSCopyPowerSourcesInfo result.
    let source_type = unsafe { IOPSGetProvidingPowerSourceType(snapshot.0) };
    let source = if string_equals(source_type, "Battery Power") {
        0
    } else if string_equals(source_type, "AC Power") {
        1
    } else {
        255
    };
    // SAFETY: the copied list is independently owned; its elements remain
    // borrowed while the list and snapshot are live.
    let Some(list) = Owned::new(unsafe { IOPSCopyPowerSourcesList(snapshot.0) }) else {
        return Some((source, 255));
    };
    // SAFETY: IOPSCopyPowerSourcesList returns a CFArray. Only valid indices are
    // read; descriptions are borrowed from the live snapshot, never released.
    let count = unsafe { CFArrayGetCount(list.0) };
    for index in 0..count {
        let source_ref = unsafe { CFArrayGetValueAtIndex(list.0, index) };
        let description = unsafe { IOPSGetPowerSourceDescription(snapshot.0, source_ref) };
        if description.is_null() || !is_present(description) {
            continue;
        }
        let Some(kind) = dictionary_value(description, "Type") else {
            continue;
        };
        // An attached UPS is not the laptop's battery percentage.
        if !string_equals(kind, "InternalBattery") {
            continue;
        }
        let percent = match (
            number(description, "Current Capacity"),
            number(description, "Max Capacity"),
        ) {
            (Some(current), Some(maximum)) => policy::capacity_percent(current, maximum),
            _ => 255,
        };
        return Some((source, percent));
    }
    Some((source, 255))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_copy_result_has_no_owned_reference_to_release() {
        assert!(Owned::new(ptr::null()).is_none());
    }

    #[test]
    fn the_real_mac_apis_return_usable_idle_time_and_bounded_or_unknown_power_status() {
        // This is a hardware test. A Linux cross-check does not execute it.
        let raw_idle = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
        assert!(raw_idle.is_finite() && raw_idle >= 0.0);
        let (source, percent) = read_power_status().expect("IOKit power-source snapshot");
        assert!([0, 1, 255].contains(&source));
        assert!(percent <= 100 || percent == 255);
    }
}
