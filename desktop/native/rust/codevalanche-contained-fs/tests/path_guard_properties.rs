//! Generated-input properties for the lexical stage of the containment guard.
//!
//! The hand-written escape corpus checks the shapes we thought of. These properties
//! throw arbitrary strings (biased toward separators, dots, colons, device names and
//! odd Unicode) at `lexical_components` and assert what must hold for EVERY accepted
//! input, whatever it was.

use codevalanche_contained_fs::path_guard::{join_lexically, lexical_components};
use proptest::prelude::*;
use std::path::{Component, Path};

/// Pieces that make the generator hit interesting shapes far more often than
/// uniform random text would.
fn piece() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("/".to_string()),
        Just("\\".to_string()),
        Just(".".to_string()),
        Just("..".to_string()),
        Just(":".to_string()),
        Just(" ".to_string()),
        Just("C:".to_string()),
        Just("CON".to_string()),
        Just("nul".to_string()),
        Just("COM1".to_string()),
        Just("LPT\u{00B9}".to_string()),
        Just("COM\u{00B2}".to_string()),
        Just("\u{2066}".to_string()),
        Just("\u{202E}".to_string()),
        Just("\u{FF2E}\u{FF35}\u{FF2C}".to_string()),
        Just("\u{0000}".to_string()),
        Just(".txt".to_string()),
        "[a-zA-Z0-9_ -]{1,6}",
        any::<char>().prop_map(|ch| ch.to_string()),
    ]
}

fn candidate() -> impl Strategy<Value = String> {
    prop::collection::vec(piece(), 0..10).prop_map(|parts| parts.concat())
}

const RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$",
];

fn is_device_like(component: &str) -> bool {
    let upper = component.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("").trim_end().to_string();
    if RESERVED_STEMS.contains(&stem.as_str()) {
        return true;
    }
    for prefix in ["COM", "LPT"] {
        if let Some(rest) = stem.strip_prefix(prefix) {
            let mut chars = rest.chars();
            if let (Some(digit), None) = (chars.next(), chars.next()) {
                if digit.is_ascii_digit() || matches!(digit, '\u{00B9}' | '\u{00B2}' | '\u{00B3}')
                {
                    return true;
                }
            }
        }
    }
    false
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 20_000, ..ProptestConfig::default() })]

    /// Never panics, whatever the input.
    #[test]
    fn never_panics(input in candidate()) {
        let _ = lexical_components(&input);
    }

    /// Anything accepted is a list of plain, single, Windows-safe names that stay
    /// under the root when joined.
    #[test]
    fn accepted_components_are_plain_and_contained(input in candidate()) {
        if let Ok(components) = lexical_components(&input) {
            prop_assert!(!components.is_empty());
            let root = Path::new("granted-root");
            for component in &components {
                prop_assert!(!component.is_empty());
                prop_assert!(component != "." && component != "..");
                prop_assert!(!component.contains('/') && !component.contains('\\'));
                prop_assert!(!component.contains(':'));
                prop_assert!(!component.contains('\0'));
                prop_assert!(!component.ends_with('.') && !component.ends_with(' '));
                prop_assert!(!component.chars().any(char::is_control));
                prop_assert!(!is_device_like(component), "device name accepted: {component:?}");
                let mut parts = Path::new(component).components();
                prop_assert!(matches!((parts.next(), parts.next()), (Some(Component::Normal(_)), None)));
            }
            let joined = join_lexically(root, &components);
            prop_assert!(joined.starts_with(root));
            prop_assert_eq!(joined.components().count(), components.len() + 1);
        }
    }

    /// Splitting is stable: re-joining the accepted components with `/` and parsing
    /// again yields the same list (no hidden normalisation that differs per pass).
    #[test]
    fn accepted_form_round_trips(input in candidate()) {
        if let Ok(components) = lexical_components(&input) {
            let rejoined = components.join("/");
            prop_assert_eq!(lexical_components(&rejoined), Ok(components));
        }
    }
}

/// Windows treats the superscript digits ¹ ² ³ as COM/LPT port numbers, so
/// `COM¹` opens a device exactly like `COM1` does.
#[test]
fn superscript_port_numbers_are_device_names() {
    for name in ["COM\u{00B9}", "com\u{00B2}.txt", "LPT\u{00B3}", "lpt\u{00B9}.log"] {
        let refusal = lexical_components(name).expect_err(name);
        assert_eq!(refusal.code(), "path.reserved_device_name", "{name:?}");
    }
}

/// The bidi isolate controls (U+2066..U+2069) and the Arabic letter mark (U+061C)
/// reorder how a name is displayed exactly like U+202E does, which is the reason the
/// guard refuses invisible characters at all.
#[test]
fn bidi_isolates_and_letter_mark_are_refused() {
    for name in [
        "a\u{2066}b.txt",
        "a\u{2067}b.txt",
        "a\u{2068}b.txt",
        "a\u{2069}b.txt",
        "a\u{061C}b.txt",
        "a\u{180E}b.txt",
    ] {
        let refusal = lexical_components(name).expect_err(name);
        assert_eq!(refusal.code(), "path.illegal_character", "{name:?}");
    }
}
