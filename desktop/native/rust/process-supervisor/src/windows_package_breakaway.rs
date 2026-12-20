//! P34 (execuție 36, cerut de D): a process the app starts to outlive it (the
//! installer, the recovery executor) is created outside the app's package
//! identity. When the app itself was started from a packaged app (an agent
//! running inside Claude Desktop, MSIX with `RegistryWriteVirtualization`), a
//! plain `CreateProcess` gives the child that package's identity, and its HKCU
//! writes (Apps & Features, the recovery RunOnce, the product key) land in the
//! package's private hive instead of the real one.
//! `PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY` with
//! `PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_ENABLE_PROCESS_TREE` breaks away
//! from it; a Windows that refuses the attribute gets the plain creation.
//!
//! Cor-U (execuție 36): such a child also keeps the app's desktop alive. It
//! connects to that desktop by name while it starts (user32), after the app
//! may already have exited. On a desktop other than the interactive Default
//! one, closed by whoever created it as soon as the app exits (the update
//! probe's launcher), the child then died with STATUS_DLL_INIT_FAILED
//! (0xC0000142) before its first instruction: the recovery executor wrote no
//! trace and never rolled back. The child now inherits a handle to the desktop.
use std::{
    ffi::{OsStr, OsString},
    io,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    process::Command,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, WAIT_OBJECT_0},
    System::{
        StationsAndDesktops::{
            CloseDesktop, GetThreadDesktop, GetUserObjectInformationW, OpenDesktopW, DESKTOP_READOBJECTS, HDESK,
            UOI_NAME,
        },
        Threading::{
            CreateProcessW, DeleteProcThreadAttributeList, GetCurrentThreadId, GetExitCodeProcess,
            InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
            CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
            PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY, STARTF_USESTDHANDLES, STARTUPINFOEXW,
        },
    },
};

const BREAKAWAY_ENABLE_PROCESS_TREE: u32 = 1;

/// Starts `command` (its program, arguments, environment changes and folder)
/// outside the caller's package identity, with `raw_tail` appended to the
/// command line as is, no standard handles, and inheritable handles inherited
/// (as `Command::spawn` does). Returns the child's pid; the child is not waited.
pub fn spawn_outside_package(command: &Command, raw_tail: Option<&OsStr>, flags: u32) -> io::Result<u32> {
    create_outside_package(command, raw_tail, flags).map(|child| child.pid())
}

/// A child started by [`spawn_outside_package_held`]: its pid and a handle
/// that can tell whether it still runs and, once it ended, its exit code.
#[derive(Debug)]
pub struct OutlivingChild {
    pid: u32,
    process: OwnedHandle,
}

impl OutlivingChild {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// `None` while the child runs; its exit code once it ended.
    pub fn exit_code(&self) -> Option<u32> {
        let handle = self.process.as_raw_handle();
        // SAFETY: a live process handle owned by `self`; a zero wait only polls.
        if unsafe { WaitForSingleObject(handle, 0) } != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = 0u32;
        // SAFETY: as above; `code` is a live u32.
        (unsafe { GetExitCodeProcess(handle, &mut code) } != 0).then_some(code)
    }
}

/// [`spawn_outside_package`], keeping the child's process handle.
pub fn spawn_outside_package_held(command: &Command, raw_tail: Option<&OsStr>, flags: u32) -> io::Result<OutlivingChild> {
    create_outside_package(command, raw_tail, flags)
}

fn create_outside_package(command: &Command, raw_tail: Option<&OsStr>, flags: u32) -> io::Result<OutlivingChild> {
    let mut line = command_line(command, raw_tail)?;
    let mut environment = environment_block(command)?;
    let folder = command.get_current_dir().map(wide_path).transpose()?;
    // Inherited by the child (handles are inherited below), closed here once
    // the child exists: from then on the child alone keeps the desktop open.
    let mut desktop = InheritableDesktop::of_this_thread();
    let mut create = |attributes: Option<&mut AttributeList>| -> io::Result<OutlivingChild> {
        // SAFETY: a plain C struct for which all-zero is the documented empty value.
        let mut info: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        info.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        // Null standard handles: nothing of the app's console or pipes.
        info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        // The inherited read-only handle keeps the desktop alive. Also name it:
        // with only the handle the installer can start but fail to load System.dll.
        // Use the caller's actual desktop, including a private one, on both tries.
        if let Some(held) = desktop.as_mut() {
            info.StartupInfo.lpDesktop = held.name.as_mut_ptr();
        }
        let mut extra = CREATE_UNICODE_ENVIRONMENT;
        if let Some(list) = attributes {
            info.lpAttributeList = list.pointer();
            extra |= EXTENDED_STARTUPINFO_PRESENT;
        }
        // SAFETY: a plain C struct, filled by `CreateProcessW`.
        let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: every buffer outlives the call; `line` is mutable as required.
        let created = unsafe {
            CreateProcessW(
                null(),
                line.as_mut_ptr(),
                null(),
                null(),
                1,
                flags | extra,
                environment.as_mut().map_or(null(), |block| block.as_ptr().cast()),
                folder.as_ref().map_or(null(), |f| f.as_ptr()),
                &info.StartupInfo,
                &mut process,
            )
        };
        if created == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: both handles were returned to us; the thread's is closed once,
        // the process's is owned from here on.
        unsafe { CloseHandle(process.hThread) };
        // SAFETY: as above.
        let handle = unsafe { OwnedHandle::from_raw_handle(process.hProcess) };
        Ok(OutlivingChild { pid: process.dwProcessId, process: handle })
    };
    let mut policy = BREAKAWAY_ENABLE_PROCESS_TREE;
    match AttributeList::desktop_app_policy(&mut policy) {
        Ok(mut list) => match create(Some(&mut list)) {
            Err(error) if refused_attribute(&error) => create(None),
            other => other,
        },
        Err(error) if refused_attribute(&error) => create(None),
        Err(error) => Err(error),
    }
}

/// An inheritable handle to the calling thread's desktop, opened by its name.
/// `None` when Windows cannot say (no desktop, a service without one): the
/// child then starts as before.
struct InheritableDesktop {
    handle: HDESK,
    name: [u16; 512],
}

impl InheritableDesktop {
    fn of_this_thread() -> Option<Self> {
        // SAFETY: scalar argument; the returned handle is not ours to close.
        let current = unsafe { GetThreadDesktop(GetCurrentThreadId()) };
        if current.is_null() {
            return None;
        }
        let mut name = [0u16; 512];
        let mut needed = 0u32;
        // SAFETY: `name` holds the byte count given; `needed` is a live u32.
        let named = unsafe {
            GetUserObjectInformationW(current, UOI_NAME, name.as_mut_ptr().cast(), (name.len() * 2) as u32, &mut needed)
        };
        if named == 0 || name.first().copied().unwrap_or(0) == 0 {
            return None;
        }
        // The name is NUL-terminated by Windows; the last unit stays 0 regardless.
        if let Some(last) = name.last_mut() {
            *last = 0;
        }
        // SAFETY: NUL-terminated name; the least access that still holds the desktop.
        let handle = unsafe { OpenDesktopW(name.as_ptr(), 0, 1, DESKTOP_READOBJECTS) };
        if handle.is_null() {
            return None;
        }
        Some(Self { handle, name })
    }
}

impl Drop for InheritableDesktop {
    fn drop(&mut self) {
        // SAFETY: opened by `of_this_thread`, closed once.
        unsafe { CloseDesktop(self.handle) };
    }
}

/// A Windows before 10 1703 does not know the attribute.
fn refused_attribute(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(code) if code == ERROR_INVALID_PARAMETER as i32 || code == ERROR_NOT_SUPPORTED as i32)
}

struct AttributeList {
    storage: Vec<usize>,
}
impl AttributeList {
    fn pointer(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }
    /// `policy` must outlive the process creation (it does: the caller's local).
    fn desktop_app_policy(policy: &mut u32) -> io::Result<Self> {
        let mut size = 0usize;
        // SAFETY: the sizing call writes only `size`.
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size) };
        let mut list = AttributeList { storage: vec![0usize; size.div_ceil(std::mem::size_of::<usize>()).max(1)] };
        // SAFETY: `storage` holds at least `size` bytes, aligned for a pointer.
        if unsafe { InitializeProcThreadAttributeList(list.pointer(), 1, 0, &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `policy` is a live u32, as the attribute requires.
        let updated = unsafe {
            UpdateProcThreadAttribute(
                list.pointer(),
                0,
                PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY as usize,
                (policy as *mut u32).cast(),
                std::mem::size_of::<u32>(),
                null_mut(),
                null(),
            )
        };
        if updated == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(list)
    }
}
impl Drop for AttributeList {
    fn drop(&mut self) {
        // SAFETY: initialized in `desktop_app_policy`, deleted once.
        unsafe { DeleteProcThreadAttributeList(self.pointer()) };
    }
}

fn refuse_nul(value: &OsStr) -> io::Result<()> {
    if value.encode_wide().any(|unit| unit == 0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "nul in a process argument"));
    }
    Ok(())
}

fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
    refuse_nul(path.as_os_str())?;
    Ok(path.as_os_str().encode_wide().chain([0]).collect())
}

/// The command line as `Command::spawn` builds it: the program always quoted,
/// each argument quoted when it is empty or holds a space, tab or quote, with
/// the backslashes before a quote doubled. `raw_tail` goes in unquoted.
fn command_line(command: &Command, raw_tail: Option<&OsStr>) -> io::Result<Vec<u16>> {
    let mut line: Vec<u16> = Vec::new();
    let program = command.get_program();
    refuse_nul(program)?;
    if program.encode_wide().any(|unit| unit == u16::from(b'"')) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "quote in the program path"));
    }
    line.push(u16::from(b'"'));
    line.extend(program.encode_wide());
    line.push(u16::from(b'"'));
    for argument in command.get_args() {
        refuse_nul(argument)?;
        line.push(u16::from(b' '));
        append_quoted(&mut line, argument);
    }
    if let Some(tail) = raw_tail {
        refuse_nul(tail)?;
        line.push(u16::from(b' '));
        line.extend(tail.encode_wide());
    }
    line.push(0);
    Ok(line)
}

fn append_quoted(line: &mut Vec<u16>, argument: &OsStr) {
    let units: Vec<u16> = argument.encode_wide().collect();
    let quote = units.is_empty() || units.iter().any(|&u| u == u16::from(b' ') || u == u16::from(b'\t') || u == u16::from(b'"'));
    if !quote {
        line.extend(units);
        return;
    }
    line.push(u16::from(b'"'));
    let mut backslashes = 0usize;
    for unit in units {
        if unit == u16::from(b'\\') {
            backslashes += 1;
        } else {
            if unit == u16::from(b'"') {
                line.extend(std::iter::repeat_n(u16::from(b'\\'), backslashes + 1));
            }
            backslashes = 0;
        }
        line.push(unit);
    }
    line.extend(std::iter::repeat_n(u16::from(b'\\'), backslashes));
    line.push(u16::from(b'"'));
}

/// `None` (inherit) unless the command changes the environment; then the
/// whole block, sorted by name without case, as `CreateProcessW` requires.
fn environment_block(command: &Command) -> io::Result<Option<Vec<u16>>> {
    let changes: Vec<(OsString, Option<OsString>)> = command
        .get_envs()
        .map(|(name, value)| (name.to_owned(), value.map(OsStr::to_owned)))
        .collect();
    if changes.is_empty() {
        return Ok(None);
    }
    let key = |name: &OsStr| name.to_string_lossy().to_uppercase();
    let mut all: std::collections::BTreeMap<String, (OsString, OsString)> = std::env::vars_os()
        .map(|(name, value)| (key(&name), (name, value)))
        .collect();
    for (name, value) in changes {
        match value {
            Some(value) => all.insert(key(&name), (name, value)),
            None => all.remove(&key(&name)),
        };
    }
    let mut block = Vec::new();
    for (name, value) in all.into_values() {
        refuse_nul(&name)?;
        refuse_nul(&value)?;
        if name.is_empty() || name.encode_wide().skip(1).any(|u| u == u16::from(b'=')) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid environment name"));
        }
        block.extend(name.encode_wide());
        block.push(u16::from(b'='));
        block.extend(value.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(Some(block))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(line: Vec<u16>) -> String {
        String::from_utf16(&line[..line.len() - 1]).unwrap()
    }

    #[test]
    fn the_command_line_is_quoted_as_command_spawn_quotes_it() {
        let mut command = Command::new(r"C:\Program Files\App\setup.exe");
        command.args(["/S", "", "a b", r#"say "hi""#, r"dir\", r"C:\x y\"]);
        assert_eq!(
            text(command_line(&command, Some(OsStr::new(r"/D=C:\Apps\Codevalanche"))).unwrap()),
            r#""C:\Program Files\App\setup.exe" /S "" "a b" "say \"hi\"" dir\ "C:\x y\\" /D=C:\Apps\Codevalanche"#
        );
    }

    #[test]
    fn this_windows_accepts_the_breakaway_attribute() {
        let mut policy = BREAKAWAY_ENABLE_PROCESS_TREE;
        assert!(AttributeList::desktop_app_policy(&mut policy).is_ok(), "Windows 10 1703 or later knows it");
    }

    #[test]
    fn a_nul_or_a_quoted_program_is_refused_before_creation() {
        assert!(command_line(&Command::new("a\0b"), None).is_err());
        assert!(command_line(&Command::new("a\"b"), None).is_err());
        let mut command = Command::new("a");
        command.arg("x\0y");
        assert!(command_line(&command, None).is_err());
    }

    #[test]
    fn the_environment_is_inherited_unless_changed_and_then_whole_and_sorted() {
        assert_eq!(environment_block(&Command::new("a")).unwrap(), None);
        let mut command = Command::new("a");
        command.env("__COMPAT_LAYER", "RunAsInvoker").env_remove("PATH");
        command.env("!SYNTHETIC", "order").env("=Z:", r"Z:\fixture");
        let block = environment_block(&command).unwrap().unwrap();
        let entries: Vec<String> = String::from_utf16(&block).unwrap().split('\0').filter(|e| !e.is_empty()).map(str::to_owned).collect();
        assert!(entries.iter().any(|e| e == "__COMPAT_LAYER=RunAsInvoker"));
        assert!(!entries.iter().any(|e| e.to_uppercase().starts_with("PATH=")));
        let names: Vec<String> = entries
            .iter()
            .map(|entry| {
                // A drive-current-directory entry uses a leading '=' in its name.
                let delimiter = entry.char_indices().skip(1).find(|&(_, ch)| ch == '=').unwrap().0;
                entry.split_at(delimiter).0.to_uppercase()
            })
            .collect();
        assert!(names.iter().any(|name| name == "=Z:"));
        let mut sorted = names.clone();
        sorted.sort();
        assert!(names == sorted, "environment names are not in their expected order");
        assert!(block.ends_with(&[0, 0]));
    }
}
