//! Hand-rolled Win32 bindings for exactly the surface this host needs:
//! ConPTY, anonymous pipes, extended process creation, and Job Objects.
//!
//! Rolled by hand rather than pulled from `windows-sys` on purpose — the PTY
//! host is a containment component, and every crate it links is trust surface.
//! The declarations below are the whole of it.

#![allow(non_snake_case)]
#![allow(non_camel_case_types)]
// Win32 names are kept VERBATIM on purpose: a reader checking these against
// MSDN must be able to match them character for character.
#![allow(non_upper_case_globals)]

use std::ffi::c_void;

pub type HANDLE = *mut c_void;
pub type BOOL = i32;
pub type DWORD = u32;
pub type HRESULT = i32;
pub type HPCON = *mut c_void;

pub const INVALID_HANDLE_VALUE: HANDLE = usize::MAX as HANDLE;
pub const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
pub const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
/// Start the child frozen. Resumed only once it is inside its job — otherwise
/// it could spawn a grandchild during the assignment window and that
/// grandchild would be outside every containment guarantee.
pub const CREATE_SUSPENDED: DWORD = 0x0000_0004;
pub const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
pub const STARTF_USESTDHANDLES: DWORD = 0x0000_0100;
pub const INFINITE: DWORD = 0xFFFF_FFFF;
pub const WAIT_OBJECT_0: DWORD = 0;
pub const STILL_ACTIVE: DWORD = 259;
/// What `OpenProcess` answers for a number no process has.
pub const ERROR_INVALID_PARAMETER: DWORD = 87;

/// The whole containment guarantee lives in this one flag: when the last handle
/// to the job closes — including because the host was killed with /F and ran no
/// cleanup code at all — the kernel terminates every process in the job.
pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;
pub const JobObjectExtendedLimitInformation: i32 = 9;
/// Membership query used by the escalation: every live process in a job.
pub const JobObjectBasicProcessIdList: i32 = 3;

pub const PROCESS_TERMINATE: DWORD = 0x0001;
pub const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
pub const TH32CS_SNAPPROCESS: DWORD = 0x0000_0002;

#[repr(C)]
#[derive(Default, Clone, Copy)]
pub struct FILETIME {
    pub dwLowDateTime: DWORD,
    pub dwHighDateTime: DWORD,
}

/// One row of a process snapshot. Read here for the parent of each process.
#[repr(C)]
pub struct PROCESSENTRY32W {
    pub dwSize: DWORD,
    pub cntUsage: DWORD,
    pub th32ProcessID: DWORD,
    pub th32DefaultHeapID: usize,
    pub th32ModuleID: DWORD,
    pub cntThreads: DWORD,
    pub th32ParentProcessID: DWORD,
    pub pcPriClassBase: i32,
    pub dwFlags: DWORD,
    pub szExeFile: [u16; 260],
}

/// A console control handler. The host installs one that RETURNS TRUE so a
/// Ctrl+C on whatever console the host itself may be attached to can never kill
/// the process that owns every live shell.
pub type PHANDLER_ROUTINE = Option<unsafe extern "system" fn(DWORD) -> BOOL>;

/// Variable-length: the OS writes `NumberOfAssignedProcesses`,
/// `NumberOfProcessIdsInList`, then that many ids. Queried into a byte buffer
/// sized for the assigned count, never into this bare header.
#[repr(C)]
pub struct JOBOBJECT_BASIC_PROCESS_ID_LIST {
    pub NumberOfAssignedProcesses: DWORD,
    pub NumberOfProcessIdsInList: DWORD,
    pub ProcessIdList: [usize; 1],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct COORD {
    pub X: i16,
    pub Y: i16,
}

#[repr(C)]
pub struct SECURITY_ATTRIBUTES {
    pub nLength: DWORD,
    pub lpSecurityDescriptor: *mut c_void,
    pub bInheritHandle: BOOL,
}

#[repr(C)]
pub struct STARTUPINFOW {
    pub cb: DWORD,
    pub lpReserved: *mut u16,
    pub lpDesktop: *mut u16,
    pub lpTitle: *mut u16,
    pub dwX: DWORD,
    pub dwY: DWORD,
    pub dwXSize: DWORD,
    pub dwYSize: DWORD,
    pub dwXCountChars: DWORD,
    pub dwYCountChars: DWORD,
    pub dwFillAttribute: DWORD,
    pub dwFlags: DWORD,
    pub wShowWindow: u16,
    pub cbReserved2: u16,
    pub lpReserved2: *mut u8,
    pub hStdInput: HANDLE,
    pub hStdOutput: HANDLE,
    pub hStdError: HANDLE,
}

#[repr(C)]
pub struct STARTUPINFOEXW {
    pub StartupInfo: STARTUPINFOW,
    pub lpAttributeList: *mut c_void,
}

#[repr(C)]
pub struct PROCESS_INFORMATION {
    pub hProcess: HANDLE,
    pub hThread: HANDLE,
    pub dwProcessId: DWORD,
    pub dwThreadId: DWORD,
}

#[repr(C)]
#[derive(Default)]
pub struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    pub PerProcessUserTimeLimit: i64,
    pub PerJobUserTimeLimit: i64,
    pub LimitFlags: DWORD,
    pub MinimumWorkingSetSize: usize,
    pub MaximumWorkingSetSize: usize,
    pub ActiveProcessLimit: DWORD,
    pub Affinity: usize,
    pub PriorityClass: DWORD,
    pub SchedulingClass: DWORD,
}

#[repr(C)]
#[derive(Default)]
pub struct IO_COUNTERS {
    pub ReadOperationCount: u64,
    pub WriteOperationCount: u64,
    pub OtherOperationCount: u64,
    pub ReadTransferCount: u64,
    pub WriteTransferCount: u64,
    pub OtherTransferCount: u64,
}

#[repr(C)]
#[derive(Default)]
pub struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    pub BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
    pub IoInfo: IO_COUNTERS,
    pub ProcessMemoryLimit: usize,
    pub JobMemoryLimit: usize,
    pub PeakProcessMemoryUsed: usize,
    pub PeakJobMemoryUsed: usize,
}

#[link(name = "kernel32")]
extern "system" {
    pub fn CreatePipe(
        hReadPipe: *mut HANDLE,
        hWritePipe: *mut HANDLE,
        lpPipeAttributes: *const SECURITY_ATTRIBUTES,
        nSize: DWORD,
    ) -> BOOL;
    pub fn CloseHandle(hObject: HANDLE) -> BOOL;
    pub fn ReadFile(
        hFile: HANDLE,
        lpBuffer: *mut u8,
        nNumberOfBytesToRead: DWORD,
        lpNumberOfBytesRead: *mut DWORD,
        lpOverlapped: *mut c_void,
    ) -> BOOL;
    pub fn WriteFile(
        hFile: HANDLE,
        lpBuffer: *const u8,
        nNumberOfBytesToWrite: DWORD,
        lpNumberOfBytesWritten: *mut DWORD,
        lpOverlapped: *mut c_void,
    ) -> BOOL;
    pub fn GetLastError() -> DWORD;

    pub fn CreatePseudoConsole(
        size: COORD,
        hInput: HANDLE,
        hOutput: HANDLE,
        dwFlags: DWORD,
        phPC: *mut HPCON,
    ) -> HRESULT;
    pub fn ResizePseudoConsole(hPC: HPCON, size: COORD) -> HRESULT;
    pub fn ClosePseudoConsole(hPC: HPCON);

    pub fn InitializeProcThreadAttributeList(
        lpAttributeList: *mut c_void,
        dwAttributeCount: DWORD,
        dwFlags: DWORD,
        lpSize: *mut usize,
    ) -> BOOL;
    pub fn UpdateProcThreadAttribute(
        lpAttributeList: *mut c_void,
        dwFlags: DWORD,
        Attribute: usize,
        lpValue: *mut c_void,
        cbSize: usize,
        lpPreviousValue: *mut c_void,
        lpReturnSize: *mut usize,
    ) -> BOOL;
    pub fn DeleteProcThreadAttributeList(lpAttributeList: *mut c_void);

    pub fn CreateProcessW(
        lpApplicationName: *const u16,
        lpCommandLine: *mut u16,
        lpProcessAttributes: *const SECURITY_ATTRIBUTES,
        lpThreadAttributes: *const SECURITY_ATTRIBUTES,
        bInheritHandles: BOOL,
        dwCreationFlags: DWORD,
        lpEnvironment: *mut c_void,
        lpCurrentDirectory: *const u16,
        lpStartupInfo: *mut STARTUPINFOEXW,
        lpProcessInformation: *mut PROCESS_INFORMATION,
    ) -> BOOL;

    pub fn CreateJobObjectW(
        lpJobAttributes: *const SECURITY_ATTRIBUTES,
        lpName: *const u16,
    ) -> HANDLE;
    pub fn SetInformationJobObject(
        hJob: HANDLE,
        JobObjectInformationClass: i32,
        lpJobObjectInformation: *const c_void,
        cbJobObjectInformationLength: DWORD,
    ) -> BOOL;
    pub fn AssignProcessToJobObject(hJob: HANDLE, hProcess: HANDLE) -> BOOL;
    pub fn TerminateJobObject(hJob: HANDLE, uExitCode: u32) -> BOOL;
    pub fn GetCurrentProcess() -> HANDLE;

    pub fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: DWORD) -> DWORD;
    pub fn GetExitCodeProcess(hProcess: HANDLE, lpExitCode: *mut DWORD) -> BOOL;
    pub fn TerminateProcess(hProcess: HANDLE, uExitCode: u32) -> BOOL;
    pub fn ResumeThread(hThread: HANDLE) -> DWORD;

    /// The console-control attribute. `SetConsoleCtrlHandler(NULL, FALSE)`
    /// restores NORMAL Ctrl+C processing for this process — and that attribute
    /// is INHERITED BY CHILD PROCESSES, which is the whole reason it appears
    /// here. See `enable_ctrl_c_for_children` in `conpty.rs`.
    pub fn SetConsoleCtrlHandler(HandlerRoutine: PHANDLER_ROUTINE, Add: BOOL) -> BOOL;

    /// Reads the session job's membership. The list is the FOREGROUND COMMAND
    /// TREE plus the shell: everything `close` would collect.
    pub fn QueryInformationJobObject(
        hJob: HANDLE,
        JobObjectInformationClass: i32,
        lpJobObjectInformation: *mut c_void,
        cbJobObjectInformationLength: DWORD,
        lpReturnLength: *mut DWORD,
    ) -> BOOL;
    pub fn OpenProcess(dwDesiredAccess: DWORD, bInheritHandle: BOOL, dwProcessId: DWORD) -> HANDLE;
    pub fn GetProcessTimes(
        hProcess: HANDLE,
        lpCreationTime: *mut FILETIME,
        lpExitTime: *mut FILETIME,
        lpKernelTime: *mut FILETIME,
        lpUserTime: *mut FILETIME,
    ) -> BOOL;
    pub fn CreateToolhelp32Snapshot(dwFlags: DWORD, th32ProcessID: DWORD) -> HANDLE;
    pub fn Process32FirstW(hSnapshot: HANDLE, lppe: *mut PROCESSENTRY32W) -> BOOL;
    pub fn Process32NextW(hSnapshot: HANDLE, lppe: *mut PROCESSENTRY32W) -> BOOL;
}

/// Encodes a Rust string as a NUL-terminated UTF-16 buffer for the W APIs.
pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Quotes one `CreateProcessW` command-line argument per the Windows parsing
/// rules (the C runtime's, which is what cmd/PowerShell/most programs use).
/// Getting this wrong is how a path with a space silently becomes two
/// arguments — the failure mode is a wrong command running, not an error.
pub fn quote_argument(argument: &str) -> String {
    if !argument.is_empty() && !argument.contains([' ', '\t', '"']) {
        return argument.to_string();
    }
    let mut quoted = String::with_capacity(argument.len() + 2);
    quoted.push('"');
    let mut pending_backslashes = 0usize;
    for character in argument.chars() {
        match character {
            '\\' => pending_backslashes += 1,
            '"' => {
                // Backslashes before a quote must be doubled, then the quote escaped.
                quoted.extend(std::iter::repeat_n('\\', pending_backslashes * 2 + 1));
                pending_backslashes = 0;
                quoted.push('"');
            }
            _ => {
                quoted.extend(std::iter::repeat_n('\\', pending_backslashes));
                pending_backslashes = 0;
                quoted.push(character);
            }
        }
    }
    // Trailing backslashes would otherwise escape the closing quote.
    quoted.extend(std::iter::repeat_n('\\', pending_backslashes * 2));
    quoted.push('"');
    quoted
}

/// Builds the full command line for `CreateProcessW`.
pub fn build_command_line(command: &str, args: &[String]) -> String {
    let mut line = quote_argument(command);
    for argument in args {
        line.push(' ');
        line.push_str(&quote_argument(argument));
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_arguments_are_not_quoted() {
        assert_eq!(quote_argument("powershell"), "powershell");
        assert_eq!(quote_argument("-NoProfile"), "-NoProfile");
    }

    #[test]
    fn spaces_and_quotes_are_escaped_not_dropped() {
        assert_eq!(
            quote_argument(r"C:\Program Files\x.exe"),
            r#""C:\Program Files\x.exe""#
        );
        assert_eq!(quote_argument(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quote_argument(""), r#""""#);
    }

    #[test]
    fn trailing_backslashes_cannot_escape_the_closing_quote() {
        // Without doubling, `"a b\"` would swallow the terminator and merge
        // this argument with the next one.
        assert_eq!(quote_argument(r"a b\"), r#""a b\\""#);
        assert_eq!(
            quote_argument(r"a\\"),
            r"a\\",
            "no space: no quoting needed"
        );
    }

    #[test]
    fn command_line_joins_with_single_spaces() {
        let line = build_command_line(
            "cmd.exe",
            &["/c".to_string(), "echo my file.txt".to_string()],
        );
        assert_eq!(line, r#"cmd.exe /c "echo my file.txt""#);
    }

    #[test]
    fn wide_strings_are_nul_terminated() {
        let encoded = wide("hi");
        assert_eq!(encoded, vec![b'h' as u16, b'i' as u16, 0]);
    }
}
