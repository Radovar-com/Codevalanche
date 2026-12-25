#![cfg_attr(
    windows,
    expect(
        clippy::cast_possible_truncation,
        clippy::expect_used,
        clippy::indexing_slicing,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
#![cfg(windows)]

//! CU-3, proven with the real Windows API on this machine.
//!
//! The host is a background process: the desktop's shell owns the foreground,
//! because the user just typed a prompt into it. Windows refuses a plain
//! `SetForegroundWindow` from such a process ("foreground lock"), so every
//! click and keystroke the agent sent failed with "another window owns the
//! foreground" while screenshots worked.
//!
//! This test opens ONE small window of its own (a blank window that records
//! the characters it receives), shows it without activating it, and injects a
//! zero-distance mouse move so fresh input is recorded for whichever window the
//! user has in front. It then:
//!   1. records whether a plain `SetForegroundWindow` could take the
//!      foreground - the old code path. Printed rather than asserted: Windows
//!      lifts the lock when the machine has been idle, and a process started
//!      from the foreground app's own terminal inherits the right to take it;
//!   2. requires the host's handoff to bring the test window to the front;
//!   3. types a marker through the host's own `act` path and requires the test
//!      window to have received exactly that text;
//!   4. gives the foreground back to the window that had it and closes its own
//!      window.
//!
//! Nothing is typed unless the host has first verified that the test window is
//! the foreground window; the user's own windows receive no keystrokes.
//!
//! Because an idle machine lifts the lock by itself, a second test makes the
//! refusal deterministic: a helper process of this test takes the foreground
//! with a window of its own and locks it (`LockSetForegroundWindow`), which is
//! what an app the user is typing into looks like to a background process.
//! Under that lock the old request is refused, and the host's `act` still
//! brings the test window forward and types into it. With the old handoff
//! (plain `SetForegroundWindow`) that test fails with the host's own
//! "Windows did not let Codevalanche bring ... to the front" refusal.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use codevalanche_computer_use_host::{bring_window_to_front, ComputerUseBackend, WindowsBackend};
use codevalanche_computer_use_protocol::{ComputerUseAction, ControlTier};
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_MOVE, MOUSEINPUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetForegroundWindow,
    PeekMessageW, RegisterClassW, SetForegroundWindow, ShowWindow, TranslateMessage,
    MINMAXINFO, MSG, PM_REMOVE, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WM_CHAR, WM_GETMINMAXINFO,
    WNDCLASSW, WS_OVERLAPPEDWINDOW,
};

mod support;

static SERIAL: Mutex<()> = Mutex::new(());
/// The characters the probe window received, as WM_CHAR code units.
static RECEIVED: Mutex<Vec<u16>> = Mutex::new(Vec::new());

/// # Safety
/// Called only by USER32 as the registered procedure for a live ProbeWindow.
unsafe extern "system" fn probe_window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_CHAR {
        RECEIVED
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(wparam.0 as u16);
        return LRESULT(0);
    }
    if message == WM_GETMINMAXINFO {
        // By default Windows cuts a window down to the size of the desktop, so
        // on a small screen the probe would not get the size the test asks for.
        // SAFETY: For this message lparam points to a MINMAXINFO that the system owns and lets the procedure change until it returns.
        unsafe {
            (*(lparam.0 as *mut MINMAXINFO)).ptMaxTrackSize = POINT { x: 8192, y: 8192 };
        }
        return LRESULT(0);
    }
    // SAFETY: Win32 supplies the window-procedure arguments for this live test window; they are forwarded unchanged to its default procedure.
    unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
}

struct ProbeWindow {
    hwnd: isize,
    title: String,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl ProbeWindow {
    /// A small blank window of this test process, pumped by its own thread and
    /// shown WITHOUT being activated.
    fn open(x: i32, y: i32) -> Self {
        Self::open_sized(x, y, 460, 220)
    }

    fn open_sized(x: i32, y: i32, width: i32, height: i32) -> Self {
        let title = format!(
            "codevalanche-foreground-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let stop = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = mpsc::channel::<isize>();
        let thread_title = title.clone();
        let thread_stop = stop.clone();
        // SAFETY: This thread owns the registered test window and its MSG buffer until DestroyWindow; names and title buffers live through each synchronous creation call.
        let thread = std::thread::spawn(move || unsafe {
            let class_name = w!("CodevalancheForegroundProbe");
            let class = WNDCLASSW {
                lpfnWndProc: Some(probe_window_proc),
                lpszClassName: class_name,
                ..Default::default()
            };
            // A second registration in the same process fails harmlessly.
            let _ = RegisterClassW(&class);
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                class_name,
                &HSTRING::from(thread_title.as_str()),
                WS_OVERLAPPEDWINDOW,
                x,
                y,
                width,
                height,
                None,
                None,
                None,
                None,
            )
            .expect("the probe window is created");
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            sender.send(hwnd.0 as isize).unwrap();
            let mut message = MSG::default();
            while !thread_stop.load(Ordering::SeqCst) {
                while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            let _ = DestroyWindow(hwnd);
        });
        let hwnd = receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("the probe window reports its handle");
        // Give the shell a moment to register the new top-level window.
        std::thread::sleep(Duration::from_millis(150));
        Self {
            hwnd,
            title,
            stop,
            thread: Some(thread),
        }
    }

    fn handle(&self) -> HWND {
        HWND(self.hwnd as *mut core::ffi::c_void)
    }
}

impl Drop for ProbeWindow {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn received_text() -> String {
    String::from_utf16_lossy(
        &RECEIVED
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    )
}

/// A zero-distance relative mouse move: the pointer does not move, but the
/// system records fresh input for whichever window is in front.
fn record_fresh_input() {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                dwFlags: MOUSEEVENTF_MOVE,
                ..Default::default()
            },
        },
    };
    // SAFETY: input has its matching mouse union member initialized and the slice remains alive for SendInput; cbSize is the exact INPUT ABI size.
    unsafe {
        SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
    }
    std::thread::sleep(Duration::from_millis(30));
}

/// What the host did before CU-3: ask, and look again, eight times.
fn plain_set_foreground(hwnd: HWND) -> bool {
    for _ in 0..8 {
        // SAFETY: The HWND is kept alive by ProbeWindow while the synchronous USER32 activation request runs.
        unsafe {
            let _ = SetForegroundWindow(hwnd);
        }
        std::thread::sleep(Duration::from_millis(40));
        // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
        if unsafe { GetForegroundWindow() } == hwnd {
            return true;
        }
    }
    false
}

fn wait_for(deadline: Duration, mut done: impl FnMut() -> bool) -> bool {
    let started = Instant::now();
    while started.elapsed() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    done()
}

#[test]
fn the_host_brings_its_approved_window_to_the_front_from_a_background_process_and_types_into_it() {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if support::ran_in_own_process(
        "the_host_brings_its_approved_window_to_the_front_from_a_background_process_and_types_into_it",
    ) {
        return;
    }
    RECEIVED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear();
    // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
    let previous = unsafe { GetForegroundWindow() };
    let probe = ProbeWindow::open(220, 180);
    assert_ne!(
        // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
        unsafe { GetForegroundWindow() },
        probe.handle(),
        "the probe must start in the background"
    );

    // 1. The old path, measured and printed. A process started (through its
    // ancestors) by the foreground app may inherit a one-time right to take
    // the foreground; the first round spends it, the second is the host's case.
    let mut plain_results = Vec::new();
    for _round in 0..2 {
        record_fresh_input();
        let took = plain_set_foreground(probe.handle());
        plain_results.push(took);
        if took {
            if !previous.is_invalid() {
                bring_window_to_front(previous);
            }
            std::thread::sleep(Duration::from_millis(150));
        }
    }
    eprintln!(
        "plain SetForegroundWindow from this background process took the foreground: first {}, then {}",
        plain_results[0], plain_results[1]
    );
    record_fresh_input();

    // 2 and 3. The host's handoff, through its own action path: `act` brings
    // the window to the front and verifies it owns the foreground BEFORE any
    // keystroke is sent.
    let mut backend = WindowsBackend::new().expect("the Windows backend initializes");
    let target = backend
        .list_apps()
        .expect("windows enumerate")
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|window| window.title.as_deref() == Some(probe.title.as_str()))
        .expect("the host sees the probe window");
    assert_eq!(target.control_tier, ControlTier::Full);
    let rules = tempfile::tempdir().unwrap();
    let (mut host, session) = support::admit(backend, &target, rules.path())
        .expect("the host admits a session on its approved window");
    let outcome = support::act(
        &mut host,
        &session,
        ComputerUseAction::Type {
            text: "cu-ok".to_owned(),
        },
    );
    // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
    let foreground_after = unsafe { GetForegroundWindow() };
    let typed = wait_for(Duration::from_secs(3), || received_text() == "cu-ok");
    let received = received_text();

    // 4. Give the foreground back before asserting anything, so a failure does
    // not leave the test window in front of the user.
    if !previous.is_invalid() && foreground_after == probe.handle() {
        bring_window_to_front(previous);
    }

    outcome.expect("the host brought the probe to the front and typed");
    assert_eq!(
        foreground_after,
        probe.handle(),
        "the probe window must own the foreground after the handoff"
    );
    assert!(
        typed,
        "the probe must receive exactly the typed marker, received {received:?}"
    );
}

const LOCK_HELPER_ENV: &str = "CODEVALANCHE_FOREGROUND_LOCK_HELPER";

/// Not a test of its own: the second process of the test below. Run in the
/// normal suite it returns at once.
///
/// As a helper it plays "the app the user is typing into": it opens its own
/// window, takes the foreground, and locks it (`LockSetForegroundWindow`), so
/// a background process asking for the foreground is refused the way the host
/// is refused in the product. It unlocks and exits when its parent says DONE,
/// or after ten seconds at most.
#[test]
fn foreground_lock_helper() {
    if std::env::var_os(LOCK_HELPER_ENV).is_none() {
        return;
    }
    use std::io::{BufRead, Write};
    use windows::Win32::UI::WindowsAndMessaging::{
        LockSetForegroundWindow, LSFW_LOCK, LSFW_UNLOCK,
    };
    let owner = ProbeWindow::open(120, 120);
    let in_front = wait_for(Duration::from_secs(3), || {
        bring_window_to_front(owner.handle());
        // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
        (unsafe { GetForegroundWindow() }) == owner.handle()
    });
    // Windows lets only the process that owns the foreground AND received the
    // last input lock it. A zero-distance mouse move while the helper's window
    // is in front makes the helper that process.
    let mut lock_result = None;
    if in_front {
        for _ in 0..10 {
            record_fresh_input();
            // SAFETY: LSFW_LOCK is a documented scalar flag and the helper owns the foreground window while requesting the lock.
            let attempt = unsafe { LockSetForegroundWindow(LSFW_LOCK) };
            let done = attempt.is_ok();
            lock_result = Some(attempt);
            if done {
                break;
            }
            bring_window_to_front(owner.handle());
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let locked = matches!(lock_result, Some(Ok(())));
    println!("CODEVALANCHE_LOCK_DETAIL in_front={in_front} lock={lock_result:?}");
    println!("CODEVALANCHE_LOCK_READY {locked}");
    std::io::stdout().flush().unwrap();
    let (done_sender, done) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            if line.map(|line| line.trim() == "DONE").unwrap_or(true) {
                break;
            }
        }
        let _ = done_sender.send(());
    });
    let _ = done.recv_timeout(Duration::from_secs(10));
    // SAFETY: LSFW_UNLOCK is a documented scalar flag and releases only this helper process foreground lock.
    unsafe {
        let _ = LockSetForegroundWindow(LSFW_UNLOCK);
    }
}

#[test]
fn a_locked_foreground_refuses_a_plain_request_and_the_host_handoff_still_brings_its_window_forward(
) {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if support::ran_in_own_process(
        "a_locked_foreground_refuses_a_plain_request_and_the_host_handoff_still_brings_its_window_forward",
    ) {
        return;
    }
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
    let previous = unsafe { GetForegroundWindow() };
    let mut helper = Command::new(std::env::current_exe().unwrap())
        .args([
            "foreground_lock_helper",
            "--exact",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(LOCK_HELPER_ENV, "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("the lock helper starts");
    let mut ready = String::new();
    {
        let stdout = helper.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            match lines.next() {
                Some(Ok(line)) if line.contains("CODEVALANCHE_LOCK_READY") => {
                    ready = line;
                    break;
                }
                Some(Ok(other)) => {
                    if other.contains("CODEVALANCHE_LOCK_DETAIL") {
                        eprintln!("{other}");
                    }
                }
                _ => break,
            }
        }
    }
    RECEIVED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear();
    let probe = ProbeWindow::open(220, 180);
    // The old code path, exactly: ask, look again, eight times.
    let plain_took_foreground = plain_set_foreground(probe.handle());
    // The host's own action path: hand-off, verification, then input.
    let mut backend = WindowsBackend::new().expect("the Windows backend initializes");
    let target = backend
        .list_apps()
        .expect("windows enumerate")
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|window| window.title.as_deref() == Some(probe.title.as_str()));
    let rules = tempfile::tempdir().unwrap();
    let admitted = target
        .as_ref()
        .map(|target| support::admit(backend, target, rules.path()));
    let outcome = admitted.map(|admitted| {
        admitted.and_then(|(mut host, session)| {
            support::act(
                &mut host,
                &session,
                ComputerUseAction::Type {
                    text: "cu-lock".to_owned(),
                },
            )
        })
    });
    // SAFETY: GetForegroundWindow returns an opaque borrowed HWND and accepts no caller pointers.
    let foreground_after = unsafe { GetForegroundWindow() };
    let typed = wait_for(Duration::from_secs(3), || received_text() == "cu-lock");
    let received = received_text();
    if let Some(stdin) = helper.stdin.as_mut() {
        let _ = writeln!(stdin, "DONE");
    }
    let _ = helper.wait();
    if !previous.is_invalid() {
        bring_window_to_front(previous);
    }
    eprintln!(
        "helper: {ready}; old plain request took the foreground: {plain_took_foreground}; \
         host act: {:?}; probe in front after act: {}; received {received:?}",
        outcome.as_ref().map(|result| result
            .as_ref()
            .map(|_| "ok")
            .map_err(|error| error.message.clone())),
        foreground_after == probe.handle(),
    );
    assert!(
        ready.ends_with("true"),
        "the helper could not lock the foreground ({ready:?}), so this machine cannot show the refusal"
    );
    assert!(
        !plain_took_foreground,
        "with the foreground locked by another process, the old plain request must be refused"
    );
    outcome
        .expect("the host sees the probe window")
        .expect("the host's handoff brings its approved window to the front and types");
    assert_eq!(foreground_after, probe.handle());
    assert!(
        typed,
        "the probe must receive exactly the typed marker, received {received:?}"
    );
}

#[test]
fn accessibility_boxes_are_in_screenshot_pixels_not_screen_pixels() {
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if support::ran_in_own_process("accessibility_boxes_are_in_screenshot_pixels_not_screen_pixels")
    {
        return;
    }
    let probe = ProbeWindow::open(360, 300);
    let mut backend = WindowsBackend::new().expect("the Windows backend initializes");
    let target = backend
        .list_apps()
        .unwrap()
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|window| window.title.as_deref() == Some(probe.title.as_str()))
        .expect("the host sees the probe window");
    let rules = tempfile::tempdir().unwrap();
    let (mut host, session) =
        support::admit(backend, &target, rules.path()).expect("the host admits the probe window");
    let observation = host.observe(&session.id).expect("the probe is observed");
    let screenshot = observation.screenshot.expect("a screenshot");
    let tree = observation
        .accessibility
        .expect("an accessibility tree")
        .tree;
    let root = tree.lines().next().expect("the tree has a root line");
    let boxed = root
        .split(" box=")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .expect("the root line carries a box");
    let values = boxed
        .split(',')
        .map(|value| value.parse::<i64>().unwrap())
        .collect::<Vec<_>>();
    let slack = 24;
    // In screen pixels the box would start near (360, 300), where the window
    // sits. In screenshot pixels it starts near the image's own corner.
    assert!(
        values[0].abs() <= slack && values[1].abs() <= slack,
        "root box {boxed} is not anchored at the screenshot's corner"
    );
    assert!(
        (values[2] - i64::from(screenshot.width)).abs() <= slack
            && (values[3] - i64::from(screenshot.height)).abs() <= slack,
        "root box {boxed} does not span the {}x{} screenshot",
        screenshot.width,
        screenshot.height
    );
    assert!(
        root.contains("[index=1]"),
        "the root keeps the index computer_invoke accepts"
    );
}

#[test]
fn a_large_window_is_shrunk_for_the_model_and_its_boxes_follow_the_same_scale() {
    // CU-6 on a real capture. The probe is larger than the model's image
    // budget (1.15 megapixels) and sits mostly past the right edge of the
    // desktop, so it barely shows while the test runs; the capture API still
    // returns the whole window.
    use codevalanche_computer_use_host::model_screenshot_size;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    };
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if support::ran_in_own_process(
        "a_large_window_is_shrunk_for_the_model_and_its_boxes_follow_the_same_scale",
    ) {
        return;
    }
    let right_edge =
        // SAFETY: Both metrics use documented scalar indices and GetSystemMetrics takes no borrowed buffers.
        unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let probe = ProbeWindow::open_sized(right_edge - 120, 40, 1800, 1000);
    let mut backend = WindowsBackend::new().expect("the Windows backend initializes");
    let target = backend
        .list_apps()
        .unwrap()
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|window| window.title.as_deref() == Some(probe.title.as_str()))
        .expect("the host sees the probe window");
    let rules = tempfile::tempdir().unwrap();
    let (mut host, session) =
        support::admit(backend, &target, rules.path()).expect("the host admits the probe window");
    let observation = host.observe(&session.id).expect("the probe is observed");
    let screenshot = observation.screenshot.expect("a screenshot");
    let (bounds_width, bounds_height) = (
        target.bounds.width.round() as u32,
        target.bounds.height.round() as u32,
    );
    assert!(
        u64::from(bounds_width) * u64::from(bounds_height) > 1_150_000,
        "the probe must be larger than the model budget to test the shrink ({bounds_width}x{bounds_height})"
    );
    let (expected_width, expected_height) = model_screenshot_size(bounds_width, bounds_height);
    assert!(
        screenshot.width.abs_diff(expected_width) <= 1
            && screenshot.height.abs_diff(expected_height) <= 1,
        "screenshot {}x{} is not the model size {}x{} of the {}x{} window",
        screenshot.width,
        screenshot.height,
        expected_width,
        expected_height,
        bounds_width,
        bounds_height
    );
    assert!(u64::from(screenshot.width) * u64::from(screenshot.height) <= 1_150_000);
    let png = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        &screenshot.data_base64,
    )
    .unwrap();
    // The PNG header carries the real pixel size: what the model receives.
    let png_width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let png_height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    assert_eq!(
        (png_width, png_height),
        (screenshot.width, screenshot.height)
    );

    // The root element's box is in the shrunk screenshot's pixels too.
    let tree = observation
        .accessibility
        .expect("an accessibility tree")
        .tree;
    let root = tree.lines().next().expect("a root line");
    let boxed = root
        .split(" box=")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .expect("a box");
    let values = boxed
        .split(',')
        .map(|value| value.parse::<i64>().unwrap())
        .collect::<Vec<_>>();
    let slack = 16;
    assert!(
        values[0].abs() <= slack && values[1].abs() <= slack,
        "root box {boxed}"
    );
    assert!(
        (values[2] - i64::from(screenshot.width)).abs() <= slack
            && (values[3] - i64::from(screenshot.height)).abs() <= slack,
        "root box {boxed} does not span the {}x{} screenshot",
        screenshot.width,
        screenshot.height
    );
}
