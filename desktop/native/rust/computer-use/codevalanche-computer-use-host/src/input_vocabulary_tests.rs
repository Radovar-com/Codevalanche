#![cfg_attr(
    windows,
    expect(
        clippy::indexing_slicing,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
use super::*;

#[test]
fn v2_02_all_function_keys_are_named_physical() {
    for number in 1..=24 {
        let keys = parse_windows_chord(&[format!("F{number}")], |_| None).unwrap();
        assert_eq!(keys[0].code, 0x70 + number - 1);
        assert_eq!(keys[0].kind, KeyKind::NamedPhysical);
    }
}

#[test]
fn v2_02_required_application_shortcuts_have_exact_codes() {
    for (text, expected) in [
        ("F2", vec![0x71]),
        ("F5", vec![0x74]),
        ("Alt+F4", vec![0x12, 0x73]),
        ("Ctrl+plus", vec![0x11, 0xbb]),
        ("Ctrl+minus", vec![0x11, 0xbd]),
    ] {
        let keys = parse_windows_chord(&[text.into()], |_| None).unwrap();
        assert_eq!(
            keys.iter().map(|key| key.code).collect::<Vec<_>>(),
            expected,
            "{text}"
        );
    }
}

#[test]
fn v2_02_layout_punctuation_cannot_turn_into_function_or_system_keys() {
    for code in [0x71, 0x87, 0x5b, 0x5c, 0x5d, 0x5f, 0x2e, 0x1b, 0x2c, 0x14] {
        assert!(
            parse_windows_chord(&[".".into()], |_| Some(LayoutKey { code, modifiers: 0 })).is_err(),
            "VK={code:x}"
        );
    }
}

#[test]
fn v2_02_function_bounds_and_unsupported_tokens_refuse() {
    for key in ["F0", "F25", "F01", "F-1", "", "Ctrl+", "Ctrl+++", "unknown"] {
        assert!(
            parse_windows_chord(&[key.into()], |_| None).is_err(),
            "{key}"
        );
    }
}

#[test]
fn v2_02_original_system_shortcuts_stay_denied() {
    for key in [
        "Win+R",
        "Meta+R",
        "OS+R",
        "Sleep",
        "Ctrl+Alt+Delete",
        "Control_L+Alt_L+Del",
    ] {
        assert!(
            parse_windows_chord(&[key.into()], |_| None).is_err(),
            "{key}"
        );
    }
}

#[test]
fn v2_02_new_named_keys_keep_physical_kind_and_e0() {
    for (names, code, extended) in [
        (vec!["Insert", "Ins"], 0x2d, true),
        (vec!["CapsLock", "Caps_Lock"], 0x14, false),
        (
            vec!["PrintScreen", "Print_Screen", "PrtSc", "Snapshot"],
            0x2c,
            true,
        ),
        (vec!["Menu", "Apps", "ContextMenu"], 0x5d, true),
    ] {
        for name in names {
            let keys = parse_windows_chord_with_physical_locations(&[name.into()], |_| {
                panic!("named key reached layout resolver")
            })
            .unwrap();
            assert_eq!(
                keys[0],
                ParsedKey {
                    code,
                    kind: KeyKind::NamedPhysical,
                    location: KeyLocation::Standard,
                    extended
                },
                "{name}"
            );
        }
    }
}

#[test]
fn v2_02_numpad_digits_and_kp_aliases_have_the_same_location() {
    for digit in 0..=9u16 {
        let a = parse_windows_chord_with_physical_locations(&[format!("Numpad{digit}")], |_| None)
            .unwrap();
        let b = parse_windows_chord_with_physical_locations(&[format!("KP_{digit}")], |_| None)
            .unwrap();
        assert_eq!(a, b);
        assert_eq!(
            a[0],
            ParsedKey {
                code: 0x60 + digit,
                kind: KeyKind::NamedPhysical,
                location: KeyLocation::Numpad,
                extended: false
            }
        );
    }
}

#[test]
fn v2_02_keypad_operator_and_navigation_aliases_are_not_main_keyboard_keys() {
    for (name, code, extended) in [
        ("Enter", 0x0d, true),
        ("Divide", 0x6f, true),
        ("Multiply", 0x6a, false),
        ("Add", 0x6b, false),
        ("Subtract", 0x6d, false),
        ("Decimal", 0x6e, false),
        ("Separator", 0x6c, false),
        ("Insert", 0x2d, false),
        ("Delete", 0x2e, false),
        ("End", 0x23, false),
        ("Home", 0x24, false),
        ("Left", 0x25, false),
        ("Up", 0x26, false),
        ("Right", 0x27, false),
        ("Down", 0x28, false),
        ("Prior", 0x21, false),
        ("Page_Up", 0x21, false),
        ("Next", 0x22, false),
        ("Page_Down", 0x22, false),
        ("Begin", 0x0c, false),
    ] {
        let keys =
            parse_windows_chord_with_physical_locations(&[format!("KP_{name}")], |_| None).unwrap();
        assert_eq!(
            keys[0],
            ParsedKey {
                code,
                kind: KeyKind::NamedPhysical,
                location: KeyLocation::Numpad,
                extended
            },
            "KP_{name}"
        );
    }
    for name in [
        "KP_Equal", "KP_F1", "KP_Tab", "KP_Space", "Numpad10", "KP_01",
    ] {
        assert!(
            parse_windows_chord_with_physical_locations(&[name.into()], |_| None).is_err(),
            "unsupported physical key {name} must not become a different key"
        );
    }
}

#[test]
fn v2_02_literal_plus_and_minus_shortcut_spellings_are_unambiguous() {
    for input in [vec!["Ctrl++"], vec!["Ctrl + +"], vec!["Ctrl", "+"]] {
        let raw = input.into_iter().map(str::to_string).collect::<Vec<_>>();
        let keys = parse_windows_chord(&raw, |character| {
            assert_eq!(character, '+');
            Some(LayoutKey {
                code: 0xbb,
                modifiers: 1,
            })
        })
        .unwrap();
        assert_eq!(
            keys.iter().map(|key| key.code).collect::<Vec<_>>(),
            [0x11, 0x10, 0xbb]
        );
        assert_eq!(keys.last().unwrap().kind, KeyKind::LayoutResolved);
    }
    let literal = parse_windows_chord(&["Ctrl+-".into()], |character| {
        assert_eq!(character, '-');
        Some(LayoutKey {
            code: 0xbd,
            modifiers: 0,
        })
    })
    .unwrap();
    assert_eq!(literal[1].kind, KeyKind::LayoutResolved);
    for (key, code) in [("Ctrl+plus", 0xbb), ("Ctrl+minus", 0xbd)] {
        let keys = parse_windows_chord(&[key.into()], |_| {
            panic!("named key must not resolve layout")
        })
        .unwrap();
        assert_eq!(keys[1].code, code);
        assert_eq!(keys[1].kind, KeyKind::NamedPhysical);
    }
}

#[test]
fn v2_02_literal_plus_minus_obey_target_layout_refusals() {
    for literal in ["-", "+", "Ctrl+-", "Ctrl++"] {
        assert!(parse_windows_chord(&[literal.into()], |_| None).is_err());
        for code in [0, 0xff, 0x5b, 0x5c, 0x5d, 0x5f, 0x2e, 0x71] {
            assert!(
                parse_windows_chord(&[literal.into()], |_| Some(LayoutKey {
                    code,
                    modifiers: 0
                }))
                .is_err(),
                "{literal}:VK={code:x}"
            );
        }
        assert!(parse_windows_chord(&[literal.into()], |_| Some(LayoutKey {
            code: 0xbd,
            modifiers: 8
        }))
        .is_err());
    }
}

#[test]
fn v2_02_literal_minus_keeps_non_us_target_mapping_instead_of_forcing_oem_minus() {
    let keys = parse_windows_chord(&["Ctrl+-".into()], |character| {
        assert_eq!(character, '-');
        Some(LayoutKey {
            code: 0xbf,
            modifiers: 6,
        })
    })
    .unwrap();
    assert_eq!(
        keys.iter().map(|key| key.code).collect::<Vec<_>>(),
        [0x11, 0x12, 0xbf]
    );
    assert_eq!(keys.last().unwrap().kind, KeyKind::LayoutResolved);
}

#[test]
fn v2_02_target_layout_and_altgr_modifiers_are_retained_for_other_punctuation() {
    for (code, modifiers, expected) in [
        (0xbd, 1, vec![0x11, 0x10, 0xbd]),
        (0xbf, 6, vec![0x11, 0x12, 0xbf]),
    ] {
        let keys = parse_windows_chord(&["Ctrl+_".into()], |character| {
            assert_eq!(character, '_');
            Some(LayoutKey { code, modifiers })
        })
        .unwrap();
        assert_eq!(
            keys.iter().map(|key| key.code).collect::<Vec<_>>(),
            expected
        );
        assert_eq!(keys.last().unwrap().kind, KeyKind::LayoutResolved);
    }
}

#[test]
fn v2_02_main_and_keypad_enter_have_distinct_event_and_cleanup_identities() {
    let keys = parse_windows_key_sequence(&["Enter".into(), "KP_Enter".into()], |_| None).unwrap();
    assert_eq!(
        physical_key_events(&keys),
        [
            PhysicalKeyEvent {
                code: 0x0d,
                extended: false,
                key_up: false
            },
            PhysicalKeyEvent {
                code: 0x0d,
                extended: true,
                key_up: false
            },
            PhysicalKeyEvent {
                code: 0x0d,
                extended: true,
                key_up: true
            },
            PhysicalKeyEvent {
                code: 0x0d,
                extended: false,
                key_up: true
            },
        ]
    );
    assert_eq!(
        physical_key_events(&keys)
            .iter()
            .map(|event| event.flags())
            .collect::<Vec<_>>(),
        [0, 1, 3, 2]
    );
}

#[test]
fn v2_02_legacy_consumer_refuses_keys_whose_location_it_would_drop() {
    for key in [
        "KP_Enter",
        "KP_Divide",
        "Numpad0",
        "Insert",
        "PrintScreen",
        "Apps",
        "Home",
    ] {
        assert!(
            parse_windows_chord(&[key.into()], |_| None).is_err(),
            "{key}"
        );
        assert!(
            parse_windows_chord_with_physical_locations(&[key.into()], |_| None).is_ok(),
            "{key}"
        );
    }
}

#[test]
fn v2_02_alias_duplicates_and_excessive_chords_are_not_silently_dropped() {
    for raw in [
        vec!["Apps", "Menu"],
        vec!["KP_0", "Numpad0"],
        vec!["F2", "f2"],
    ] {
        assert!(parse_windows_chord_with_physical_locations(
            &raw.into_iter().map(str::to_string).collect::<Vec<_>>(),
            |_| None
        )
        .is_err());
    }
    assert!(parse_windows_chord_with_physical_locations(
        &(1..=17).map(|n| format!("F{n}")).collect::<Vec<_>>(),
        |_| None
    )
    .is_err());
}

#[test]
fn v2_02_secure_attention_cannot_hide_in_keypad_aliases() {
    for key in [
        "Ctrl+Alt+KP_Delete",
        "Ctrl+Alt+KP_Decimal",
        "Win_R+F2",
        "Sleep",
    ] {
        assert_eq!(
            parse_windows_chord_with_physical_locations(&[key.into()], |_| None)
                .unwrap_err()
                .code,
            ComputerUseErrorCode::TargetDenied,
            "{key}"
        );
    }
}

#[test]
fn window_switching_chords_cannot_redirect_the_remaining_agent_input() {
    for keys in [
        "alt+tab",
        "alt+escape",
        "ctrl+escape",
        "alt+f4+a",
        "Control_L+Esc",
        "alt+shift+tab",
    ] {
        assert_eq!(
            parse_windows_chord_with_physical_locations(&[keys.into()], |_| None)
                .unwrap_err()
                .code,
            ComputerUseErrorCode::TargetDenied,
            "{keys}"
        );
    }
    assert!(parse_windows_chord_with_physical_locations(&["ctrl+s".into()], |_| None).is_ok());
    assert!(parse_windows_chord_with_physical_locations(&["alt+a".into()], |_| None).is_ok());
}

#[test]
fn a_chord_cannot_navigate_to_a_password_and_type_in_the_same_injection() {
    for keys in [vec!["Tab", "A"], vec!["Enter", "B"], vec!["Alt", "F4", "A"]] {
        assert!(parse_windows_chord_with_physical_locations(
            &keys.into_iter().map(str::to_owned).collect::<Vec<_>>(),
            |_| None
        )
        .is_err());
    }
}
