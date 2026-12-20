
    //! Hand-declared FFI, deliberately.
    //!
    //! These four entry points are stable, documented Win32 ABI, and declaring
    //! them here keeps this crate's dependency surface at serde alone — no
    //! generated-binding crate version to drift against a feature list. Every
    //! call is bounded, takes no user-controlled string except the reason text,
    //! and frees what it allocates.

    use super::{HostCapabilities, LidCloseAction, PowerHold, PowerSource};
    use std::ffi::c_void;
    use std::ptr;

    pub const NAME: &str = "windows";

    pub type RequestHandle = *mut c_void;

    const POWER_REQUEST_CONTEXT_VERSION: u32 = 0;
    const POWER_REQUEST_CONTEXT_SIMPLE_STRING: u32 = 0x0000_0001;
    /// POWER_REQUEST_TYPE::PowerRequestSystemRequired. Display (0), away mode (2)
    /// and execution (3) are never issued by this authority.
    const POWER_REQUEST_SYSTEM_REQUIRED: i32 = 1;

    const AC_LINE_OFFLINE: u8 = 0;
    const AC_LINE_ONLINE: u8 = 1;

    #[repr(C)]
    #[derive(Clone, Copy)]
    #[allow(dead_code)]
    pub struct Guid {
        pub data1: u32,
        pub data2: u16,
        pub data3: u16,
        pub data4: [u8; 8],
    }

    /// {4F971E89-EEBD-4455-A8DE-9E59040E7347}
    const GUID_SYSTEM_BUTTON_SUBGROUP: Guid = Guid {
        data1: 0x4F97_1E89,
        data2: 0xEEBD,
        data3: 0x4455,
        data4: [0xA8, 0xDE, 0x9E, 0x59, 0x04, 0x0E, 0x73, 0x47],
    };

    /// {5CA83367-6E45-459F-A27B-476B1D01C936}
    const GUID_LIDCLOSE_ACTION: Guid = Guid {
        data1: 0x5CA8_3367,
        data2: 0x6E45,
        data3: 0x459F,
        data4: [0xA2, 0x7B, 0x47, 0x6B, 0x1D, 0x01, 0xC9, 0x36],
    };

    /// REASON_CONTEXT with the simple-string arm selected. The trailing reserve
    /// covers the larger `Detailed` union arm on the shipped 64-bit Windows ABI;
    /// the SIMPLE_STRING flag selects only the initialized simple-string arm.
    #[repr(C)]
    struct ReasonContext {
        version: u32,
        flags: u32,
        simple_reason_string: *const u16,
        _reserved: [usize; 2],
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct SystemPowerStatus {
        ac_line_status: u8,
        battery_flag: u8,
        battery_life_percent: u8,
        system_status_flag: u8,
        battery_life_time: u32,
        battery_full_life_time: u32,
    }

    extern "system" {
        fn PowerCreateRequest(context: *const ReasonContext) -> RequestHandle;
        fn PowerSetRequest(request: RequestHandle, request_type: i32) -> i32;
        fn PowerClearRequest(request: RequestHandle, request_type: i32) -> i32;
        fn CloseHandle(handle: RequestHandle) -> i32;
        fn GetSystemPowerStatus(status: *mut SystemPowerStatus) -> i32;
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }

    #[link(name = "powrprof")]
    extern "system" {
        fn PowerGetActiveScheme(
            user_root_power_key: *mut c_void,
            active_policy_guid: *mut *mut Guid,
        ) -> u32;
        fn PowerReadACValueIndex(
            root_power_key: *mut c_void,
            scheme_guid: *const Guid,
            sub_group_guid: *const Guid,
            power_setting_guid: *const Guid,
            value_index: *mut u32,
        ) -> u32;
        fn PowerReadDCValueIndex(
            root_power_key: *mut c_void,
            scheme_guid: *const Guid,
            sub_group_guid: *const Guid,
            power_setting_guid: *const Guid,
            value_index: *mut u32,
        ) -> u32;
    }

    fn invalid_handle(handle: RequestHandle) -> bool {
        handle.is_null() || handle as isize == -1
    }

    pub fn capabilities() -> HostCapabilities {
        HostCapabilities {
            system_required_request: true,
            lid_policy_read: true,
        }
    }

    pub fn acquire(reason: &str) -> Result<PowerHold, String> {
        let mut wide: Vec<u16> = reason.encode_utf16().take(512).collect();
        wide.push(0);
        let context = ReasonContext {
            version: POWER_REQUEST_CONTEXT_VERSION,
            flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            simple_reason_string: wide.as_ptr(),
            _reserved: [0; 2],
        };
        // SAFETY: On the shipped 64-bit Windows ABI, context matches REASON_CONTEXT with SIMPLE_STRING selected; its NUL-terminated UTF-16 reason stays live through this call.
        let handle = unsafe { PowerCreateRequest(&context) };
        if invalid_handle(handle) {
            return Err("power_request_create_failed".to_string());
        }
        // SAFETY: handle is a valid owned PowerCreateRequest result and the scalar request type is PowerRequestSystemRequired.
        if unsafe { PowerSetRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED) } == 0 {
            // SAFETY: PowerSetRequest failed; this uniquely owned request handle has not been closed and is relinquished exactly once.
            unsafe { CloseHandle(handle) };
            return Err("power_request_set_failed".to_string());
        }
        Ok(PowerHold { handle })
    }

    pub fn release(hold: &mut PowerHold) {
        if invalid_handle(hold.handle) {
            return;
        }
        // SAFETY: The valid request handle is exclusively borrowed from PowerHold; clear and close occur once before it is replaced by null.
        unsafe {
            PowerClearRequest(hold.handle, POWER_REQUEST_SYSTEM_REQUIRED);
            CloseHandle(hold.handle);
        }
        hold.handle = ptr::null_mut();
    }

    pub fn read_power_source() -> PowerSource {
        let mut status = SystemPowerStatus {
            ac_line_status: 255,
            battery_flag: 0,
            battery_life_percent: 0,
            system_status_flag: 0,
            battery_life_time: 0,
            battery_full_life_time: 0,
        };
        // SAFETY: status has the documented C layout and is a fully sized, initialized writable output record.
        if unsafe { GetSystemPowerStatus(&mut status) } == 0 {
            return PowerSource::Unknown;
        }
        match status.ac_line_status {
            AC_LINE_ONLINE => PowerSource::Ac,
            AC_LINE_OFFLINE => PowerSource::Dc,
            _ => PowerSource::Unknown,
        }
    }

    pub fn read_lid_close_action() -> LidCloseAction {
        let source = read_power_source();
        if source == PowerSource::Unknown {
            // Reading the AC row while running on battery would report a policy
            // that is not in force. Unknown source means unreadable answer.
            return LidCloseAction::Unreadable;
        }
        let mut scheme: *mut Guid = ptr::null_mut();
        // SAFETY: A null root selects the current user; scheme is a writable output slot for the LocalAlloc GUID returned on success.
        if unsafe { PowerGetActiveScheme(ptr::null_mut(), &mut scheme) } != 0 || scheme.is_null() {
            return LidCloseAction::Unreadable;
        }
        let mut index: u32 = u32::MAX;
        // SAFETY: scheme is the live GUID from successful PowerGetActiveScheme, both constant GUIDs have C layout, and index is a writable DWORD for either power-source query.
        let status = unsafe {
            if source == PowerSource::Ac {
                PowerReadACValueIndex(
                    ptr::null_mut(),
                    scheme,
                    &GUID_SYSTEM_BUTTON_SUBGROUP,
                    &GUID_LIDCLOSE_ACTION,
                    &mut index,
                )
            } else {
                PowerReadDCValueIndex(
                    ptr::null_mut(),
                    scheme,
                    &GUID_SYSTEM_BUTTON_SUBGROUP,
                    &GUID_LIDCLOSE_ACTION,
                    &mut index,
                )
            }
        };
        // SAFETY: scheme is the uniquely owned LocalAlloc GUID returned by PowerGetActiveScheme; both synchronous value reads have finished.
        unsafe { LocalFree(scheme as *mut c_void) };
        if status != 0 {
            return LidCloseAction::Unreadable;
        }
        LidCloseAction::from_windows_index(index)
    }
