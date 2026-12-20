//! Parse and validate the same keys that the Windows injector will emit.
//! Text remains a separate Unicode operation; punctuation is layout-resolved.
#[cfg(test)]
#[path = "input_vocabulary_tests.rs"]
mod vocabulary_tests;
use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyKind {
    Modifier,
    NamedPhysical,
    LayoutResolved,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyLocation {
    Standard,
    Numpad,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ParsedKey {
    pub code: u16,
    pub kind: KeyKind,
    pub location: KeyLocation,
    pub extended: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct LayoutKey {
    pub code: u16,
    pub modifiers: u8,
}

pub(crate) fn parse_windows_chord(
    raw: &[String],
    resolve: impl Fn(char) -> Option<LayoutKey>,
) -> Result<Vec<ParsedKey>, ComputerUseError> {
    let keys = parse_windows_chord_with_physical_locations(raw, resolve)?;
    // The old injector and cleanup ledger erase E0/location. Do not claim
    // support on that consumer until it adopts the explicit physical events.
    if keys
        .iter()
        .any(|key| key.extended || key.location == KeyLocation::Numpad)
    {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::RequestInvalid,
            "This physical key requires the location-aware input consumer and cleanup ledger.",
            false,
        ));
    }
    Ok(keys)
}

pub(crate) fn parse_windows_chord_with_physical_locations(
    raw: &[String],
    resolve: impl Fn(char) -> Option<LayoutKey>,
) -> Result<Vec<ParsedKey>, ComputerUseError> {
    let keys = parse_windows_key_sequence(raw, resolve)?;
    // A chord has one primary key. Navigation followed by text in one native
    // batch could change focus to a password field after the focus check.
    if keys
        .iter()
        .filter(|key| key.kind != KeyKind::Modifier)
        .count()
        > 1
    {
        return Err(invalid_key());
    }
    Ok(keys)
}

pub(crate) fn parse_windows_key_sequence(
    raw: &[String],
    resolve: impl Fn(char) -> Option<LayoutKey>,
) -> Result<Vec<ParsedKey>, ComputerUseError> {
    let mut modifiers = Vec::new();
    let mut keys = Vec::new();
    let tokens = chord_tokens(raw)?;
    for token in tokens {
        let normalized = token.trim().to_ascii_lowercase();
        let named = match normalized.as_str() {
            "control" | "control_l" | "ctrl" => Some((0x11, KeyKind::Modifier)),
            "shift" | "shift_l" => Some((0x10, KeyKind::Modifier)),
            "alt" | "alt_l" => Some((0x12, KeyKind::Modifier)),
            "return" | "enter" => Some((0x0d, KeyKind::NamedPhysical)),
            "escape" | "esc" => Some((0x1b, KeyKind::NamedPhysical)),
            "tab" => Some((0x09, KeyKind::NamedPhysical)),
            "space" => Some((0x20, KeyKind::NamedPhysical)),
            "backspace" => Some((0x08, KeyKind::NamedPhysical)),
            "delete" | "del" => Some((0x2e, KeyKind::NamedPhysical)),
            "left" | "arrowleft" => Some((0x25, KeyKind::NamedPhysical)),
            "right" | "arrowright" => Some((0x27, KeyKind::NamedPhysical)),
            "up" | "arrowup" => Some((0x26, KeyKind::NamedPhysical)),
            "down" | "arrowdown" => Some((0x28, KeyKind::NamedPhysical)),
            "home" => Some((0x24, KeyKind::NamedPhysical)),
            "end" => Some((0x23, KeyKind::NamedPhysical)),
            "pageup" | "page_up" => Some((0x21, KeyKind::NamedPhysical)),
            "pagedown" | "page_down" => Some((0x22, KeyKind::NamedPhysical)),
            "insert" | "ins" => Some((0x2d, KeyKind::NamedPhysical)),
            "capslock" | "caps_lock" => Some((0x14, KeyKind::NamedPhysical)),
            "printscreen" | "print_screen" | "prtsc" | "snapshot" => {
                Some((0x2c, KeyKind::NamedPhysical))
            }
            "menu" | "apps" | "contextmenu" => Some((0x5d, KeyKind::NamedPhysical)),
            "plus" => Some((0xbb, KeyKind::NamedPhysical)),
            "minus" => Some((0xbd, KeyKind::NamedPhysical)),
            "win" | "windows" | "meta" | "super" | "cmd" | "command" | "os" | "win_l"
            | "super_l" | "meta_l" => Some((0x5b, KeyKind::NamedPhysical)),
            "win_r" | "super_r" | "meta_r" => Some((0x5c, KeyKind::NamedPhysical)),
            "sleep" => Some((0x5f, KeyKind::NamedPhysical)),
            _ => None,
        };
        let parsed = if let Some((code, kind)) = named {
            ParsedKey {
                code,
                kind,
                location: KeyLocation::Standard,
                extended: matches!(code, 0x21..=0x28 | 0x2c..=0x2e | 0x5d),
            }
        } else if let Some(key) = function_or_keypad_key(&normalized) {
            key
        } else if matches!(normalized.as_bytes(), [byte] if byte.is_ascii_alphanumeric()) {
            ParsedKey {
                code: u16::from(
                    normalized
                        .bytes()
                        .next()
                        .ok_or_else(invalid_key)?
                        .to_ascii_uppercase(),
                ),
                kind: KeyKind::NamedPhysical,
                location: KeyLocation::Standard,
                extended: false,
            }
        } else if token.trim().len() == 1 && token.trim().is_ascii() {
            let layout = resolve(token.trim().chars().next().ok_or_else(invalid_key)?)
                .ok_or_else(invalid_key)?;
            if layout.modifiers & !7 != 0
                // VkKeyScanEx is for the main printable keyboard, not system
                // commands or keypad translations. Named Apps is allowed;
                // a punctuation-to-Apps/function/modifier mapping is not.
                || !matches!(layout.code, 0x20 | 0x30..=0x39 | 0x41..=0x5a
                    | 0xba..=0xc0 | 0xdb..=0xdf | 0xe2)
            {
                return Err(invalid_key());
            }
            for (mask, code) in [(2, 0x11), (4, 0x12), (1, 0x10)] {
                if layout.modifiers & mask != 0 {
                    push_modifier(&mut modifiers, code)
                }
            }
            ParsedKey {
                code: layout.code,
                kind: KeyKind::LayoutResolved,
                location: KeyLocation::Standard,
                extended: false,
            }
        } else {
            return Err(invalid_key());
        };
        if parsed.kind == KeyKind::Modifier {
            push_modifier(&mut modifiers, parsed.code)
        } else {
            if keys
                .iter()
                .any(|key: &ParsedKey| key.code == parsed.code && key.extended == parsed.extended)
            {
                return Err(invalid_key());
            }
            keys.push(parsed);
        }
    }
    modifiers.extend(keys);
    if modifiers.is_empty() || modifiers.len() > 16 {
        return Err(invalid_key());
    }
    let has = |code| modifiers.iter().any(|key| key.code == code);
    if modifiers
        .iter()
        .any(|key| [0x5b, 0x5c, 0x5f].contains(&key.code))
        || (has(0x11) && has(0x12) && (has(0x2e) || has(0x6e)))
        || (has(0x12) && (has(0x09) || has(0x1b)))
        || (has(0x11) && has(0x1b))
        || (has(0x12)
            && has(0x73)
            && modifiers
                .iter()
                .filter(|key| key.kind != KeyKind::Modifier)
                .count()
                > 1)
    {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::TargetDenied,
            "Computer Use refuses system-wide or secure-attention shortcuts.",
            false,
        ));
    }
    Ok(modifiers)
}

fn chord_tokens(raw: &[String]) -> Result<Vec<&str>, ComputerUseError> {
    let mut result = Vec::new();
    for part in raw {
        let mut terms: Vec<_> = part.trim().split('+').map(str::trim).collect();
        // '+' alone, Ctrl++, and Ctrl + + retain the literal for target-layout
        // resolution. Only the explicit name "plus" means the physical OEM key.
        if terms.ends_with(&["", ""]) {
            terms.truncate(terms.len() - 2);
            terms.push("+");
        }
        if terms.iter().any(|term| term.is_empty()) {
            return Err(invalid_key());
        }
        result.extend(terms);
        if result.len() > 32 {
            return Err(invalid_key());
        }
    }
    Ok(result)
}

fn function_or_keypad_key(token: &str) -> Option<ParsedKey> {
    if let Some(number) = token.strip_prefix('f') {
        if !number.starts_with('0')
            && number.len() <= 2
            && number.bytes().all(|b| b.is_ascii_digit())
        {
            if let Ok(number @ 1..=24) = number.parse::<u16>() {
                return Some(ParsedKey {
                    code: 0x70 + number - 1,
                    kind: KeyKind::NamedPhysical,
                    location: KeyLocation::Standard,
                    extended: false,
                });
            }
        }
    }
    let name = token
        .strip_prefix("numpad")
        .or_else(|| token.strip_prefix("kp_"))?;
    let code = match name {
        "enter" => 0x0d,
        "divide" => 0x6f,
        "multiply" => 0x6a,
        "add" => 0x6b,
        "subtract" => 0x6d,
        "decimal" => 0x6e,
        "separator" => 0x6c,
        "insert" => 0x2d,
        "delete" => 0x2e,
        "end" => 0x23,
        "home" => 0x24,
        "left" => 0x25,
        "up" => 0x26,
        "right" => 0x27,
        "down" => 0x28,
        "pageup" | "page_up" | "prior" => 0x21,
        "pagedown" | "page_down" | "next" => 0x22,
        "begin" | "clear" => 0x0c,
        _ => match name.as_bytes() {
            [digit] if digit.is_ascii_digit() => 0x60 + u16::from(*digit - b'0'),
            _ => return None,
        },
    };
    Some(ParsedKey {
        code,
        kind: KeyKind::NamedPhysical,
        location: KeyLocation::Numpad,
        extended: matches!(code, 0x0d | 0x6f),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalKeyEvent {
    pub code: u16,
    pub extended: bool,
    pub key_up: bool,
}
impl PhysicalKeyEvent {
    pub(crate) fn flags(self) -> u32 {
        u32::from(self.extended) | if self.key_up { 2 } else { 0 }
    }
}

/// Memory-only event projection. The consumer must retain (VK,E0) in its
/// accepted-prefix ownership, hook filtering, and cleanup release events.
pub(crate) fn physical_key_events(keys: &[ParsedKey]) -> Vec<PhysicalKeyEvent> {
    keys.iter()
        .map(|key| PhysicalKeyEvent {
            code: key.code,
            extended: key.extended,
            key_up: false,
        })
        .chain(keys.iter().rev().map(|key| PhysicalKeyEvent {
            code: key.code,
            extended: key.extended,
            key_up: true,
        }))
        .collect()
}

fn push_modifier(keys: &mut Vec<ParsedKey>, code: u16) {
    if !keys.iter().any(|key| key.code == code) {
        keys.push(ParsedKey {
            code,
            kind: KeyKind::Modifier,
            location: KeyLocation::Standard,
            extended: false,
        })
    }
}

fn invalid_key() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::RequestInvalid,
        "Unsupported physical key or keyboard layout. Use Unicode typing for text.",
        false,
    )
}

#[cfg(test)]
#[cfg_attr(
    windows,
    expect(
        clippy::indexing_slicing,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
mod tests {
    use super::*;
    #[test]
    fn key_layout_modifiers_and_codes_are_both_preserved() {
        let keys = parse_windows_chord(&["ctrl+_".into()], |ch| match ch {
            '_' => Some(LayoutKey {
                code: 0xbd,
                modifiers: 1,
            }),
            _ => None,
        })
        .unwrap();
        assert_eq!(
            keys.iter().map(|key| key.code).collect::<Vec<_>>(),
            [0x11, 0x10, 0xbd]
        );
        assert_eq!(keys[2].kind, KeyKind::LayoutResolved);
    }
    #[test]
    fn key_split_aliases_share_the_actual_injected_policy() {
        let keys =
            parse_windows_chord(&["Control_L+Shift_L".into(), "a".into()], |_| None).unwrap();
        assert_eq!(
            keys.iter().map(|key| key.code).collect::<Vec<_>>(),
            [0x11, 0x10, 0x41]
        );
        for alias in ["Win", "Meta", "OS", "cmd"] {
            assert_eq!(
                parse_windows_chord(&[format!("{alias}+r")], |_| None)
                    .unwrap_err()
                    .code,
                ComputerUseErrorCode::TargetDenied
            );
        }
    }
    #[test]
    fn key_unrepresentable_or_system_layout_results_are_refused() {
        for (code, modifiers) in [
            (0x5b, 0),
            (0x5c, 0),
            (0x5f, 0),
            (0x2e, 6),
            (0xff, 0),
            (0xbd, 8),
        ] {
            assert!(
                parse_windows_chord(&[".".into()], |_| Some(LayoutKey { code, modifiers }))
                    .is_err()
            );
        }
    }
}
