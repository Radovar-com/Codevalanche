#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(not(windows))]
fn main() {
    eprintln!("Use macos/ComputerUseFixture.swift on macOS.");
}

#[cfg(windows)]
mod windows_fixture {
    use std::fs::OpenOptions;
    use std::io::Write;

    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, UpdateWindow, PAINTSTRUCT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, LoadCursorW, MessageBoxW,
        PostQuitMessage, RegisterClassW, ShowWindow, TranslateMessage, CS_HREDRAW, CS_VREDRAW,
        CW_USEDEFAULT, HMENU, IDC_ARROW, MB_OK, MSG, SW_SHOW, WINDOW_EX_STYLE, WM_COMMAND,
        WM_CREATE, WM_DESTROY, WM_PAINT, WNDCLASSW, WS_BORDER, WS_CHILD, WS_OVERLAPPEDWINDOW,
        WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
    };

    const ID_PRIMARY: usize = 1001;
    const ID_MODAL: usize = 1002;
    const ID_INPUT: usize = 1003;
    const ID_SCROLL: usize = 1004;

    pub fn run() {
        unsafe {
            let module = GetModuleHandleW(None).expect("module");
            let instance = HINSTANCE(module.0);
            let class_name = w!("CodevalancheComputerUseFixtureClass");
            let class = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                hbrBackground: CreateSolidBrush(COLORREF(0x00201A14)),
                lpszClassName: class_name,
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&class), 0);
            let window = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                class_name,
                w!("Codevalanche Computer Use Fixture"),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                760,
                560,
                None,
                None,
                Some(instance),
                None,
            )
            .expect("window");
            let _ = ShowWindow(window, SW_SHOW);
            let _ = UpdateWindow(window);
            if let Ok(path) = std::env::var("CODEVALANCHE_COMPUTER_USE_FIXTURE_READY") {
                let _ = std::fs::write(path, format!("{}\n", window.0 as usize));
            }
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }

    unsafe extern "system" fn window_proc(
        window: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_CREATE => {
                create_control(
                    w!("BUTTON"),
                    w!("Primary action"),
                    24,
                    30,
                    190,
                    42,
                    ID_PRIMARY,
                    window,
                );
                create_control(
                    w!("BUTTON"),
                    w!("Open modal"),
                    230,
                    30,
                    150,
                    42,
                    ID_MODAL,
                    window,
                );
                create_control(
                    w!("EDIT"),
                    w!("fixture-input"),
                    24,
                    92,
                    356,
                    38,
                    ID_INPUT,
                    window,
                );
                create_control(
                    w!("LISTBOX"),
                    w!("Scroll region: red green blue amber violet cyan"),
                    24,
                    150,
                    356,
                    230,
                    ID_SCROLL,
                    window,
                );
                log("ready");
                LRESULT(0)
            }
            WM_COMMAND => {
                let id = wparam.0 & 0xffff;
                if id == ID_PRIMARY {
                    log("primary_clicked");
                } else if id == ID_MODAL {
                    log("modal_opened");
                    let _ = MessageBoxW(
                        Some(window),
                        w!("Deterministic modal"),
                        w!("Fixture modal"),
                        MB_OK,
                    );
                } else if id == ID_INPUT {
                    log("input_changed");
                }
                LRESULT(0)
            }
            WM_PAINT => {
                let mut paint = PAINTSTRUCT::default();
                let dc = BeginPaint(window, &mut paint);
                for (left, top, right, bottom, color) in [
                    (420, 30, 710, 135, 0x00204ED8),
                    (420, 155, 710, 260, 0x0046A35A),
                    (420, 280, 710, 385, 0x00C87832),
                ] {
                    let brush = CreateSolidBrush(COLORREF(color));
                    let rect = windows::Win32::Foundation::RECT {
                        left,
                        top,
                        right,
                        bottom,
                    };
                    FillRect(dc, &rect, brush);
                    let _ = DeleteObject(brush.into());
                }
                let _ = EndPaint(window, &paint);
                LRESULT(0)
            }
            WM_DESTROY => {
                log("closed");
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(window, message, wparam, lparam),
        }
    }

    unsafe fn create_control(
        class: PCWSTR,
        text: PCWSTR,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        id: usize,
        parent: HWND,
    ) {
        let _ = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            text,
            WS_CHILD
                | WS_VISIBLE
                | WS_TABSTOP
                | WS_BORDER
                | if id == ID_SCROLL {
                    WS_VSCROLL
                } else {
                    Default::default()
                },
            x,
            y,
            width,
            height,
            Some(parent),
            Some(HMENU(id as *mut _)),
            None,
            None,
        );
    }

    fn log(event: &str) {
        let Ok(path) = std::env::var("CODEVALANCHE_COMPUTER_USE_FIXTURE_LOG") else {
            return;
        };
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{{\"event\":\"{event}\"}}");
        }
    }
}

#[cfg(windows)]
fn main() {
    windows_fixture::run();
}
