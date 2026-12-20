use codevalanche_voice::synthesis::{encode_wav, normalize_text, trim_samples};

#[test]
fn synthesis_preserves_english_and_normalizes_model_text() {
    assert_eq!(
        normalize_text("She's speaking – clearly").unwrap(),
        "<en>She's speaking - clearly.</en>"
    );
    assert_eq!(
        normalize_text("  e.g.,  it's fine!  ").unwrap(),
        "<en>for example, it's fine!</en>"
    );
    assert!(normalize_text("😀♥").is_err());
    assert!(normalize_text(&"a".repeat(301)).is_err());
}

#[test]
fn synthesis_wav_rounds_negative_half_towards_positive_infinity_like_javascript() {
    let wav = encode_wav(&[-1.0, -0.5 / 32768.0, 0.0, 1.0], 44_100).unwrap();
    assert_eq!(&wav[..4], b"RIFF");
    assert_eq!(&wav[8..16], b"WAVEfmt ");
    assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 44_100);
    assert_eq!(&wav[44..], &[0, 128, 0, 0, 0, 0, 255, 127]);
    assert!(encode_wav(&[f32::NAN], 44_100).is_err());
    assert!(encode_wav(&[], 44_100).is_err());
    assert!(encode_wav(&[0.0], 0).is_err());
}

#[test]
fn synthesis_trims_only_the_predicted_duration() {
    assert_eq!(
        trim_samples(&[1., 2., 3., 4., 5.], 0.3, 10).unwrap(),
        &[1., 2., 3.]
    );
    assert!(trim_samples(&[1.], f64::NAN, 44_100).is_err());
    assert!(trim_samples(&[1.], 2., 10).is_err());
}
