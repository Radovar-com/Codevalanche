use super::*;

#[cfg(test)]
mod local_facade_repair_guards {
    use super::*;
    #[test]
    fn host_whitelist_keeps_stop_and_format_and_refuses_malformed_values() {
        for stop in [json!("END"), json!(["END", "STOP"])] {
            let body = json!({"model":"m","stream":false,"messages":[{"role":"user","content":"hello"}],"stop":stop,
                "response_format":{"type":"json_object"}});
            let translated = validate_chat_request(&body).unwrap();
            assert_eq!(translated["stop"], stop);
            assert_eq!(translated["response_format"], body["response_format"]);
        }
        for stop in [json!(3), json!(["END", 3])] {
            assert_eq!(validate_chat_request(&json!({"model":"m","stream":false,"messages":[{"role":"user","content":"hello"}],"stop":stop})).unwrap_err(), "chat_stop_not_string_or_string_array");
        }
        assert_eq!(validate_chat_request(&json!({"model":"m","stream":false,"messages":[{"role":"user","content":"hello"}],"response_format":3})).unwrap_err(), "chat_response_format_not_object");
    }
    #[test]
    fn template_refusal_recognition_is_limited_to_the_engine_error_document() {
        for message in [
            "Jinja Exception: System message must be at the beginning.",
            "Failed to parse tool call arguments as JSON",
        ] {
            assert_eq!(
                read_backing_template_refusal(&json!({"error":{"message":message}}).to_string()),
                Some(message.into())
            );
        }
        for body in [
            json!({"error":{"message":"out of memory"}}),
            json!({"choices":[{"message":{"content":"Jinja Exception:"}}]}),
        ] {
            assert_eq!(read_backing_template_refusal(&body.to_string()), None);
        }
    }
}

#[cfg(test)]
mod astra41_characterization {
    use super::*;
    #[test]
    fn cancelled_admission_leaves_slot_available() {
        let scheduler = Scheduler::new(1, 1);
        assert_eq!(
            scheduler
                .acquire_cancellable(Duration::ZERO, Some(&|| true))
                .unwrap(),
            None
        );
        assert_eq!(scheduler.acquire(Duration::ZERO).unwrap(), 0);
        assert!(matches!(
            scheduler.acquire(Duration::ZERO),
            Err(SlotRefusal::WaitTimeout)
        ));
        scheduler.release(0);
        assert_eq!(scheduler.acquire(Duration::ZERO).unwrap(), 0);
    }
    #[test]
    fn degraded_slot_is_selected_after_healthy_peer() {
        let scheduler = Scheduler::new(2, 0);
        assert_eq!(scheduler.acquire(Duration::ZERO).unwrap(), 0);
        assert_eq!(scheduler.acquire(Duration::ZERO).unwrap(), 1);
        assert!(matches!(
            scheduler.acquire(Duration::ZERO),
            Err(SlotRefusal::QueueFull)
        ));
        scheduler.release_with_priority(0, true);
        scheduler.release(1);
        assert_eq!(scheduler.acquire(Duration::ZERO).unwrap(), 1);
        assert_eq!(scheduler.acquire(Duration::ZERO).unwrap(), 0);
    }
    #[test]
    fn diagnostic_redacts_before_utf8_byte_limit() {
        let raw = format!("\u{1b}[31msecret{}", "ă".repeat(5000));
        let result = bounded_redacted_diagnostic(&raw, Some("secret"));
        assert!(result.starts_with("[redacted]ă"));
        assert!(!result.contains("secret"));
        assert!(result.len() <= 8192);
    }
}

#[cfg(test)]
mod astra41_process_tests {
    // The POSIX root-drop assertion now runs through the actual host binary
    // and guardian in tests/native/astra122-backing-process.test.mts, together
    // with ordinary descendants, root-exited cleanup and ancestor scope death.
    #[cfg(windows)]
    #[test]
    fn dropping_owned_backing_terminates_windows_child() {
        use super::*;
        use codevalanche_process_supervisor::windows_process;
        use std::process::Stdio;
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
            fn WaitForSingleObject(handle: *mut std::ffi::c_void, timeout: u32) -> u32;
            fn TerminateProcess(handle: *mut std::ffi::c_void, exit_code: u32) -> i32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        let mut command = windows_process::windows_command_prompt().unwrap();
        assert!(std::path::Path::new(command.get_program()).is_absolute());
        command
            .args(["/D", "/K"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = windows_process::spawn_hidden(&mut command).unwrap();
        let pid = child.id();
        let handle = unsafe { OpenProcess(0x00100001, 0, pid) }; // SYNCHRONIZE | PROCESS_TERMINATE
        assert!(!handle.is_null());
        assert_eq!(unsafe { WaitForSingleObject(handle, 0) }, 258, "fixture child is running");
        drop(ManagedBacking {
            execution_receipt: None,
            child,
            pid,
            port: 1,
            chat_url: String::new(),
            upstream_auth: None,
            stderr_capture: None,
        });
        let waited = unsafe { WaitForSingleObject(handle, 2000) };
        unsafe {
            if waited != 0 {
                TerminateProcess(handle, 1);
            }
            CloseHandle(handle);
        }
        assert_eq!(waited, 0, "the owned child survived Drop");
    }
}
