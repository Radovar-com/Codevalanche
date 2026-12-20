use super::*;
use crate::DesktopPlatform::*;
use std::ffi::OsStr;

fn capture(command: Command, program: &str, args: &[&OsStr]) {
    assert_eq!(command.get_program(), OsStr::new(program));
    assert_eq!(command.get_args().collect::<Vec<_>>(), args);
    assert!(command.get_current_dir().is_none());
    assert_eq!(command.get_envs().count(), 0);
}

#[cfg(windows)]
#[test]
fn explorer_selections_preserve_distinct_quoting_and_system_root() {
    let path = Path::new(r"C:\demo files\ș,a.txt");
    capture(
        explorer_item(path).unwrap(),
        "explorer.exe",
        &[OsStr::new(r#"/select,"C:\demo files\ș,a.txt""#)],
    );
    assert!(explorer_item(Path::new("invalid\"name")).is_err());
    let arg = OsStr::new(r"/select,C:\demo files\ș,a.txt");
    capture(
        reveal_model_command(path, Some(r"D:\Custom Windows")).unwrap(),
        r"D:\Custom Windows\explorer.exe",
        &[arg],
    );
    capture(
        reveal_model_command(path, None).unwrap(),
        r"C:\Windows\explorer.exe",
        &[arg],
    );
}

#[cfg(windows)]
#[test]
fn shell_execute_receives_terminated_utf16_and_reports_only_success_above_32() {
    let uri = "https://example.invalid/ș?a=1&b=2";
    for code in [0, 32, 33] {
        let result = open_uri_with(uri, |verb, target| {
            assert_eq!(verb, "open\0".encode_utf16().collect::<Vec<_>>());
            assert_eq!(
                target,
                format!("{uri}\0").encode_utf16().collect::<Vec<_>>()
            );
            code
        });
        assert_eq!(result.is_ok(), code > 32);
    }
}

#[test]
fn desktop_handlers_keep_uri_parent_and_selection_arguments_separate() {
    let uri = OsStr::new("https://example.invalid/a%20b?x=1&y=2");
    let path = Path::new("folder name/ș,one.txt");
    let folder = path.parent().unwrap().as_os_str();
    for (platform, program) in [(MacOs, "open"), (Linux, "xdg-open")] {
        capture(uri_command(platform, uri).unwrap(), program, &[uri]);
        capture(model_folder(platform, path).unwrap(), program, &[folder]);
        assert!(model_folder(platform, Path::new("/")).is_err());
    }
    capture(
        desktop_item(MacOs, path).unwrap(),
        "open",
        &[OsStr::new("-R"), path.as_os_str()],
    );
    capture(desktop_item(Linux, path).unwrap(), "xdg-open", &[folder]);
    let root = Path::new("/");
    capture(
        desktop_item(Other, root).unwrap(),
        "xdg-open",
        &[root.as_os_str()],
    );
    assert!(uri_command(Other, uri).is_err());
    assert!(uri_command(Windows, uri).is_err());
}

#[test]
fn file_openers_keep_exact_executables_and_linux_absolute_path_requirement() {
    let path = if cfg!(windows) {
        Path::new(r"C:\demo\file name,ș")
    } else {
        Path::new("/demo/file name,ș")
    };
    let file = path.as_os_str();
    capture(
        file_command(Windows, path).unwrap(),
        "explorer.exe",
        &[file],
    );
    capture(
        file_command(MacOs, path).unwrap(),
        "/usr/bin/open",
        &[OsStr::new("--"), file],
    );
    capture(file_command(Linux, path).unwrap(), "xdg-open", &[file]);
    assert!(file_command(Linux, Path::new("relative")).is_err());
    assert!(file_command(Other, path).is_err());
}

#[cfg(target_os = "linux")]
#[test]
fn a_finished_desktop_handler_is_reaped_not_left_a_zombie() {
    use std::time::{Duration, Instant};
    // (state, parent pid) from /proc/<pid>/stat.
    let stat = |pid: u32| -> Option<(char, u32)> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let mut rest = text.rsplit(')').next()?.split_whitespace();
        Some((rest.next()?.chars().next()?, rest.next()?.parse().ok()?))
    };
    // Only the two children started here are watched: other tests of this
    // process start (and reap) children of their own at the same time.
    let me = std::process::id();
    let settle = |pid: u32, done: &dyn Fn(Option<(char, u32)>) -> bool| -> Option<(char, u32)> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let seen = stat(pid);
            if done(seen) || Instant::now() >= deadline {
                return seen;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let mut control = Command::new("/bin/sh");
    control.args(["-c", "exit 0"]);
    let dropped = start_handler(&mut control).unwrap();
    let dropped_pid = dropped.id();
    drop(dropped);
    assert_eq!(
        settle(dropped_pid, &|seen| seen == Some(('Z', me))),
        Some(('Z', me)),
        "control: a dropped child stays a zombie"
    );
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "exit 3"]);
    let reaped_pid = start_reaped(&mut command).unwrap();
    // Gone from the table (or its number already reused by someone else's process).
    let left = settle(reaped_pid, &|seen| seen.map_or(true, |(_, parent)| parent != me));
    assert!(
        left.map_or(true, |(_, parent)| parent != me),
        "the handler {reaped_pid} was not reaped: {left:?}"
    );
}
