use super::*;

pub(super) fn send_click(
    screen_x: i32,
    screen_y: i32,
    button: MouseButton,
    count: u8,
) -> Result<(), ComputerUseError> {
    let mut inputs = vec![mouse_move_input(screen_x, screen_y)?];
    for _ in 0..count {
        inputs.push(mouse_button_input(button, true));
        inputs.push(mouse_button_input(button, false));
    }
    send_inputs(&inputs)
}

pub(super) fn send_drag(hwnd: HWND, start: (i32, i32), end: (i32, i32)) -> Result<(), ComputerUseError> {
    // Explorer starts its drop loop only after the pointer crosses the drag
    // threshold. Give it a distinct move while the button is still down.
    let middle = (start.0.midpoint(end.0), start.1.midpoint(end.1));
    ensure_pointer_target(hwnd, middle)?;
    let unmerged_move = |point: (i32, i32)| -> Result<INPUT, ComputerUseError> {
        let mut input = mouse_move_input(point.0, point.1)?;
        // SAFETY: mouse_move_input always initializes the mouse union member.
        unsafe {
            input.Anonymous.mi.dwFlags |= windows::Win32::UI::Input::KeyboardAndMouse::MOUSEEVENTF_MOVE_NOCOALESCE;
        }
        Ok(input)
    };
    let inputs = [
        mouse_move_input(start.0, start.1)?,
        mouse_button_input(MouseButton::Left, true),
        unmerged_move(middle)?,
        unmerged_move(end)?,
        mouse_button_input(MouseButton::Left, false),
    ];
    send_inputs(&inputs)
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "Wheel deltas are clamped to +/-1200 and deliberately rounded to integral Win32 wheel units."
)]
pub(super) fn send_scroll(
    screen_x: i32,
    screen_y: i32,
    delta_x: f64,
    delta_y: f64,
) -> Result<(), ComputerUseError> {
    let mut inputs = vec![mouse_move_input(screen_x, screen_y)?];
    if delta_y != 0.0 {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    mouseData: (delta_y.clamp(-1200.0, 1200.0).round() as i32) as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    ..Default::default()
                },
            },
        });
    }
    if delta_x != 0.0 {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    mouseData: (delta_x.clamp(-1200.0, 1200.0).round() as i32) as u32,
                    dwFlags: MOUSEEVENTF_HWHEEL,
                    ..Default::default()
                },
            },
        });
    }
    send_inputs(&inputs)
}

pub(super) fn mouse_move_input(screen_x: i32, screen_y: i32) -> Result<INPUT, ComputerUseError> {
    // SAFETY: GetSystemMetrics takes documented scalar indices and no caller buffers; the dimensions are checked before normalization.
    unsafe {
        let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        let (dx, dy) = crate::windows_coordinates::absolute_mouse_coordinates(
            screen_x, screen_y, left, top, width, height,
        )?;
        Ok(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    ..Default::default()
                },
            },
        })
    }
}

pub(super) fn mouse_button_input(button: MouseButton, down: bool) -> INPUT {
    let flags = match (button, down) {
        (MouseButton::Left, true) => MOUSEEVENTF_LEFTDOWN,
        (MouseButton::Left, false) => MOUSEEVENTF_LEFTUP,
        (MouseButton::Right, true) => MOUSEEVENTF_RIGHTDOWN,
        (MouseButton::Right, false) => MOUSEEVENTF_RIGHTUP,
        (MouseButton::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
        (MouseButton::Middle, false) => MOUSEEVENTF_MIDDLEUP,
    };
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

// The safe way to add lines to Notepad: one typed line per call, then a real
// Enter as that call's last step (the chain rule allows Enter only last).
const NOTEPAD_ADD_LINES: &str = "To add lines, type one line per call with then=[{keys:[\"Enter\"]}] after it.";

pub(super) fn is_notepad(app: &std::path::Path) -> bool {
    app.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("notepad.exe"))
}

// Notepad RichEdit ignores line breaks delivered as Unicode key packets.
// A real Enter could submit a form. Replacing the whole editor through UIA
// also requires a separate, explicit field operation with a fresh target.
pub(super) fn check_typed_line_breaks(app: &std::path::Path, text: &str) -> Result<(), ComputerUseError> {
    if text.contains(['\n', '\r']) && is_notepad(app) {
        return Err(invalid_input(format!(
            "Notepad can drop typed line breaks. No text typed by this step. Observe again. {NOTEPAD_ADD_LINES} computer_set_value replaces the whole document: use it only for an authorized full replacement that keeps the existing text.",
        )));
    }
    Ok(())
}

// Audit 1.1.85.2 #5: Set on the Notepad editor replaces the whole document,
// and unsaved text has no other copy. A new value must keep the current text
// (line endings aside); an empty document can take any value.
pub(super) fn check_notepad_replacement(
    app: &std::path::Path,
    document: bool,
    current: &str,
    value: &str,
) -> Result<(), ComputerUseError> {
    let lines = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    let current = lines(current);
    let kept = current.trim_end();
    if !is_notepad(app) || !(document || current.contains('\n')) || kept.is_empty() {
        return Ok(());
    }
    if lines(value).contains(kept) {
        return Ok(());
    }
    Err(invalid_input(format!(
        "Notepad already holds text that this value would erase. Nothing was changed. Observe again. {NOTEPAD_ADD_LINES} A computer_set_value on this document must contain its current text.",
    )))
}

pub(super) fn send_unicode_text(text: &str) -> Result<(), ComputerUseError> {
    send_inputs(&unicode_input_events(text))
}

pub(super) fn unicode_input_events(text: &str) -> Vec<INPUT> {
    let mut inputs = Vec::with_capacity(text.encode_utf16().count() * 2);
    for unit in text.encode_utf16() {
        inputs.push(keyboard_input(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE));
        inputs.push(keyboard_input(
            VIRTUAL_KEY(0),
            unit,
            KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
        ));
    }
    inputs
}

pub(super) fn send_key_chord(keys: &[crate::input::ParsedKey]) -> Result<(), ComputerUseError> {
    send_inputs(&key_chord_input_events(keys))
}

pub(super) fn key_chord_input_events(keys: &[crate::input::ParsedKey]) -> Vec<INPUT> {
    crate::input::physical_key_events(keys)
        .into_iter()
        .map(|event| {
            keyboard_input(
                VIRTUAL_KEY(event.code),
                0,
                windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS(event.flags()),
            )
        })
        .collect()
}

pub(super) fn keyboard_input(
    virtual_key: VIRTUAL_KEY,
    scan: u16,
    flags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS,
) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: virtual_key,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

pub(super) fn target_keyboard_layout(native: &NativeWindow) -> Result<(u32, HKL), ComputerUseError> {
    // SAFETY: The verified HWND is passed as an opaque USER32 identifier; no PID output pointer is requested.
    let thread_id = unsafe { GetWindowThreadProcessId(native.hwnd, None) };
    if thread_id == 0 {
        return Err(target_changed());
    }
    // SAFETY: The thread ID comes from GetWindowThreadProcessId; GetKeyboardLayout returns a borrowed HKL and retains no pointers.
    let layout = unsafe { GetKeyboardLayout(thread_id) };
    Ok((thread_id, layout))
}

pub(super) fn prepare_windows_key_chord(
    keys: &[String],
    layout: HKL,
) -> Result<Vec<crate::input::ParsedKey>, ComputerUseError> {
    prepare_windows_key_chord_with(keys, |character| {
        // SAFETY: The parser supplies ASCII punctuation, which fits in one UTF-16 unit, and the HKL is a borrowed keyboard layout returned by USER32.
        let unit = u16::try_from(u32::from(character)).ok()?;
        let translated = unsafe { VkKeyScanExW(unit, layout) };
        if translated == -1 {
            return None;
        }
        let [code, modifiers] = translated.to_le_bytes();
        Some(crate::input::LayoutKey {
            code: u16::from(code),
            modifiers,
        })
    })
}
pub(super) fn prepare_windows_key_chord_with(
    keys: &[String],
    resolve: impl Fn(char) -> Option<crate::input::LayoutKey>,
) -> Result<Vec<crate::input::ParsedKey>, ComputerUseError> {
    let keys = crate::input::parse_windows_chord_with_physical_locations(keys, resolve)?;
    // PrintScreen (with any modifier) copies the whole screen, Denied windows
    // included, to the clipboard: the capture filter never sees it.
    if keys.iter().any(|key| key.code == 0x2c) {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetDenied,
            "Print Screen captures the whole screen, including windows Computer Use may not see; it is never sent.",
            false,
        ));
    }
    Ok(keys)
}
