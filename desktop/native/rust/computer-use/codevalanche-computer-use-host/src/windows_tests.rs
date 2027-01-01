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
use super::*;
use crate::screenshot_pixels::downscale_rgba;

#[test]
fn v202_consumer_preserves_named_vk_e0_in_down_and_up_events() {
    for (name, vk, extended) in [
        ("Enter", 0x0d, false),
        ("KP_Enter", 0x0d, true),
        ("Insert", 0x2d, true),
        ("KP_Delete", 0x2e, false),
        ("Delete", 0x2e, true),
        ("Menu", 0x5d, true),
        ("Apps", 0x5d, true),
        ("KP_Divide", 0x6f, true),
    ] {
        let parsed =
            crate::input::parse_windows_chord_with_physical_locations(&[name.into()], |_| None)
                .unwrap();
        let events = key_chord_input_events(&parsed);
        assert_eq!(events.len(), 2);
        // SAFETY: The test event discriminant selects the matching initialized INPUT union member before reading it.
        unsafe {
            for (index, event) in events.iter().enumerate() {
                assert_eq!(event.Anonymous.ki.wVk.0, vk, "{name}");
                assert_eq!(
                    event.Anonymous.ki.dwFlags.contains(
                        windows::Win32::UI::Input::KeyboardAndMouse::KEYEVENTF_EXTENDEDKEY
                    ),
                    extended,
                    "{name}"
                );
                assert_eq!(
                    event.Anonymous.ki.dwFlags.contains(KEYEVENTF_KEYUP),
                    index == 1
                );
            }
        }
    }
}
#[test]
fn v202_actual_prepare_consumes_location_aware_named_keys_without_os_query() {
    for name in ["KP_Enter", "Menu", "Apps", "Insert"] {
        assert!(
            prepare_windows_key_chord(&[name.into()], HKL::default()).is_ok(),
            "{name}"
        );
    }
}
#[test]
fn v202_every_accepted_prefix_preserves_vk_e0_and_cleanup_order() {
    let keys = crate::input::parse_windows_key_sequence(
        &["Enter".into(), "KP_Enter".into(), "KP_Divide".into()],
        |_| None,
    )
    .unwrap();
    let events = key_chord_input_events(&keys);
    let transitions: Vec<_> = events
        .iter()
        .map(|event| input_transition(event).unwrap())
        .collect();
    assert_eq!(
        transitions,
        [
            InputTransition::Down(InputCode::Key(0x0d)),
            InputTransition::Down(InputCode::ExtendedKey(0x0d)),
            InputTransition::Down(InputCode::ExtendedKey(0x6f)),
            InputTransition::Up(InputCode::ExtendedKey(0x6f)),
            InputTransition::Up(InputCode::ExtendedKey(0x0d)),
            InputTransition::Up(InputCode::Key(0x0d))
        ]
    );
    for accepted in 0..=events.len() {
        let mut ledger = InputOwnership::default();
        let result = send_inputs_with(
            &mut ledger,
            &events,
            |_| false,
            |_| false,
            |_| accepted as u32,
        );
        assert_eq!(result.is_ok(), accepted == events.len());
        let held = ledger.cleanup_plan(|_| false);
        let cleanup: Vec<_> = held.iter().copied().map(release_event).collect();
        let ups: Vec<_> = cleanup
            .iter()
            .map(|event| input_transition(event).unwrap())
            .collect();
        assert_eq!(
            ups,
            held.iter()
                .copied()
                .map(InputTransition::Up)
                .collect::<Vec<_>>()
        );
        send_inputs_with(
            &mut ledger,
            &cleanup,
            |_| false,
            |_| false,
            |events| events.len() as u32,
        )
        .unwrap();
        assert_eq!(ledger.pending_count(), 0, "prefix={accepted}");
    }
}
#[test]
fn v202_main_enter_up_does_not_erase_keypad_ownership() {
    let mut ledger = InputOwnership::default();
    ledger.record_accepted(
        &[
            InputTransition::Down(InputCode::Key(0x0d)),
            InputTransition::Down(InputCode::ExtendedKey(0x0d)),
            InputTransition::Up(InputCode::Key(0x0d)),
        ],
        3,
        |_| false,
    );
    assert_eq!(
        ledger.cleanup_plan(|_| false),
        [InputCode::ExtendedKey(0x0d)]
    );
    let release = release_event(InputCode::ExtendedKey(0x0d));
    assert_eq!(
        input_transition(&release).unwrap(),
        InputTransition::Up(InputCode::ExtendedKey(0x0d))
    );
    assert!(ledger
        .cleanup_plan(|code| code == InputCode::ExtendedKey(0x0d))
        .is_empty());
    assert_eq!(ledger.pending_count(), 1);
    ledger.record_accepted(
        &[InputTransition::Up(InputCode::ExtendedKey(0x0d))],
        0,
        |_| false,
    );
    assert_eq!(ledger.pending_count(), 1);
}
#[test]
fn v202_real_prepare_refuses_invalid_layout_results_and_secure_chords() {
    for token in [".", "_", "@", "/", "+", "Ctrl++", "Ctrl+-"] {
        assert!(prepare_windows_key_chord_with(&[token.into()], |_| None).is_err());
        for code in [0, 0xff, 0x5b, 0x5c, 0x5d, 0x5f, 0x70, 0x2e, 0x11] {
            assert!(prepare_windows_key_chord_with(&[token.into()], |_| Some(
                crate::input::LayoutKey { code, modifiers: 0 }
            ))
            .is_err());
        }
    }
    for name in [
        "Win",
        "Sleep",
        "Ctrl+Alt+Delete",
        "Ctrl+Alt+KP_Delete",
        "Ctrl+Alt+KP_Decimal",
    ] {
        assert!(prepare_windows_key_chord_with(&[name.into()], |_| None).is_err());
    }
    for name in ["Menu", "Apps", "F5", "Alt+F4", "Ctrl+plus", "Ctrl+minus"] {
        assert!(prepare_windows_key_chord_with(&[name.into()], |_| None).is_ok());
    }
    let valid = prepare_windows_key_chord_with(&["Ctrl+-".into()], |_| {
        Some(crate::input::LayoutKey {
            code: 0xbf,
            modifiers: 4,
        })
    })
    .unwrap();
    assert_eq!(
        valid.iter().map(|key| key.code).collect::<Vec<_>>(),
        [0x11, 0x12, 0xbf]
    );
}

/// Security audit 7 Nov 2026: Computer Use only ever sees the approved
/// window. PrintScreen (alone or with a modifier) copies the whole desktop,
/// denied apps included, to the clipboard, where Ctrl+V into an approved app
/// shows it to the model.
#[test]
fn whole_screen_capture_keys_are_refused() {
    for name in ["PrintScreen", "PrtSc", "Snapshot", "Alt+PrintScreen", "Ctrl+PrintScreen", "Shift+PrtSc"] {
        let refused = prepare_windows_key_chord_with(&[name.into()], |_| None);
        assert!(
            refused.as_ref().is_err_and(|error| error.code == ComputerUseErrorCode::TargetDenied),
            "{name}: {refused:?}"
        );
    }
    assert!(prepare_windows_key_chord_with(&["Insert".into()], |_| None).is_ok());
}

#[test]
fn priority_control_cleanup_does_not_wait_for_a_blocked_sendinput_ledger() {
    let ledger = Mutex::new(InputOwnership::default());
    let held = ledger.lock().unwrap();
    assert_eq!(
        try_cleanup_owned_with(
            &ledger,
            |_| false,
            |_| false,
            |_| panic!("no SDK while worker owns ledger")
        ),
        OwnedInputCleanup::Pending
    );
    drop(held);
    assert_eq!(
        try_cleanup_owned_with(
            &ledger,
            |_| false,
            |_| false,
            |_| panic!("empty owned ledger emits nothing")
        ),
        OwnedInputCleanup::Complete
    );
}
#[test]
fn priority_control_cleanup_uses_owned_prefix_and_preserves_human_ctrl() {
    let mut owned = InputOwnership::default();
    owned.record_accepted(
        &[
            InputTransition::Down(InputCode::Button(1)),
            InputTransition::Down(InputCode::Key(0x11)),
        ],
        2,
        |_| false,
    );
    let ledger = Mutex::new(owned);
    let first = try_cleanup_owned_with(
        &ledger,
        |code| code == InputCode::Key(0x11),
        |_| false,
        |events| {
            assert_eq!(events.len(), 1);
            assert_eq!(
                input_transition(&events[0]).unwrap(),
                InputTransition::Up(InputCode::Button(1))
            );
            1
        },
    );
    assert_eq!(first, OwnedInputCleanup::Pending);
    assert_eq!(ledger.lock().unwrap().pending_count(), 1);
    let rejected = try_cleanup_owned_with(&ledger, |_| false, |_| false, |_| 0);
    assert_eq!(rejected, OwnedInputCleanup::Pending);
    assert_eq!(
        try_cleanup_owned_with(
            &ledger,
            |_| false,
            |_| false,
            |events| {
                assert_eq!(
                    input_transition(&events[0]).unwrap(),
                    InputTransition::Up(InputCode::Key(0x11))
                );
                1
            }
        ),
        OwnedInputCleanup::Complete
    );
}

#[test]
fn owned_input_empty_cleanup_never_releases_a_human_button() {
    assert!(
        release_input_events().is_empty(),
        "without an accepted agent down, cleanup must emit no up"
    );
}

#[test]
fn owned_input_production_send_keeps_partial_ctrl_down_and_only_releases_its_own_key() {
    let mut ledger = InputOwnership::default();
    let events = [
        keyboard_input(VIRTUAL_KEY(0x11), 0, Default::default()),
        keyboard_input(VIRTUAL_KEY(0x41), 0, Default::default()),
        keyboard_input(VIRTUAL_KEY(0x41), 0, KEYEVENTF_KEYUP),
        keyboard_input(VIRTUAL_KEY(0x11), 0, KEYEVENTF_KEYUP),
    ];
    assert!(send_inputs_with(&mut ledger, &events, |_| false, |_| false, |_| 1).is_err());
    assert!(ledger
        .cleanup_plan(|_| false)
        .contains(&InputCode::Key(0x11)));
    let cleanup: Vec<_> = ledger
        .cleanup_plan(|_| false)
        .into_iter()
        .map(release_event)
        .collect();
    assert_eq!(cleanup.len(), 1);
    assert_eq!(
        input_transition(&cleanup[0]).unwrap(),
        InputTransition::Up(InputCode::Key(0x11))
    );
    send_inputs_with(&mut ledger, &cleanup, |_| false, |_| false, |_| 1).unwrap();
    assert_eq!(ledger.pending_count(), 0);
}

#[test]
fn owned_input_preheld_human_key_never_reaches_sendinput_or_cleanup() {
    let mut ledger = InputOwnership::default();
    let result = send_inputs_with(
        &mut ledger,
        &[keyboard_input(VIRTUAL_KEY(0x11), 0, Default::default())],
        |_| true,
        |_| false,
        |_| panic!("human conflict must fail before SDK dispatch"),
    );
    assert!(result.is_err());
    assert!(ledger.cleanup_plan(|_| false).is_empty());
}

#[test]
fn owned_input_unicode_production_events_preserve_diacritics_and_surrogate_pairs() {
    let events = unicode_input_events("ă🙂");
    let transitions: Vec<_> = events
        .iter()
        .map(|input| input_transition(input).unwrap())
        .collect();
    assert_eq!(
        transitions,
        [
            InputTransition::Down(InputCode::Unicode(0x0103)),
            InputTransition::Up(InputCode::Unicode(0x0103)),
            InputTransition::Down(InputCode::Unicode(0xd83d)),
            InputTransition::Up(InputCode::Unicode(0xd83d)),
            InputTransition::Down(InputCode::Unicode(0xde42)),
            InputTransition::Up(InputCode::Unicode(0xde42))
        ]
    );
    let mut ledger = InputOwnership::default();
    assert!(send_inputs_with(&mut ledger, &events, |_| false, |_| false, |_| 3).is_err());
    let cleanup: Vec<_> = ledger
        .cleanup_plan(|_| false)
        .into_iter()
        .map(release_event)
        .collect();
    assert_eq!(cleanup.len(), 1);
    assert_eq!(
        input_transition(&cleanup[0]).unwrap(),
        InputTransition::Up(InputCode::Unicode(0xd83d))
    );
    send_inputs_with(&mut ledger, &cleanup, |_| false, |_| false, |_| 1).unwrap();
    assert_eq!(ledger.pending_count(), 0);
}

#[test]
fn owned_input_interrupted_drag_releases_only_its_button_without_pointer_movement() {
    let movement = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 30,
                dy: 40,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                ..Default::default()
            },
        },
    };
    let events = [
        movement,
        mouse_button_input(MouseButton::Left, true),
        movement,
        mouse_button_input(MouseButton::Left, false),
    ];
    let mut ledger = InputOwnership::default();
    assert!(send_inputs_with(&mut ledger, &events, |_| false, |_| false, |_| 2).is_err());
    let cleanup: Vec<_> = ledger
        .cleanup_plan(|_| false)
        .into_iter()
        .map(release_event)
        .collect();
    assert_eq!(cleanup.len(), 1);
    assert_eq!(
        input_transition(&cleanup[0]).unwrap(),
        InputTransition::Up(InputCode::Button(1))
    );
    // SAFETY: cleanup is constructed as a mouse INPUT with its mi member initialized; this assertion reads that matching union member.
    assert!(!unsafe { cleanup[0].Anonymous.mi.dwFlags }.contains(MOUSEEVENTF_MOVE));
    send_inputs_with(&mut ledger, &cleanup, |_| false, |_| false, |_| 1).unwrap();
    assert_eq!(ledger.pending_count(), 0);
}

#[test]
fn key_punctuation_cannot_become_windows_sleep_or_delete() {
    for byte in (b'!'..=b'~').filter(u8::is_ascii_punctuation) {
        let raw = char::from(byte).to_string();
        // SAFETY: Thread ID zero requests the test thread keyboard layout; the borrowed layout is passed only to the synchronous key translation.
        match prepare_windows_key_chord(&[raw.clone()], unsafe { GetKeyboardLayout(0) }) {
            Ok(keys) => assert!(
                keys.iter()
                    .all(|key| ![0x5b, 0x5c, 0x5d, 0x5f, 0x2e].contains(&key.code)),
                "punctuation {raw:?} became a system key: {keys:?}"
            ),
            Err(error) => assert_eq!(error.code, ComputerUseErrorCode::RequestInvalid),
        }
    }
}

#[test]
fn key_policy_refuses_unknown_keys_before_foreground() {
    for chord in ["ctrl+not-a-key", "ctrl++a", "unknown"] {
        assert!(
            validate_windows_key_chord(chord).is_err(),
            "unsupported chord {chord:?} passed pre-foreground policy"
        );
    }
}

#[test]
fn app_categories_get_their_tiers() {
    for (exe, tier) in [
        ("Notepad.exe", ControlTier::Full),
        ("cu-native-fixture.exe", ControlTier::Full),
        // CU3-26n: browsers, terminals and editors are ordinary apps.
        ("chrome.exe", ControlTier::Full),
        ("msedge.exe", ControlTier::Full),
        ("firefox.exe", ControlTier::Full),
        ("WindowsTerminal.exe", ControlTier::Full),
        ("powershell.exe", ControlTier::Full),
        ("cmd.exe", ControlTier::Full),
        ("Code.exe", ControlTier::Full),
        ("idea64.exe", ControlTier::Full),
        ("explorer.exe", ControlTier::Full),
        ("Codevalanche.exe", ControlTier::Denied),
        // CU2-24n: other AI apps are ordinary apps; only Codevalanche is refused.
        ("claude.exe", ControlTier::Full),
        ("ChatGPT.exe", ControlTier::Full),
        ("Antigravity.exe", ControlTier::Full),
        ("1Password.exe", ControlTier::Denied),
        ("SystemSettings.exe", ControlTier::Denied),
        // CU-24n: the Store app inside an ApplicationFrameHost window.
        ("CalculatorApp.exe", ControlTier::Full),
        // Lot G — G3 (SEC-05): refused at launch, so never controlled either.
        ("regedit.exe", ControlTier::Denied),
        ("control.exe", ControlTier::Denied),
        ("SecHealthUI.exe", ControlTier::Denied),
    ] {
        assert_eq!(classify_application(exe), tier, "{exe}");
    }
}

#[test]
fn click_only_allows_left_clicks_scrolling_and_invoke_and_nothing_else() {
    let left = ComputerUseAction::Click {
        x: 1.0,
        y: 1.0,
        button: MouseButton::Left,
        count: 2,
    };
    let right = ComputerUseAction::Click {
        x: 1.0,
        y: 1.0,
        button: MouseButton::Right,
        count: 1,
    };
    let scroll = ComputerUseAction::Scroll {
        x: 1.0,
        y: 1.0,
        delta_x: 0.0,
        delta_y: -120.0,
    };
    let drag = ComputerUseAction::Drag {
        from_x: 1.0,
        from_y: 1.0,
        to_x: 5.0,
        to_y: 5.0,
    };
    let typing = ComputerUseAction::Type {
        text: "x".to_owned(),
    };
    let keys = ComputerUseAction::Press {
        keys: vec!["enter".to_owned()],
    };
    let invoke = ComputerUseAction::Invoke { element_index: 1 };
    let set_value = ComputerUseAction::SetValue {
        element_index: 1,
        value: "x".to_owned(),
    };
    for allowed in [&left, &scroll, &invoke] {
        assert!(enforce_control_tier(ControlTier::ClickOnly, allowed).is_ok());
    }
    for refused in [&right, &drag, &typing, &keys, &set_value] {
        let error = enforce_control_tier(ControlTier::ClickOnly, refused).unwrap_err();
        assert_eq!(error.code, ComputerUseErrorCode::TargetDenied);
        assert!(error.message.contains("click-only"), "{}", error.message);
    }
    let error = enforce_control_tier(ControlTier::ViewOnly, &left).unwrap_err();
    assert!(error.message.contains("view-only"), "{}", error.message);
    for action in [&left, &typing, &drag] {
        assert!(enforce_control_tier(ControlTier::Full, action).is_ok());
    }
}

#[test]
fn a_large_window_is_shrunk_to_the_model_size_and_mapped_back_exactly() {
    assert_eq!(model_screenshot_size(800, 600), (800, 600));
    assert_eq!(model_screenshot_size(1, 1), (1, 1));
    for (width, height) in [
        (3840, 2160),
        (2560, 1600),
        (1920, 1080),
        (5120, 1440),
        (1000, 4000),
    ] {
        let (w, h) = model_screenshot_size(width, height);
        assert!(w <= MODEL_SCREENSHOT_MAX_EDGE && h <= MODEL_SCREENSHOT_MAX_EDGE);
        assert!(u64::from(w) * u64::from(h) <= MODEL_SCREENSHOT_MAX_PIXELS);
        let aspect_in = f64::from(width) / f64::from(height);
        let aspect_out = f64::from(w) / f64::from(h);
        assert!(
            (aspect_in - aspect_out).abs() / aspect_in < 0.01,
            "{width}x{height}"
        );
        // The corners of the shrunk screenshot land on the window's corners.
        let space = WindowCoordinateSpace {
            origin_x: 100.0,
            origin_y: 40.0,
            width: f64::from(width),
            height: f64::from(height),
            screenshot_width: w,
            screenshot_height: h,
        };
        assert_eq!(space.model_to_screen(0.0, 0.0).unwrap(), (100, 40));
        assert_eq!(
            space.model_to_screen(f64::from(w), f64::from(h)).unwrap(),
            (100 + width as i32, 40 + height as i32)
        );
        // And the inverse agrees with it.
        let (sx, sy) = space
            .model_to_screen(f64::from(w) / 2.0, f64::from(h) / 3.0)
            .unwrap();
        let (mx, my) = space.screen_to_model(f64::from(sx), f64::from(sy));
        assert!((mx as f64 - f64::from(w) / 2.0).abs() <= 1.0);
        assert!((my as f64 - f64::from(h) / 3.0).abs() <= 1.0);
    }
}

#[test]
fn the_box_filter_averages_the_pixels_it_covers() {
    // 4x2 source: left half black, right half white, full alpha.
    let mut source = Vec::new();
    for _row in 0..2 {
        for column in 0..4 {
            let value = if column < 2 { 0 } else { 255 };
            source.extend_from_slice(&[value, value, value, 255]);
        }
    }
    let scaled = downscale_rgba(&source, 4, 2, 2, 1).expect("valid packed frame");
    assert_eq!(scaled, vec![0, 0, 0, 255, 255, 255, 255, 255]);
    let odd = downscale_rgba(&source, 4, 2, 3, 1).expect("valid packed frame");
    assert_eq!(odd.len(), 3 * 4);
}

fn entry(name: &str) -> StartMenuApp {
    StartMenuApp {
        display_name: name.to_owned(),
        parsing_name: format!("id-{name}"),
    }
}

#[test]
fn opening_an_app_by_name_picks_one_entry_or_asks_for_the_exact_name() {
    let entries = [
        entry("Notepad"),
        entry("Notepad++"),
        entry("Paint"),
        entry("Paint 3D"),
        entry("Calculator"),
    ];
    assert_eq!(
        resolve_start_menu_app(&entries, "notepad")
            .unwrap()
            .display_name,
        "Notepad"
    );
    assert_eq!(
        resolve_start_menu_app(&entries, "calc")
            .unwrap()
            .display_name,
        "Calculator"
    );
    let ambiguous = resolve_start_menu_app(&entries, "pai").unwrap_err();
    assert!(
        ambiguous.message.contains("Paint, Paint 3D"),
        "{}",
        ambiguous.message
    );
    assert_eq!(
        resolve_start_menu_app(&entries, "photoshop")
            .unwrap_err()
            .code,
        ComputerUseErrorCode::TargetNotFound
    );
}

#[test]
fn apps_an_agent_may_never_open_are_refused_by_name() {
    for name in [
        "Registry Editor",
        "Settings",
        "Uninstall Foo",
        "Codevalanche",
        "Bitwarden",
    ] {
        assert!(is_blocked_launch_name(name), "{name}");
    }
    // CU3-26n: terminals, browsers and File Explorer open like any app.
    for name in [
        "Notepad", "Paint", "Calculator", "Excel", "Windows PowerShell", "Command Prompt", "Terminal",
        "File Explorer", "Google Chrome",
    ] {
        assert!(!is_blocked_launch_name(name), "{name}");
    }
}

#[test]
fn the_start_menu_list_is_readable() {
    // Read-only: lists the Start menu entries and launches nothing.
    let _backend = WindowsBackend::new().expect("COM and UI Automation initialize");
    let entries = list_start_menu_apps().expect("the Start menu app list is readable");
    assert!(!entries.is_empty(), "the Start menu lists at least one app");
    assert!(entries
        .iter()
        .all(|entry| !entry.display_name.is_empty() && !entry.parsing_name.is_empty()));
}

/// The host asks UI Automation from its one dispatch thread. Two tests that ask
/// at once get E_FAIL from Windows, so they take turns.
static UI_AUTOMATION: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn password_element_refuses_value_replacement_without_touching_its_text() {
    let _turn = UI_AUTOMATION.lock().unwrap_or_else(|p| p.into_inner());
    unsafe {
        use windows::core::w;
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::System::Threading::GetCurrentThreadId;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, GetWindowTextW, PostThreadMessageW,
            ES_PASSWORD, MSG, WINDOW_EX_STYLE, WINDOW_STYLE, WM_QUIT, WS_POPUP,
        };
        // UI Automation asks the window through its messages, so the window lives on a thread
        // of its own that reads them. A thread that asks about its own window cannot answer.
        let (ready, window) = std::sync::mpsc::channel();
        let owner = std::thread::spawn(move || {
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("EDIT"),
                w!("unchanged"),
                WS_POPUP | WINDOW_STYLE(ES_PASSWORD as u32),
                0,
                0,
                100,
                30,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            ready.send((hwnd.0 as isize, GetCurrentThreadId())).unwrap();
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).0 > 0 {
                DispatchMessageW(&message);
            }
            let _ = DestroyWindow(hwnd);
        });
        let (hwnd, owner_id) = window.recv().expect("the window opens");
        let hwnd = HWND(hwnd as *mut _);
        CoInitializeEx(None, COINIT_MULTITHREADED).ok().unwrap();
        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).unwrap();
        let element = automation.ElementFromHandle(hwnd).unwrap();
        assert!(element.CurrentIsPassword().unwrap().as_bool());
        let result = set_automation_element_value(&element, "must not be typed", || Ok(()));
        let mut text = [0u16; 40];
        let count = GetWindowTextW(hwnd, &mut text);
        assert_eq!(
            String::from_utf16_lossy(&text[..count as usize]),
            "unchanged"
        );
        drop(element);
        drop(automation);
        CoUninitialize();
        PostThreadMessageW(owner_id, WM_QUIT, WPARAM(0), LPARAM(0)).unwrap();
        owner.join().unwrap();
        assert_eq!(result.unwrap_err().code, ComputerUseErrorCode::TargetDenied);
    }
}

#[test]
fn a_pointer_action_refuses_an_overlay_owned_by_another_window() {
    unsafe {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GetClassNameW, WindowFromPoint, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
        };
        // Use hit-testable controls. WindowFromPoint can skip STATIC text,
        // which made even the unobstructed target fail the positive check. Both stay above
        // the other windows of the machine: the overlay, made later, is above the target.
        let target = CreateWindowExW(
            WS_EX_TOPMOST,
            w!("BUTTON"),
            w!("approved pointer fixture"),
            WS_POPUP | WS_VISIBLE,
            0,
            0,
            100,
            100,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let overlay = CreateWindowExW(
            WS_EX_TOPMOST,
            w!("BUTTON"),
            w!("unapproved overlay fixture"),
            WS_POPUP | WS_VISIBLE,
            0,
            0,
            100,
            100,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let overlay_hit = ensure_pointer_target(overlay, (50, 50));
        let rejected = ensure_pointer_target(target, (50, 50));
        let _ = DestroyWindow(overlay);
        let healthy = ensure_pointer_target(target, (50, 50));
        let mut class = [0u16; 64];
        let found = WindowFromPoint(windows::Win32::Foundation::POINT { x: 50, y: 50 });
        let count = GetClassNameW(found, &mut class);
        let found = String::from_utf16_lossy(&class[..count as usize]);
        let _ = DestroyWindow(target);
        assert!(overlay_hit.is_ok());
        assert_eq!(
            rejected.unwrap_err().code,
            ComputerUseErrorCode::TargetChanged
        );
        assert!(healthy.is_ok(), "a window of class {found:?} is above the target");
    }
}

/// CU-24n: a Store app's frame is recognised by its executable, whatever
/// folder or letter case Windows reports.
#[test]
fn a_store_app_frame_is_recognised_by_its_executable() {
    assert!(is_store_app_frame(std::path::Path::new(
        r"C:\Windows\System32\ApplicationFrameHost.exe"
    )));
    assert!(is_store_app_frame(std::path::Path::new(
        r"c:\windows\system32\applicationframehost.EXE"
    )));
    for path in [
        r"C:\Program Files\WindowsApps\Microsoft.WindowsCalculator\CalculatorApp.exe",
        r"C:\Windows\System32\notepad.exe",
    ] {
        assert!(!is_store_app_frame(std::path::Path::new(path)), "{path}");
    }
}

/// CU-24n: a window whose children all belong to its own process frames no
/// other app, so it is judged by its own executable (a frame without its
/// Store app stays Denied).
#[test]
fn a_window_with_only_its_own_children_frames_no_other_app() {
    unsafe {
        use windows::core::w;
        use windows::Win32::System::Threading::GetCurrentProcessId;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_CHILD, WS_POPUP, WS_VISIBLE,
        };
        let parent = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("STATIC"),
            w!("frame fixture"),
            WS_POPUP | WS_VISIBLE,
            // Beside the pointer fixtures, which another test shows in the corner at the same time.
            200,
            200,
            100,
            100,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let child = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("STATIC"),
            w!("own child fixture"),
            WS_CHILD | WS_VISIBLE,
            0,
            0,
            50,
            50,
            Some(parent),
            None,
            None,
            None,
        )
        .unwrap();
        let own = GetCurrentProcessId();
        assert_eq!(framed_process_id(parent, own), None);
        // The same walk reports a child as foreign when the frame is another process.
        assert_eq!(framed_process_id(parent, own.wrapping_add(1)), Some(own));
        let candidate = inspect_window(parent).expect("fixture window is inspectable");
        assert_eq!(candidate.content.process_id, own);
        assert_eq!(candidate.content.executable_path, candidate.executable_path);
        let _ = DestroyWindow(child);
        let _ = DestroyWindow(parent);
    }
}

/// CU-24n, on the real desktop: Calculator opens inside an
/// ApplicationFrameHost window and is listed as CalculatorApp.exe with the
/// Full tier, so an agent can click it. Opens Calculator for a moment and
/// closes only the Calculator windows it opened.
#[test]
#[ignore = "opens Calculator on the desktop; run once with --ignored before a build"]
fn calculator_in_its_store_frame_is_listed_as_calculator_with_full_control() {
    use windows::Win32::Foundation::WPARAM;
    use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
    let calculator_windows = || {
        let mut handles = Vec::<HWND>::new();
        unsafe {
            EnumWindows(
                Some(collect_visible_window),
                LPARAM((&mut handles as *mut Vec<HWND>) as isize),
            )
            .unwrap();
        }
        handles
            .into_iter()
            .filter_map(|hwnd| inspect_window(hwnd).map(|candidate| (hwnd, candidate)))
            .filter(|(_, candidate)| {
                candidate
                    .content
                    .executable_path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.eq_ignore_ascii_case("CalculatorApp.exe"))
            })
            .collect::<Vec<_>>()
    };
    let before: Vec<HWND> = calculator_windows().into_iter().map(|(hwnd, _)| hwnd).collect();
    std::process::Command::new("calc.exe").spawn().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let opened = loop {
        let found: Vec<_> = calculator_windows()
            .into_iter()
            .filter(|(hwnd, _)| !before.contains(hwnd))
            .collect();
        // The splash window can precede the actual Store frame. Wait for
        // the specific window under test, not the first matching process.
        if found.iter().any(|(_, candidate)| is_store_app_frame(&candidate.executable_path))
            || std::time::Instant::now() > deadline
        {
            break found;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    };
    let now = calculator_windows();
    // The bug: the frame Windows puts around Calculator was refused. It is
    // now read as CalculatorApp.exe, with the Full tier.
    assert!(
        opened.iter().any(|(_, candidate)| is_store_app_frame(&candidate.executable_path)),
        "no ApplicationFrameHost window was read as CalculatorApp.exe"
    );
    for (hwnd, candidate) in now {
        let name = candidate.content.executable_path.file_name().unwrap().to_str().unwrap().to_owned();
        assert_eq!(classify_application(&name), ControlTier::Full);
        if opened.iter().any(|(new, _)| *new == hwnd) && is_store_app_frame(&candidate.executable_path) {
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }
}

/// CU5-26n: in a web view (Codevalanche itself, WebView2 apps) the focused text
/// field belongs to a child process, so typing was refused with
/// `target_changed` while clicks worked. A field whose native window has the
/// approved window as its root counts as inside it; anything else is refused.
#[test]
fn typing_reaches_a_web_view_field_inside_the_approved_window_only() {
    // The app's own control: the window is never walked.
    assert!(keyboard_focus_is_inside_window(true, || panic!("not asked")));
    // A web view's child process, drawn inside the approved window.
    assert!(keyboard_focus_is_inside_window(false, || Some(true)));
    // Another window, or a focus whose window cannot be found.
    assert!(!keyboard_focus_is_inside_window(false, || Some(false)));
    assert!(!keyboard_focus_is_inside_window(false, || None));
}

/// The real path: a WebView2 field inside a live Codevalanche-like window is
/// found by walking up to its host control. Checked against the live desktop
/// only where one exists; the rule itself is pinned above.
#[test]
fn the_focused_root_window_of_the_desktop_focus_is_a_top_level_window() {
    let _turn = UI_AUTOMATION.lock().unwrap_or_else(|p| p.into_inner());
    // SAFETY: Initializing COM for this test thread; failure skips the check.
    if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
        return;
    }
    // SAFETY: Creating the UI Automation object on an initialized COM thread.
    let created: windows::core::Result<IUIAutomation> =
        unsafe { CoCreateInstance(&CUIAutomation, None::<&IUnknown>, CLSCTX_INPROC_SERVER) };
    let Ok(automation) = created else {
        return;
    };
    // SAFETY: The automation object is alive; a desktop without focus skips the check.
    let Ok(focused) = (unsafe { automation.GetFocusedElement() }) else {
        return;
    };
    if let Some(root) = focused_root_window(&automation, &focused) {
        use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GA_ROOT};
        // SAFETY: GetAncestor accepts a possibly stale HWND identifier.
        assert_eq!(unsafe { GetAncestor(root, GA_ROOT) }, root, "the walk ends at a top-level window");
    }
}

#[test]
fn notepad_multiline_type_cannot_report_success_with_flattened_lines() {
    let app = std::path::Path::new(r"C:\Windows\System32\Notepad.EXE");
    for separator in ["\r", "\n", "\r\n"] {
        let text = ["Alpha 123", "Beta 456", "Gamma 789"].join(separator);
        let failure = check_typed_line_breaks(app, &text).unwrap_err();
        assert_eq!(failure.code, ComputerUseErrorCode::RequestInvalid);
        assert!(failure.message.contains("computer_set_value"));
        assert!(failure.message.contains(r#"then=[{keys:["Enter"]}]"#));
        assert!(!failure.message.contains("Alpha"));
        assert!(check_typed_line_breaks(std::path::Path::new("other-notepad.exe"), &text).is_ok());
    }
    assert!(check_typed_line_breaks(app, "one line").is_ok());
    assert!(check_typed_line_breaks(app, r"literal \n").is_ok());
}

#[test]
fn notepad_set_value_cannot_erase_the_current_document() {
    let app = std::path::Path::new(r"C:\Windows\System32\Notepad.EXE");
    let current = "Alpha 123\r\nBeta 456\r\n";
    let failure = check_notepad_replacement(app, true, current, "Gamma 789").unwrap_err();
    assert_eq!(failure.code, ComputerUseErrorCode::RequestInvalid);
    assert!(failure.message.contains(r#"then=[{keys:["Enter"]}]"#));
    assert!(!failure.message.contains("Alpha"));
    // RichEdit's \r breaks and the model's \n breaks are the same lines.
    assert!(check_notepad_replacement(app, true, "Alpha 123\rBeta 456", "Alpha 123\nBeta 456\nGamma 789").is_ok());
    assert!(check_notepad_replacement(app, true, current, "Alpha 123\nBeta 456\nGamma 789").is_ok());
    assert!(check_notepad_replacement(app, true, current, "Beta 456").is_err());
    // An empty document, another app or a one-line field (Find) is unchanged.
    assert!(check_notepad_replacement(app, true, "", "Gamma 789").is_ok());
    assert!(check_notepad_replacement(app, true, "\r\n", "Gamma 789").is_ok());
    assert!(check_notepad_replacement(std::path::Path::new("other-notepad.exe"), true, current, "x").is_ok());
    assert!(check_notepad_replacement(app, false, "find me", "other").is_ok());
    assert!(check_notepad_replacement(app, false, "Alpha\nBeta", "other").is_err());
}
