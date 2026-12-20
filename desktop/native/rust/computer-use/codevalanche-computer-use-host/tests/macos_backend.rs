#![cfg_attr(
    target_os = "macos",
    expect(
        clippy::unwrap_used,
        reason = "These tests deliberately fail fast if their fixed, valid macOS coordinate fixtures are rejected."
    )
)]
#![cfg(target_os = "macos")]

use codevalanche_computer_use_host::{
    validate_macos_key_chord, MacCoordinateSpace, MacTargetIdentity,
};

#[test]
fn retina_coordinates_are_scaled_exactly_once() {
    let transform = MacCoordinateSpace::new(0.0, 0.0, 1512.0, 982.0, 0.75).unwrap();
    assert_eq!(
        transform.model_to_screen(756.0, 491.0).unwrap(),
        (1008.0, 654.6666666666666)
    );
}

#[test]
fn stale_or_foreign_window_identity_is_refused() {
    let expected = MacTargetIdentity {
        bundle_id: "com.apple.TextEdit".into(),
        process_id: 42,
        window_id: 7,
    };
    assert!(expected.verify(&expected).is_ok());
    assert!(expected
        .verify(&MacTargetIdentity {
            window_id: 8,
            ..expected.clone()
        })
        .is_err());
    assert!(expected
        .verify(&MacTargetIdentity {
            process_id: 43,
            ..expected.clone()
        })
        .is_err());
}

#[test]
fn system_shortcuts_never_reach_cgevent() {
    for denied in ["cmd+space", "command+tab", "ctrl+cmd+q"] {
        assert!(
            validate_macos_key_chord(denied).is_err(),
            "accepted {denied}"
        );
    }
    for allowed in ["cmd+a", "shift+tab", "escape"] {
        assert!(
            validate_macos_key_chord(allowed).is_ok(),
            "refused {allowed}"
        );
    }
}
