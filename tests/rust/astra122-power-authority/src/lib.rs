//! Compiles and executes the real power authority, detector and host transport
//! without a webview. Only unrelated backend snapshot data and UI/log sinks
//! are supplied by this harness; the power logic itself is production source.
#![allow(dead_code)]
pub extern crate platform;
pub mod commands {
    #[cfg(not(windows))]
    pub use codevalanche_platform::external::open_uri;

    #[cfg(windows)]
    pub fn open_uri(uri: &str) -> Result<(), ()> {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        codevalanche_platform::external::open_uri_with(uri, |verb, target| {
            // SAFETY: open_uri_with keeps both NUL-terminated UTF-16 buffers alive
            // through this call. Owner, parameters and directory are optional.
            unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    verb.as_ptr(),
                    target.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                ) as isize
            }
        })
    }
}

pub mod logging {
    pub fn info(_message: &str, _detail: Option<serde_json::Value>) {}
}
/// The shell's install identity (483d889f1): this harness is a product build,
/// never the rehearsal one, so the legacy settings fallback stays reachable.
pub mod install_identity {
    pub const REHEARSAL: bool = false;
}
pub mod desktop_integration {
    pub mod tray {
        pub fn notify_agent_activity(_active: usize) {}
    }
}
pub mod update_backend_operations {
    #[derive(Clone, Debug, Default)]
    pub struct BackendPowerActivity {
        pub active_task_count: usize,
        pub owned_run_ids: std::collections::BTreeSet<String>,
    }
}
#[path = "../../../../desktop/src-tauri/src/commands/authorities/host_process.rs"]
pub mod host_process;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/power.rs"]
pub mod power;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/power_events.rs"]
pub mod power_events;

#[cfg(test)]
mod native_host_tests {
    #[test]
    #[ignore = "requires a freshly built power host in ASTRA122_POWER_HOST_EXE"]
    fn native_sleep_records_real_work_without_enabling_keep_awake() {
        let root = tempfile::tempdir().unwrap();
        let settings = root.path().join("settings.json");
        std::fs::write(&settings, r#"{"keepAwake":false}"#).unwrap();
        let state = root.path().join("power-state.json");
        let mut config = crate::power::PowerConfig::unavailable(settings);
        config.exe_path = Some(
            std::env::var_os("ASTRA122_POWER_HOST_EXE")
                .expect("fresh power host")
                .into(),
        );
        config.state_path = Some(state.clone());
        let authority = crate::power::PowerAuthorityImpl::new(config);
        assert!(
            authority.note_native_power_event(platform::power::JournalAction::Suspend {
                at_ms: 1_000,
                active_tasks: 4
            })
        );
        let ledger: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
        assert_eq!(ledger["held"], false);
        assert_eq!(ledger["activeTaskCountAtSuspend"], 4);
        assert!(authority
            .note_native_power_event(platform::power::JournalAction::Resume { at_ms: 2_000 }));
        let ledger: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
        assert_eq!(ledger["unreconciledSuspend"], false);
        authority.shutdown();
    }
}
